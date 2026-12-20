#!/usr/bin/env bun
/**
 * Claude Code hooks (configured by launch.ts):
 * - `hook.ts` (Stop): the turn ended, so the daemon stops the typing indicator.
 * - `hook.ts failed` (StopFailure): an API error ended the turn (Stop doesn't run then), so
 *   the daemon stops typing and says why in the chat.
 * - `hook.ts activity` (PreToolUse): the agent is starting a tool, so it's still working.
 * - `hook.ts ask` (PreToolUse on AskUserQuestion): relays the questions to the chat,
 *   waits for the answers and returns them, so the terminal dialog never opens. If the
 *   daemon isn't reachable it prints nothing and the dialog opens as usual.
 */
import { SOCKET_PATH } from "../config";
import { lineReader, type ToAgent, type ToDaemon } from "../protocol";

if (process.argv[2] === "ask") {
  const agent = process.env.FLUXER_AGENTS_AGENT;
  let input: any;
  try {
    input = JSON.parse(await Bun.stdin.text());
  } catch {
    process.exit(0);
  }
  const questions = input?.tool_input?.questions;
  if (!agent || !Array.isArray(questions)) process.exit(0);
  const answers = await new Promise<Record<string, string> | undefined>(async (resolve) => {
    try {
      const read = lineReader((m: ToAgent) => {
        if (m.t === "answers") resolve(m.answers);
      });
      const sock = await Bun.connect({
        unix: SOCKET_PATH,
        socket: { data: (_s, chunk) => read(chunk), close: () => resolve(undefined), error: () => resolve(undefined) },
      });
      sock.write(JSON.stringify({ t: "question", agent, questions } satisfies ToDaemon) + "\n");
    } catch {
      resolve(undefined);
    }
  });
  if (answers) {
    console.log(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput: { ...input.tool_input, answers },
        },
      }),
    );
  }
  process.exit(0);
}

const agent = process.env.FLUXER_AGENTS_AGENT;
const activity = process.argv[2] === "activity";
const failed = process.argv[2] === "failed";
let msg: ToDaemon | undefined;
if (agent && activity) {
  let tool = "";
  try {
    tool = String(JSON.parse(await Bun.stdin.text())?.tool_name ?? "");
  } catch {
    // no hook input: still counts as activity
  }
  msg = { t: "activity", agent, tool };
} else if (agent && failed) {
  let input: any;
  try {
    input = JSON.parse(await Bun.stdin.text());
  } catch {
    // no hook input: still report the failure
  }
  // A subagent's failure doesn't end the agent's own turn.
  if (!input?.agent_id)
    msg = {
      t: "turn_failed",
      agent,
      error: String(input?.error ?? "unknown"),
      message: String(input?.last_assistant_message ?? ""),
    };
} else if (agent) {
  msg = { t: "turn_end", agent };
}
if (msg) {
  try {
    const done = Promise.withResolvers<void>();
    const sock = await Bun.connect({
      unix: SOCKET_PATH,
      socket: { data() {}, close: () => done.resolve(), error: () => done.resolve(), drain() {} },
    });
    sock.end(JSON.stringify(msg) + "\n");
    await Promise.race([done.promise, Bun.sleep(1000)]);
  } catch {
    // daemon not running: nothing to stop
  }
}
process.exit(0);
