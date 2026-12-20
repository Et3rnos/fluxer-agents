import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { STATE_DIR, STATE_FILE } from "./config";

export interface AgentRecord {
  /** Fluxer channel id; also the agent's key. */
  channelId: string;
  guildId: string;
  /** Application id; equals the bot's user id. */
  appId: string;
  botToken: string;
  /** Claude Code session id, fixed at creation so restarts can --resume it. */
  sessionId: string;
  /** Set once claude has been launched with --session-id (later launches use --resume). */
  launched?: boolean;
  /** Channel name the agent last knew (to detect renames, even while the daemon was down). */
  channelName?: string;
  /** Name of the agent's zellij tab, so it can be found again after a rename or restart. */
  tabName?: string;
  /** What the agent runs: pi when its channel's topic has a [pi] tag, else Claude Code. */
  harness?: "pi";
  /** Model from the tag ([pi provider/model]); pi's default when unset. */
  piModel?: string;
}

export interface State {
  fluxerUrl: string;
  apiBase: string;
  gatewayUrl: string;
  /** The human's session token (flx_...). Used to listen and to create bots. */
  userToken: string;
  userId: string;
  username: string;
  agents: Record<string, AgentRecord>;
  /** Bots of retired agents, given to the next new agents (Fluxer allows 25 per account). */
  spareBots?: { appId: string; botToken: string }[];
  /**
   * Permission prompts posted in chat and not yet answered, by message id. Kept on
   * disk so a reaction still reaches the agent after a daemon restart.
   */
  approvals?: Record<string, { agentId: string; requestId: string; channelId: string }>;
  /** Webhook per server used to post status notices in #project (no bot needed). */
  projectHooks?: Record<string, { channelId: string; id: string; token: string }>;
  /** The member-list roles created per server (kept by id, so renaming them is fine). */
  guildRoles?: Record<string, { user: string; agents: string }>;
  /** Last #project notice per server, so the same notice isn't posted again. */
  projectNotices?: Record<string, string>;
}

export function loadState(): State | undefined {
  if (!existsSync(STATE_FILE)) return undefined;
  return JSON.parse(readFileSync(STATE_FILE, "utf8")) as State;
}

export function saveState(state: State) {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, STATE_FILE);
}
