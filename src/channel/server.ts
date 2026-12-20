#!/usr/bin/env bun
/**
 * MCP channel server, started by each agent's claude process over stdio.
 * It is a thin relay: chat events from the daemon become channel
 * notifications, tool calls go to the daemon (which holds the bot token), and
 * permission prompts are forwarded so they can be approved with reactions.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { SOCKET_PATH } from "../config";
import { LineWriter, lineReader, type ToAgent, type ToDaemon } from "../protocol";
import { TOOLS } from "./tools";

const AGENT = process.env.FLUXER_AGENTS_AGENT ?? "";
if (!AGENT) {
  console.error("FLUXER_AGENTS_AGENT is not set");
  process.exit(1);
}

const mcp = new Server(
  { name: "fluxer", version: "0.1.0" },
  {
    capabilities: {
      experimental: { "claude/channel": {}, "claude/channel/permission": {} },
      tools: {},
    },
    instructions: [
      'Chat messages (from the user, or from other agents when from_bot="true") arrive as <channel source="fluxer" ...> tags.',
      "The user and other agents only read the chat, never your terminal output: anything meant for them must be sent with the send_message tool.",
      "Reply in the channel the message came from (its chat_id attribute) unless told otherwise.",
    ].join(" "),
  },
);

/**
 * Claude drops chat messages that arrive before it has set the channel up, and the daemon
 * sends waiting ones on connecting. So connect only a moment after it asked for the tools,
 * which it does once it's set up (or after a while, if it never asks).
 */
const READY_MS = 500;
const ready = Promise.withResolvers<void>();

// --- Daemon connection ------------------------------------------------------

let out: LineWriter | undefined;
let nextId = 1;
const pending = new Map<number, (r: Extract<ToAgent, { t: "result" }>) => void>();
const outbox: ToDaemon[] = [];

function send(msg: ToDaemon) {
  if (out) out.send(msg);
  else outbox.push(msg);
}

async function connect() {
  const read = lineReader(onDaemonMessage);
  for (;;) {
    try {
      const socket = await Bun.connect({
        unix: SOCKET_PATH,
        socket: {
          data: (_sock, chunk) => read(chunk),
          drain: () => out?.flush(),
          close() {
            out = undefined;
            for (const [id, resolve] of pending) resolve({ t: "result", id, ok: false, error: "daemon disconnected" });
            pending.clear();
            setTimeout(connect, 2000);
          },
          error() {},
        },
      });
      out = new LineWriter(socket);
      out.send({ t: "hello", agent: AGENT } satisfies ToDaemon);
      for (const msg of outbox.splice(0)) out.send(msg);
      return;
    } catch {
      await Bun.sleep(2000);
    }
  }
}

function onDaemonMessage(msg: ToAgent) {
  switch (msg.t) {
    case "event":
      void mcp.notification({ method: "notifications/claude/channel", params: { content: msg.content, meta: msg.meta } });
      break;
    case "permission":
      void mcp.notification({
        method: "notifications/claude/channel/permission",
        params: { request_id: msg.request_id, behavior: msg.behavior },
      });
      break;
    case "result":
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
      break;
    case "error":
      console.error(`[fluxer] daemon: ${msg.message}`);
      break;
  }
}

// --- MCP handlers -----------------------------------------------------------

mcp.setRequestHandler(ListToolsRequestSchema, async () => {
  setTimeout(ready.resolve, READY_MS);
  return { tools: TOOLS };
});

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  const id = nextId++;
  const result = await new Promise<Extract<ToAgent, { t: "result" }>>((resolve) => {
    pending.set(id, resolve);
    send({ t: "call", id, tool: req.params.name, args: (req.params.arguments ?? {}) as Record<string, unknown> });
  });
  return result.ok
    ? { content: [{ type: "text", text: result.text }] }
    : { content: [{ type: "text", text: `Error: ${result.error}` }], isError: true };
});

const PermissionRequestSchema = z.object({
  method: z.literal("notifications/claude/channel/permission_request"),
  params: z.object({
    request_id: z.string(),
    tool_name: z.string(),
    description: z.string(),
    input_preview: z.string(),
  }),
});

mcp.setNotificationHandler(PermissionRequestSchema, async ({ params }) => {
  send({ t: "permission_request", ...params });
});

await mcp.connect(new StdioServerTransport());
setTimeout(ready.resolve, 15_000);
void ready.promise.then(connect);
