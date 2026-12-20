import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The tool's name. It names the state folder, the socket, the agents' temp folders,
 * the zellij sessions' prefix and the #project webhook, so renaming is this line
 * (plus package.json and the repo). Existing state lives under the old name until moved.
 */
export const APP_NAME = "fluxer-agents";

/** Absolute path of the repository root (where package.json lives). */
export const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

export const STATE_DIR =
  process.env.FLUXER_AGENTS_STATE_DIR ??
  join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), APP_NAME);

export const STATE_FILE = join(STATE_DIR, "state.json");
export const AGENTS_DIR = join(STATE_DIR, "agents");
/**
 * Each agent's own temp folder: Claude Code's temp files and scratchpad
 * (CLAUDE_CODE_TMPDIR) and downloaded chat attachments. Kept short so sandboxed
 * commands get a $TMPDIR inside it rather than Claude Code's shared fallback, and
 * the agent gets access to its own folder only (see agent/launch.ts).
 */
export const AGENT_TMP_ROOT = join("/var/tmp", APP_NAME);
export const agentTmpDir = (channelId: string) => join(AGENT_TMP_ROOT, channelId);
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

export const SOCKET_PATH =
  process.env.FLUXER_AGENTS_SOCKET ?? join(process.env.XDG_RUNTIME_DIR ?? STATE_DIR, `${APP_NAME}.sock`);

/** Name of the reserved channel whose topic holds the project's absolute path. */
export const PROJECT_CHANNEL = "project";

/**
 * An agent's harness, from its channel's topic: `[pi]` or `[pi provider/model]` anywhere
 * in it runs pi, anything else Claude Code. `topic` is returned without the tag.
 */
export function parseTopic(topic: string | null | undefined): { harness?: "pi"; piModel?: string; topic: string } {
  const tag = /\[pi(?:[:\s]\s*([^\]\s]+))?\s*\]/i;
  const m = tag.exec(topic ?? "");
  const rest = (topic ?? "").replace(tag, "").replace(/\s{2,}/g, " ").trim();
  return m ? { harness: "pi", piModel: m[1], topic: rest } : { topic: rest };
}

/** Prefix of every zellij session this tool manages. */
export const ZELLIJ_PREFIX = `${APP_NAME.split("-").map((w) => w[0]).join("")}-`; // "fa-"

/** Name the MCP channel server is registered under (tools become mcp__fluxer__*). */
export const MCP_SERVER_NAME = "fluxer";

export const APPROVE_EMOJI = "✅";
export const DENY_EMOJI = "❌";

// Permissions given to each agent bot when it is installed in a server.
const P = {
  ADD_REACTIONS: 1n << 6n,
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  EMBED_LINKS: 1n << 14n,
  ATTACH_FILES: 1n << 15n,
  READ_MESSAGE_HISTORY: 1n << 16n,
};
export const BOT_PERMISSIONS = Object.values(P).reduce((a, b) => a | b, 0n).toString();
