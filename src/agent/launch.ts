#!/usr/bin/env bun
/**
 * Runs inside an agent's zellij tab: starts claude (or pi) for one channel and, if it
 * exits, waits for Enter and starts it again (resuming the same session).
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Glob } from "bun";
import { AGENTS_DIR, agentTmpDir, MCP_SERVER_NAME, ROOT, SOCKET_PATH } from "../config";
import { type AgentRecord, loadState } from "../state";

const channelId = process.argv[2];
const agent = channelId ? loadState()?.agents[channelId] : undefined;
if (!agent) {
  console.error(`No agent for channel ${channelId}. Is the daemon set up?`);
  await waitForEnter();
  process.exit(1);
}

const dir = join(AGENTS_DIR, agent.channelId);
const isPi = agent.harness === "pi";

/** True when Claude Code already has a transcript for this session id. */
function sessionExists(id: string) {
  const projects = join(homedir(), ".claude", "projects");
  if (!existsSync(projects)) return false;
  for (const _ of new Glob(`*/${id}.jsonl`).scanSync({ cwd: projects })) return true;
  return false;
}

async function waitForEnter() {
  const name = agent?.harness ?? "claude";
  process.stdout.write(`Press Enter to start ${name} again, or close this tab.\n`);
  for await (const _ of console) return;
}

// Stop hook: lets the daemon stop the typing indicator when a turn ends.
const hook = `${process.execPath} ${join(ROOT, "src", "agent", "hook.ts")}`;
// The agent's own temp folder (scratchpad, temp files, attachments), private to it.
const scratch = agentTmpDir(agent.channelId);
mkdirSync(scratch, { recursive: true, mode: 0o700 });

const settings = JSON.stringify({
  hooks: {
    Stop: [{ hooks: [{ type: "command", command: hook, timeout: 5 }] }],
    // Runs instead of Stop when an API error (safeguards, usage limit...) ends the turn.
    StopFailure: [{ hooks: [{ type: "command", command: `${hook} failed`, timeout: 5 }] }],
    PreToolUse: [
      { matcher: "*", hooks: [{ type: "command", command: `${hook} activity`, timeout: 5 }] },
      // Questions are asked in the chat; the hook waits (up to a day) for the answers.
      { matcher: "AskUserQuestion", hooks: [{ type: "command", command: `${hook} ask`, timeout: 86_400 }] },
    ],
  },
  // Shell commands run in Claude Code's OS sandbox (bubblewrap on Linux): writes only
  // inside the project and temp dir. The network is left open ("*"): only the
  // filesystem is restricted. Sandboxed commands run without a prompt; anything that
  // needs to leave the sandbox asks in the chat.
  sandbox: {
    enabled: true,
    autoAllowBashIfSandboxed: true,
    failIfUnavailable: true,
    network: { allowedDomains: ["*"] },
    // Its temp folder is writable from the sandbox too (created above: Linux ignores
    // allowWrite entries for paths that don't exist yet).
    filesystem: { allowWrite: [scratch] },
  },
  // Read and edit its own temp folder without asking. Rules rather than --add-dir,
  // which makes Claude Code ask you to trust the folder at every new agent's start.
  permissions: { allow: [`Read(/${scratch}/**)`, `Edit(/${scratch}/**)`] },
  // The project's .mcp.json servers, approved up front: otherwise claude stops at start to
  // ask "New MCP server found in this project", with nobody there to answer.
  enabledMcpjsonServers: projectMcpServers(),
});

/** Names of the servers in the project's .mcp.json when the agent starts. */
function projectMcpServers(): string[] {
  try {
    return Object.keys(JSON.parse(readFileSync(join(process.cwd(), ".mcp.json"), "utf8")).mcpServers ?? {});
  } catch {
    return []; // no .mcp.json, or unreadable
  }
}

/** Our chat tools and your MCP servers (~/.claude.json, the project's .mcp.json), as allow rules. */
function mcpAllowRules(): string[] {
  const names = new Set<string>([MCP_SERVER_NAME]);
  const readServers = (file: string, pick: (j: any) => any) => {
    try {
      for (const n of Object.keys(pick(JSON.parse(readFileSync(file, "utf8"))) ?? {})) names.add(n);
    } catch {
      // missing or unreadable: nothing to add
    }
  };
  readServers(join(homedir(), ".claude.json"), (j) => j.mcpServers);
  readServers(join(homedir(), ".claude.json"), (j) => j.projects?.[process.cwd()]?.mcpServers);
  readServers(join(process.cwd(), ".mcp.json"), (j) => j.mcpServers);
  // Tool names replace characters other than letters, digits, _ and - with _.
  return [...names].map((n) => `mcp__${n.replace(/[^A-Za-z0-9_-]/g, "_")}`);
}

/** pi, with our extension for the chat and pi-mcp-adapter for MCP servers. No sandbox or prompts. */
function piArgs(a: AgentRecord): string[] {
  return [
    "pi",
    // Creates the session the first time, continues it afterwards.
    "--session-id", a.sessionId,
    "--session-dir", join(dir, "pi-sessions"),
    "--append-system-prompt", join(dir, "prompt.md"),
    "--extension", join(ROOT, "src", "agent", "pi-extension.ts"),
    "--extension", join(ROOT, "node_modules", "pi-mcp-adapter"),
    "--mcp-config", join(dir, "pi-mcp.json"),
    // Nobody is at the terminal to answer trust questions; the folder is the one in #project.
    "--mcp-project-servers", "allow",
    "--approve",
    ...(a.piModel ? ["--model", a.piModel] : []),
  ];
}

for (;;) {
  const args = isPi ? piArgs(agent) : [
    "claude",
    ...(sessionExists(agent.sessionId) ? ["--resume", agent.sessionId] : ["--session-id", agent.sessionId]),
    "--mcp-config", join(dir, "mcp.json"),
    "--dangerously-load-development-channels", `server:${MCP_SERVER_NAME}`,
    "--append-system-prompt-file", join(dir, "prompt.md"),
    // Use the current prompt.md on every start, not the one recorded when the
    // conversation began (it carries the project path and other agents' names).
    "--system-prompt-snapshot", "off",
    // auto: a classifier approves routine actions (including commands the sandbox can't
    // cover, like ones reaching a local dev server) instead of asking; blocked actions
    // are reported, and Claude Code falls back to asking in the chat after repeated blocks.
    "--permission-mode", "auto",
    // MCP tools (our fluxer tools, Claude in Chrome, your servers) run without prompts.
    "--allowedTools", ...mcpAllowRules(),
    "--settings", settings,
  ];
  const proc = Bun.spawn(args, {
    stdio: ["inherit", "inherit", "inherit"],
    env: {
      ...process.env,
      FLUXER_AGENTS_AGENT: agent.channelId,
      FLUXER_AGENTS_SOCKET: SOCKET_PATH,
      CLAUDE_CODE_TMPDIR: scratch,
      // Sandboxed commands get a $TMPDIR under the system temp dir: make that this folder too.
      TMPDIR: scratch,
    },
  });
  const code = await proc.exited;
  console.log(`\n${args[0]} exited with code ${code}.`);
  await waitForEnter();
}
