// Thin wrapper over the zellij CLI. One zellij session per Fluxer server, one tab per agent.

export interface Pane {
  tabId: number;
  tabName: string;
  paneId: string; // e.g. terminal_3
  isTerminal: boolean;
  exited: boolean;
}

async function run(args: string[], opts: { allowFail?: boolean } = {}): Promise<string> {
  const proc = Bun.spawn(["zellij", ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0 && !opts.allowFail) throw new Error(`zellij ${args.join(" ")} failed (${code}): ${err.trim()}`);
  return out;
}

const action = (session: string, ...args: string[]) => run(["--session", session, "action", ...args]);

/** Names of running (not exited) sessions. */
export async function runningSessions(): Promise<Set<string>> {
  const out = await run(["list-sessions", "--no-formatting"], { allowFail: true });
  const names = new Set<string>();
  for (const line of out.split("\n")) {
    const name = line.trim().split(/\s+/)[0];
    if (name && !line.includes("EXITED")) names.add(name);
  }
  return names;
}

/** Starts the session if it isn't running. Returns whether it was just created. */
export async function ensureSession(session: string, cwd: string): Promise<boolean> {
  if ((await runningSessions()).has(session)) return false;
  // A dead (resurrectable) session with the same name would be resurrected instead; drop it.
  await run(["delete-session", "--force", session], { allowFail: true });
  // No welcome screens: nobody is there to close them, and they get in the way of new tabs.
  const quiet = ["options", "--show-startup-tips", "false", "--show-release-notes", "false", "--show-setup-screen", "false"];
  const proc = Bun.spawn(["zellij", "attach", "--create-background", session, ...quiet], { cwd, stdout: "ignore", stderr: "ignore" });
  await proc.exited;
  return true;
}

/**
 * zellij can't lay out a new tab in a detached session that has never had a
 * client ("Not enough room for panes"), so attach a throwaway headless client
 * on a pseudo-terminal while creating tabs.
 */
export async function withClient<T>(session: string, fn: () => Promise<T>): Promise<T> {
  const cmd = `stty cols 200 rows 50; exec zellij attach ${shellQuote(session)}`;
  // macOS's BSD script takes the command after the file, quits at once when its input is a
  // socket (as Bun's "pipe" is), and types Ctrl-D into the session when its input ends. So
  // there it gets a pipe that never closes, in its own process group, killed all at once.
  const mac = process.platform === "darwin";
  const client = mac
    ? Bun.spawn(["sh", "-c", `sleep 2147483647 | script -q /dev/null sh -c ${shellQuote(cmd)}`], {
        stdout: "ignore",
        stderr: "ignore",
        stdin: "ignore",
        detached: true,
      })
    : Bun.spawn(["script", "-qfc", cmd, "/dev/null"], { stdout: "ignore", stderr: "ignore", stdin: "pipe" });
  try {
    await Bun.sleep(800);
    return await fn();
  } finally {
    if (!mac) client.kill();
    else
      try {
        process.kill(-client.pid, "SIGKILL");
      } catch {
        // already gone
      }
  }
}

export async function listPanes(session: string): Promise<Pane[]> {
  // A session that was just created answers with empty output for a moment.
  let out = "";
  for (let i = 0; i < 20 && !out.trim(); i++) {
    if (i) await Bun.sleep(250);
    out = await action(session, "list-panes", "-a", "-j");
  }
  const raw = JSON.parse(out) as any[];
  return raw.map((p) => ({
    tabId: Number(p.tab_id),
    tabName: String(p.tab_name),
    paneId: `${p.is_plugin ? "plugin" : "terminal"}_${p.id}`,
    isTerminal: !p.is_plugin,
    exited: Boolean(p.exited),
  }));
}

/** Creates a tab running `command` and returns its tab id. */
export async function newTab(session: string, name: string, cwd: string, command: string[]): Promise<number> {
  const out = await action(session, "new-tab", "--no-focus", "--name", name, "--cwd", cwd, "--", ...command);
  return Number(out.trim());
}

export const closeTab = (session: string, tabId: number) => action(session, "close-tab-by-id", String(tabId));
export const renameTab = (session: string, tabId: number, name: string) =>
  action(session, "rename-tab-by-id", String(tabId), name);
export const dumpScreen = (session: string, paneId: string) => action(session, "dump-screen", "--pane-id", paneId);
export const sendKeys = (session: string, paneId: string, ...keys: string[]) =>
  action(session, "send-keys", "--pane-id", paneId, ...keys);

export function shellQuote(s: string) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function slug(s: string) {
  return (
    s
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "server"
  );
}
