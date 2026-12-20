#!/usr/bin/env bun
import { Daemon } from "./daemon/daemon";
import { discover, FluxerError, Rest } from "./fluxer/rest";
import { loadState, saveState, type State } from "./state";
import { APP_NAME, ROOT, STATE_FILE } from "./config";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const [cmd, ...args] = process.argv.slice(2);

async function readHidden(question: string): Promise<string> {
  process.stdout.write(question);
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    for await (const line of console) return line;
    return "";
  }
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  return new Promise((resolve) => {
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(value);
        }
        if (ch === "\u0003") process.exit(130);
        if (ch === "\u007f") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function login() {
  const flag = (name: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const url = flag("url") ?? loadState()?.fluxerUrl ?? "http://localhost:8091";
  const d = await discover(url);
  const anon = new Rest(d.endpoints.api);

  let token = flag("token") ?? process.env.FLUXER_TOKEN;
  let password = process.env.FLUXER_PASSWORD;
  if (!token) {
    const login = flag("user") ?? prompt("Fluxer username:")?.trim();
    password ??= await readHidden("Password: ");
    if (!login || !password) throw new Error("username and password are required");
    process.stdout.write("Signing in (solving the instance's proof-of-work captcha)…\n");
    const res = await anon.post("/auth/login", { login, password });
    if (!res?.token) throw new Error("This account needs a second factor; pass a session token with --token instead");
    token = res.token as string;
  }

  const me = await new Rest(d.endpoints.api, token).me();
  const prev = loadState();
  // Same account: keep everything the daemon remembers (roles, webhooks, prompts...).
  const same = prev && prev.userId === me.id;
  const state: State = {
    ...(same ? prev : {}),
    fluxerUrl: url,
    apiBase: d.endpoints.api,
    gatewayUrl: d.endpoints.gateway,
    userToken: token,
    userId: me.id,
    username: me.username,
    agents: same ? prev.agents : {},
  };
  saveState(state);
  console.log(`Signed in as @${me.username}. Saved to ${STATE_FILE}`);
}

async function start() {
  const state = loadState();
  if (!state) throw new Error("Not signed in. Run: bun run cli login");
  await new Daemon(state).start();
}

/** Runs the daemon as a background service: systemd on Linux, launchd on macOS. */
async function installService() {
  if (process.platform === "darwin") return installLaunchAgent();
  const unit = `${APP_NAME}.service`;
  const file = join(homedir(), ".config", "systemd", "user", unit);
  mkdirSync(join(homedir(), ".config", "systemd", "user"), { recursive: true });
  writeFileSync(
    file,
    `[Unit]
Description=${APP_NAME} daemon (Fluxer <-> Claude Code agents)
After=network-online.target

[Service]
WorkingDirectory=${ROOT}
ExecStart=${process.execPath} ${join(ROOT, "src", "cli.ts")} start
# zellij, claude and bun must be found; this is the PATH install-service ran with.
Environment=PATH=${process.env.PATH}
Restart=on-failure
RestartSec=5
# Stopping or restarting the daemon must not kill the agents' zellij sessions.
KillMode=process

[Install]
WantedBy=default.target
`,
  );
  console.log(`Wrote ${file}`);
  const run = (args: string[]) => Bun.spawnSync(["systemctl", "--user", ...args], { stdout: "inherit", stderr: "inherit" });
  run(["daemon-reload"]);
  run(["enable", "--now", unit]);
  console.log(`Enabled. Logs: journalctl --user -u ${unit} -f`);
  console.log("To keep it running while you're logged out: loginctl enable-linger $USER");
}

/** macOS: a launch agent that starts the daemon at login and restarts it if it fails. */
function installLaunchAgent() {
  const label = `dev.${APP_NAME}`;
  const file = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
  const logFile = join(homedir(), "Library", "Logs", `${APP_NAME}.log`);
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(
    file,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array><string>${esc(process.execPath)}</string><string>${esc(join(ROOT, "src", "cli.ts"))}</string><string>start</string></array>
  <key>WorkingDirectory</key><string>${esc(ROOT)}</string>
  <!-- zellij, claude and bun must be found; this is the PATH install-service ran with. -->
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${esc(process.env.PATH ?? "")}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <!-- Stopping or restarting the daemon must not kill the agents' zellij sessions. -->
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>${esc(logFile)}</string>
  <key>StandardErrorPath</key><string>${esc(logFile)}</string>
</dict>
</plist>
`,
  );
  console.log(`Wrote ${file}`);
  const domain = `gui/${process.getuid!()}`;
  Bun.spawnSync(["launchctl", "bootout", `${domain}/${label}`], { stdout: "ignore", stderr: "ignore" });
  Bun.spawnSync(["launchctl", "bootstrap", domain, file], { stdout: "inherit", stderr: "inherit" });
  console.log(`Started. Logs: tail -f ${logFile}`);
}

function status() {
  const state = loadState();
  if (!state) return console.log("Not signed in.");
  console.log(`Fluxer ${state.fluxerUrl} as @${state.username}`);
  const agents = Object.values(state.agents);
  console.log(`${agents.length} agent(s):`);
  for (const a of agents)
    console.log(`  channel ${a.channelId}  bot ${a.appId}  session ${a.sessionId}`);
}

try {
  switch (cmd) {
    case "login":
      await login();
      break;
    case "start":
      await start();
      break;
    case "status":
      status();
      break;
    case "install-service":
      await installService();
      break;
    default:
      console.log(`usage: bun run cli <command>

  login [--url URL] [--user NAME] [--token flx_…]   sign in to Fluxer as yourself
  start                                             run the bridge daemon (foreground)
  install-service                                   run the daemon as a service (systemd, or launchd on macOS)
  status                                            show known agents`);
  }
} catch (e) {
  console.error(e instanceof FluxerError ? e.message : (e as Error)?.stack ?? e);
  process.exit(1);
}
