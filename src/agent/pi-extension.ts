/**
 * pi extension that connects a pi agent to the daemon. It does for pi what the MCP
 * channel server (channel/server.ts) and the hooks (agent/hook.ts) do for claude:
 * chat messages become user messages, the chat tools are registered as pi tools, and typing and failed turns are reported.
 *
 * Loaded by pi itself (Node, through jiti), so no Bun APIs in here.
 */
import { connect, type Socket } from "node:net";
import { TOOLS } from "../channel/tools";
import { SOCKET_PATH } from "../config";
import { lineReader, type ToAgent, type ToDaemon } from "../protocol";

const AGENT = process.env.FLUXER_AGENTS_AGENT ?? "";
const RECONNECT_MS = 2000;

type Result = Extract<ToAgent, { t: "result" }>;
type ChatEvent = Extract<ToAgent, { t: "event" }>;

/** The parts of pi's ExtensionAPI used here (pi isn't a dependency of this repo). */
interface Pi {
  on(event: string, handler: (event: any, ctx: PiContext) => unknown): void;
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    parameters: unknown;
    execute(id: string, params: Record<string, unknown>): Promise<{ content: { type: "text"; text: string }[]; details: unknown }>;
  }): void;
  sendUserMessage(content: string, options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean }): void;
}
interface PiContext {
  isIdle(): boolean;
  model?: { api: string; provider: string; id: string };
}

const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** The same <channel> tag Claude Code shows its agents, so both follow the same instructions. */
export function renderEvent(e: ChatEvent) {
  const attrs = Object.entries(e.meta).map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join("");
  return `<channel source="fluxer"${attrs}>\n${e.content}\n</channel>`;
}

/** Channel where the answer to a pi user message goes: none for system notes and text typed in the terminal. */
export function answerChannel(message: any): string | undefined {
  const tag = /^<channel source="fluxer"[^>]*>/.exec(messageText(message))?.[0];
  return tag && !/ kind="system"/.test(tag) ? / chat_id="(\d+)"/.exec(tag)?.[1] : undefined;
}

/** Visible text of an assistant message (no thinking or tool calls). */
export function messageText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((c) => c?.type === "text")
    .map((c) => String(c.text ?? ""))
    .join("\n")
    .trim();
}

export default function (pi: Pi) {
  if (!AGENT) return;

  let socket: Socket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let closed = true;
  let ctx: PiContext | undefined;
  let nextId = 1;
  const pending = new Map<number, (r: Result) => void>();
  const incoming: ChatEvent[] = [];
  let feeding = false;
  /** Last assistant message of the current run. */
  let last: any;
  /** Where the agent's text is posted: the channel of the message it is working on. */
  let target: string | undefined;
  /** The agent used send_message since the last chat message. */
  let answered = false;
  /** Its last text while it hasn't, in case it never does. */
  let unsent: string | undefined;
  /** Texts being posted, in order. */
  let posting: Promise<unknown> = Promise.resolve();

  // --- Daemon connection ----------------------------------------------------

  const send = (msg: ToDaemon) => Boolean(socket?.writable && socket.write(JSON.stringify(msg) + "\n"));

  function open() {
    const sock = connect(SOCKET_PATH);
    const read = lineReader(onDaemonMessage);
    sock.on("connect", () => {
      socket = sock;
      sock.write(JSON.stringify({ t: "hello", agent: AGENT } satisfies ToDaemon) + "\n");
    });
    sock.on("data", (chunk) => read(chunk));
    sock.on("error", () => {}); // "close" follows
    sock.on("close", () => {
      if (socket === sock) socket = undefined;
      for (const [id, resolve] of pending) resolve({ t: "result", id, ok: false, error: "daemon disconnected" });
      pending.clear();
      if (!closed) retry = setTimeout(open, RECONNECT_MS);
    });
  }

  function onDaemonMessage(msg: ToAgent) {
    if (msg.t === "result") {
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    } else if (msg.t === "event") {
      incoming.push(msg);
      void feed();
    }
  }

  /**
   * Hands chat messages to pi one at a time. Two sent back to back to an idle pi would
   * both try to start a run, so wait for the first to start; the next then steers it.
   */
  async function feed() {
    if (feeding) return;
    feeding = true;
    for (let e = incoming.shift(); e; e = incoming.shift()) {
      pi.sendUserMessage(renderEvent(e), { deliverAs: "steer" });
      for (let i = 0; i < 50 && ctx?.isIdle(); i++) await new Promise((r) => setTimeout(r, 100));
    }
    feeding = false;
  }

  function call(tool: string, args: Record<string, unknown>): Promise<Result> {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      if (!socket) {
        pending.delete(id);
        resolve({ t: "result", id, ok: false, error: "not connected to the daemon; try again in a few seconds" });
        return;
      }
      send({ t: "call", id, tool, args });
    });
  }

  /** Posts text the model wrote. Doesn't hold up the model; waits out a daemon restart. */
  function post(channel: string, text: string) {
    posting = posting.then(async () => {
      for (let i = 0; i < 15 && !socket; i++) await new Promise((r) => setTimeout(r, RECONNECT_MS));
      const r = await call("send_message", { channel, text });
      if (!r.ok) console.error(`[fluxer] could not post: ${r.error}`);
    });
  }

  // --- Tools ------------------------------------------------------------------

  for (const tool of TOOLS) {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      promptSnippet: tool.description.split(". ")[0],
      parameters: tool.inputSchema,
      async execute(_id, params) {
        const r = await call(tool.name, params);
        if (!r.ok) throw new Error(r.error);
        if (tool.name === "send_message") {
          answered = true;
          unsent = undefined;
        }
        return { content: [{ type: "text", text: r.text }], details: {} };
      },
    });
  }

  // --- Session and turns ----------------------------------------------------------

  pi.on("session_start", (_event, c) => {
    ctx = c;
    if (!closed) return;
    closed = false;
    open();
  });

  pi.on("session_shutdown", () => {
    closed = true;
    clearTimeout(retry);
    socket?.end();
  });

  pi.on("agent_start", () => {
    last = undefined;
  });

  pi.on("message_end", (event) => {
    if (event.message?.role === "user") {
      const channel = answerChannel(event.message);
      if (channel) {
        answered = false;
        unsent = undefined;
      }
      target = channel;
    }
    if (event.message?.role !== "assistant") return;
    last = event.message;
    const text = messageText(last);
    // An answer cut off by a stop or an error isn't posted (the error is, when the turn ends).
    if (!text || !target || last.stopReason === "aborted" || last.stopReason === "error") return;
    unsent = answered ? undefined : text;
  });

  pi.on("tool_execution_start", (event) => {
    // Posting clears the typing indicator by itself.
    if (event.toolName !== "send_message") send({ t: "activity", agent: AGENT, tool: String(event.toolName) });
  });

  // Unlike agent_end, this fires only when pi won't retry or continue by itself.
  pi.on("agent_settled", async () => {
    const message = last;
    last = undefined;
    const forgotten = unsent;
    unsent = undefined;
    if (message?.stopReason === "error") {
      await posting;
      send({ t: "turn_failed", agent: AGENT, error: "error", message: String(message.errorMessage ?? "") });
      return;
    }
    // Some models answer in the terminal, where nobody reads it, instead of calling
    // send_message: post that answer for them.
    if (forgotten && target && message?.stopReason !== "aborted") post(target, forgotten);
    await posting;
    send({ t: "turn_end", agent: AGENT });
  });
}
