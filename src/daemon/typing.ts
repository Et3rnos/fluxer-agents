/**
 * The typing indicator: an agent shows as typing from the moment a message is delivered
 * to it until its turn ends (Stop hook). Fluxer shows typing for ~10s per ping and has
 * no way to cancel it, which is what the timing below works around.
 */

/** Typing shows for ~10s per ping; refresh a bit sooner. */
const REFRESH_MS = 8000;
/**
 * A post clears the indicator. It comes back when the agent starts another tool
 * (PreToolUse hook), or after this long if its turn still hasn't ended (a long think
 * with no tools). Must comfortably exceed the few seconds an agent spends writing
 * its terminal wrap-up after its final message, or typing reappears after the reply.
 */
const AFTER_POST_MS = 20_000;
const TICK_MS = 2000;
/** Never show an agent typing for longer than this without a Stop hook. */
const MAX_MS = 30 * 60_000;

interface Entry {
  channels: Set<string>;
  timer: ReturnType<typeof setInterval>;
  started: number;
  /** Waiting on the user (permission prompt, question): not typing. */
  paused: boolean;
  /** Last time the agent posted in each channel; typing is held back briefly after a post. */
  lastPost: Map<string, number>;
  /** Last typing ping per channel. */
  lastPing: Map<string, number>;
  /** Last time the agent started a tool: it's still working. */
  lastActivity: number;
}

export class Typing {
  private agents = new Map<string, Entry>();

  constructor(
    /** Sends one typing ping for the agent in a channel. */
    private readonly ping: (agentId: string, channelId: string) => void,
    /** Called when an agent's turn is over. */
    private readonly onStop: (agentId: string) => void,
  ) {}

  /** Whether the agent is mid-turn. */
  has(agentId: string) {
    return this.agents.has(agentId);
  }

  start(agentId: string, channelId: string) {
    let t = this.agents.get(agentId);
    if (!t) {
      t = {
        channels: new Set(),
        started: Date.now(),
        paused: false,
        lastPost: new Map(),
        lastPing: new Map(),
        lastActivity: 0,
        timer: setInterval(() => this.tick(agentId), TICK_MS),
      };
      this.agents.set(agentId, t);
    }
    t.channels.add(channelId);
    t.paused = false;
    this.tick(agentId);
  }

  stop(agentId: string) {
    const t = this.agents.get(agentId);
    if (t) clearInterval(t.timer);
    this.agents.delete(agentId);
    this.onStop(agentId);
  }

  pause(agentId: string) {
    const t = this.agents.get(agentId);
    if (t) t.paused = true;
  }

  resume(agentId: string) {
    const t = this.agents.get(agentId);
    if (!t) return;
    t.paused = false;
    this.tick(agentId);
  }

  /** The agent started a tool: it's still working, so show typing again right away if a post cleared it. */
  activity(agentId: string) {
    const t = this.agents.get(agentId);
    if (!t) return;
    t.lastActivity = Date.now();
    this.tick(agentId);
  }

  posted(agentId: string, channelId: string) {
    this.agents.get(agentId)?.lastPost.set(channelId, Date.now());
  }

  private tick(agentId: string) {
    const t = this.agents.get(agentId);
    if (!t) return;
    if (Date.now() - t.started > MAX_MS) return this.stop(agentId);
    if (t.paused) return;
    const now = Date.now();
    for (const ch of t.channels) {
      const post = t.lastPost.get(ch) ?? 0;
      const ping = t.lastPing.get(ch) ?? 0;
      // Right after the agent posts, hold off unless it has started another tool since:
      // if that was its final message, the indicator would otherwise linger after the
      // reply (it can't be cancelled). A tool start shows it's still working.
      if (now - post < AFTER_POST_MS && t.lastActivity <= post) continue;
      // Still visible from the last ping (and no post has cleared it since).
      if (ping > post && now - ping < REFRESH_MS) continue;
      t.lastPing.set(ch, now);
      this.ping(agentId, ch);
    }
  }
}
