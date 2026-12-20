// JSON-lines protocol between the daemon and each agent's MCP channel server,
// over a unix socket. Bot tokens stay in the daemon; the agent only sees tools.

/** Channel server -> daemon */
export type ToDaemon =
  | { t: "hello"; agent: string }
  /** Sent by the Stop hook (its own short-lived connection) when a turn ends. */
  | { t: "turn_end"; agent: string }
  /**
   * Sent by the StopFailure hook, which runs instead of Stop when an API error ends the
   * turn (safeguards, usage limit, expired login...). `message` is what the terminal shows.
   */
  | { t: "turn_failed"; agent: string; error: string; message: string }
  /**
   * Sent by the AskUserQuestion PreToolUse hook on its own connection; the daemon
   * relays the questions to the chat and answers on that connection.
   */
  | { t: "question"; agent: string; questions: AskQuestion[] }
  /** Sent by the PreToolUse hook: the agent is starting a tool, so it's still working. */
  | { t: "activity"; agent: string; tool: string }
  | { t: "call"; id: number; tool: string; args: Record<string, unknown> }
  | {
      t: "permission_request";
      request_id: string;
      tool_name: string;
      description: string;
      input_preview: string;
    };

/** One question of Claude Code's AskUserQuestion tool. */
export interface AskQuestion {
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multiSelect?: boolean;
}

/** Daemon -> channel server (and -> the AskUserQuestion hook) */
export type ToAgent =
  | { t: "welcome"; agent: string; channel: string; guild: string }
  | { t: "error"; message: string }
  | { t: "result"; id: number; ok: true; text: string }
  | { t: "result"; id: number; ok: false; error: string }
  | { t: "event"; content: string; meta: Record<string, string> }
  | { t: "permission"; request_id: string; behavior: "allow" | "deny" }
  /** To the AskUserQuestion hook: question text -> chosen label(s) or the user's own text. */
  | { t: "answers"; answers: Record<string, string> };

/** Splits a byte stream into JSON lines. */
export function lineReader(onLine: (obj: any) => void) {
  let buf = "";
  const decoder = new TextDecoder();
  return (chunk: Uint8Array | string) => {
    buf += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        onLine(JSON.parse(line));
      } catch {
        // ignore malformed lines
      }
    }
  };
}

/**
 * Sends JSON lines over a Bun socket. Bun's write sends only what fits right away and
 * drops the rest, so what doesn't fit is kept here until the socket drains: call
 * `flush` from its drain handler.
 */
export class LineWriter {
  private pending = new Uint8Array(0);
  constructor(private readonly sock: { write(data: Uint8Array): number }) {}

  send(msg: unknown) {
    const line = new TextEncoder().encode(JSON.stringify(msg) + "\n");
    if (!this.pending.length) this.pending = line;
    else {
      const both = new Uint8Array(this.pending.length + line.length);
      both.set(this.pending);
      both.set(line, this.pending.length);
      this.pending = both;
    }
    this.flush();
  }

  flush() {
    while (this.pending.length) {
      const n = this.sock.write(this.pending);
      if (n <= 0) return;
      this.pending = this.pending.subarray(n);
    }
  }
}
