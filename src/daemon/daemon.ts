/**
 * The bridge daemon. Listens to Fluxer as you, keeps one bot and one zellij tab (running
 * the agent) per text channel of each server you own, routes messages to agents, and
 * relays their permission prompts and questions to the chat.
 */
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  AGENTS_DIR,
  APP_NAME,
  APPROVE_EMOJI,
  BOT_PERMISSIONS,
  DENY_EMOJI,
  MCP_SERVER_NAME,
  PROJECT_CHANNEL,
  ROOT,
  SOCKET_PATH,
  parseTopic,
} from "../config";
import { Gateway } from "../fluxer/gateway";
import { FluxerError, Rest } from "../fluxer/rest";
import { type Channel, ChannelType, type Guild, type Message, type ReactionEvent } from "../fluxer/types";
import { LineWriter, lineReader, type ToAgent, type ToDaemon } from "../protocol";
import { type AgentRecord, type State, saveState } from "../state";
import * as zj from "../zellij";
import { writeAgentFiles } from "./agent-files";
import { Housekeeping } from "./housekeeping";
import { Questions } from "./questions";
import { callTool, download, resolveMentions } from "./tools";
import { Typing } from "./typing";
import {
  agentChannels,
  botUsername,
  type Conn,
  type GuildInfo,
  log,
  projectPath,
  sameHarness,
  sessionName,
  truncate,
} from "./util";

export class Daemon {
  private user: Rest;
  private gateway?: Gateway;
  private housekeeping: Housekeeping;
  private typing: Typing;
  private questions: Questions;
  private guilds = new Map<string, GuildInfo>();
  /** Connected channel servers, by agent. */
  private conns = new Map<string, Conn>();
  /** Messages for agents that aren't connected yet. */
  private queues = new Map<string, ToAgent[]>();
  private bots = new Map<string, Rest>();
  private tabs = new Map<string, { session: string; tabId: number }>();
  private guildLocks = new Map<string, Promise<void>>();
  /** Agents whose harness changed while they were busy. */
  private restartWhenIdle = new Set<string>();
  /** Presence-only gateway sessions of agent bots, open while the agent runs (shows them online). */
  private presence = new Map<string, Gateway>();
  /** Channel each agent was last addressed in (where its questions and errors go). */
  private lastChat = new Map<string, string>();

  constructor(private state: State) {
    this.user = new Rest(state.apiBase, state.userToken);
    this.housekeeping = new Housekeeping(this.user, state);
    this.typing = new Typing(
      (agentId, channelId) => {
        const a = this.state.agents[agentId];
        if (a) this.bot(a).typing(channelId).catch(() => {});
      },
      // Its turn ended: a pending switch to another harness can happen now.
      (agentId) => {
        const a = this.state.agents[agentId];
        if (a && this.restartWhenIdle.has(agentId)) this.reconcile(a.guildId);
      },
    );
    this.questions = new Questions((agentId) => this.typing.resume(agentId));
  }

  async start() {
    const me = await this.user.me();
    if (me.id !== this.state.userId) throw new Error("Stored session belongs to another user; run login again");
    this.listen();
    this.gateway = new Gateway(this.state.gatewayUrl, this.state.userToken, (ev) => this.onDispatch(ev.t, ev.d), log, {
      // Away, so this always-on session never counts as the user being active:
      // Fluxer holds back mobile pushes while any session is online and not AFK.
      presence: { status: "idle", afk: true },
    });
    this.gateway.start();
    setInterval(() => void this.watchDialogs(), 3000);
    setInterval(() => this.recheckMissingProjects(), 10_000);
    void this.retireDeletedServers();
    log(`daemon running as @${me.username}; socket ${SOCKET_PATH}`);
  }

  // --- Gateway events -------------------------------------------------------

  private async onDispatch(t: string, d: any) {
    switch (t) {
      case "READY":
        for (const g of d.guilds ?? []) if (!g.unavailable) this.upsertGuild(g);
        break;
      case "GUILD_CREATE":
      case "GUILD_SYNC":
        this.upsertGuild(d);
        break;
      case "GUILD_UPDATE": {
        const g = this.guilds.get(d.id ?? d.guild_id);
        if (g) g.name = d.name;
        break;
      }
      case "GUILD_DELETE":
        if (!d.unavailable) await this.removeGuild(d.id);
        break;
      case "CHANNEL_CREATE":
      case "CHANNEL_UPDATE":
        if (d.guild_id) {
          const g = this.guilds.get(d.guild_id);
          if (!g) break;
          const old = g.channels.get(d.id);
          g.channels.set(d.id, d);
          const rec = this.state.agents[d.id];
          if (t === "CHANNEL_UPDATE" && rec && d.name !== PROJECT_CHANNEL) {
            // A changed [pi] tag restarts the agent instead (see syncTabs).
            const topic = parseTopic(d.topic).topic;
            if (parseTopic(old?.topic).topic !== topic && sameHarness(rec, d))
              this.deliver(d.id, {
                t: "event",
                content: `Your channel's topic was changed to: ${topic || "(none)"}`,
                meta: { kind: "system", chat_id: d.id },
              });
          }
          this.reconcile(d.guild_id);
        }
        break;
      case "CHANNEL_DELETE":
        if (d.guild_id) {
          this.guilds.get(d.guild_id)?.channels.delete(d.id);
          this.reconcile(d.guild_id); // retires its agent
        }
        break;
      case "MESSAGE_CREATE":
        await this.onMessage(d);
        break;
      case "MESSAGE_REACTION_ADD":
        await this.onReaction(d);
        break;
      case "MESSAGE_REACTION_REMOVE":
        if (d.user_id === this.state.userId) this.questions.onReaction(d, false);
        break;
    }
  }

  private upsertGuild(g: Guild & { channels?: Channel[]; properties?: any }) {
    // Guild ready objects may nest the guild fields under `properties`.
    const props = g.properties ?? g;
    const info: GuildInfo = {
      id: g.id,
      name: props.name ?? g.name,
      ownerId: props.owner_id ?? g.owner_id,
      channels: new Map((g.channels ?? []).map((c) => [c.id, { ...c, guild_id: g.id }])),
    };
    this.guilds.set(g.id, info);
    this.reconcile(g.id);
  }

  private async removeGuild(guildId: string) {
    const g = this.guilds.get(guildId);
    if (g) {
      log(`server "${g.name}" is gone; stopping its zellij session`);
      Bun.spawn(["zellij", "kill-session", sessionName(g)], { stdout: "ignore", stderr: "ignore" });
    }
    for (const a of Object.values(this.state.agents)) if (a.guildId === guildId) await this.retireAgent(a.channelId);
    this.guilds.delete(guildId);
  }

  /** Servers deleted while the daemon was down: their agents never got a GUILD_DELETE. */
  private async retireDeletedServers() {
    const guildIds = new Set(Object.values(this.state.agents).map((a) => a.guildId));
    for (const id of guildIds) {
      try {
        await this.user.guild(id);
      } catch (e) {
        if (e instanceof FluxerError && e.status === 404) await this.removeGuild(id);
      }
    }
  }

  /**
   * An agent whose channel (or server) was deleted: stop it and remove its bot from the
   * server. The bot is kept as a spare for the next new channel, since Fluxer allows only
   * 25 bots per account and deleting one needs your password.
   */
  private async retireAgent(agentId: string) {
    const rec = this.state.agents[agentId];
    if (!rec) return;
    delete this.state.agents[agentId];
    (this.state.spareBots ??= []).push({ appId: rec.appId, botToken: rec.botToken });
    for (const [id, ap] of Object.entries(this.state.approvals ?? {})) if (ap.agentId === agentId) delete this.state.approvals![id];
    saveState(this.state);

    this.typing.stop(agentId);
    this.questions.end(agentId);
    this.restartWhenIdle.delete(agentId);
    this.lastChat.delete(agentId);
    this.bots.delete(agentId);
    this.setOnline(rec, false);
    this.conns.get(agentId)?.end();
    this.conns.delete(agentId);
    const g = this.guilds.get(rec.guildId);
    if (g) {
      const session = sessionName(g);
      const tabId =
        this.tabs.get(agentId)?.tabId ??
        (await zj.listPanes(session).catch(() => [])).find((p) => p.tabName === rec.tabName)?.tabId;
      if (tabId !== undefined) await zj.closeTab(session, tabId).catch(() => {});
    }
    this.tabs.delete(agentId);
    rmSync(join(AGENTS_DIR, agentId), { recursive: true, force: true });
    await this.user.delete(`/guilds/${rec.guildId}/members/${rec.appId}`).catch(() => {}); // the server may be gone
    this.housekeeping.forgetRoles(rec.guildId, rec.appId);
    log(`retired agent ${agentId}; its bot is kept as a spare`);
  }

  /** Asks Fluxer, so a channel missing from an incomplete list doesn't retire its agent. */
  private async channelDeleted(channelId: string) {
    try {
      await this.user.channel(channelId);
      return false;
    } catch (e) {
      return e instanceof FluxerError && e.status === 404;
    }
  }

  /**
   * Shows an agent's bot as online while its agent is connected: a gateway session
   * only for presence (the daemon gets events through your session), so the
   * noisy events are left out.
   */
  private setOnline(a: AgentRecord, online: boolean) {
    const current = this.presence.get(a.channelId);
    if (online && !current) {
      const gw = new Gateway(this.state.gatewayUrl, a.botToken, () => {}, (m) => log(`bot presence ${a.channelId}: ${m}`), {
        presence: { status: "online" },
        ignored_events: [
          "MESSAGE_CREATE", "MESSAGE_UPDATE", "MESSAGE_DELETE", "MESSAGE_REACTION_ADD", "MESSAGE_REACTION_REMOVE",
          "TYPING_START", "PRESENCE_UPDATE", "GUILD_MEMBER_UPDATE", "CHANNEL_UPDATE",
        ],
      });
      gw.start();
      this.presence.set(a.channelId, gw);
    } else if (!online && current) {
      current.stop();
      this.presence.delete(a.channelId);
    }
  }

  // --- Reconciliation: server -> project, channel -> agent + tab ------------

  /** Serialised per guild, so overlapping events never create duplicate bots. */
  private reconcile(guildId: string) {
    this.enqueue(guildId, () => this.reconcileGuild(guildId));
  }

  /** Runs `fn` after any earlier work for this guild. */
  private enqueue(guildId: string, fn: () => Promise<void>) {
    const prev = this.guildLocks.get(guildId) ?? Promise.resolve();
    const next = prev.then(fn).catch((err) => log(`guild ${guildId} task failed: ${err?.stack ?? err}`));
    this.guildLocks.set(guildId, next);
  }

  /** A missing project folder may appear later: start the project once it exists. */
  private recheckMissingProjects() {
    for (const g of this.guilds.values())
      if (g.ownerId === this.state.userId && this.housekeeping.waitingForFolder(g) && projectPath(g)) this.reconcile(g.id);
  }

  private async reconcileGuild(guildId: string) {
    const g = this.guilds.get(guildId);
    if (!g || g.ownerId !== this.state.userId) return; // only servers you own are projects

    await this.housekeeping.tidyNewServer(g);
    if (![...g.channels.values()].some((c) => c.name === PROJECT_CHANNEL)) {
      log(`"${g.name}": creating #${PROJECT_CHANNEL}; set its topic to the project's absolute path`);
      await this.user.post(`/guilds/${g.id}/channels`, { name: PROJECT_CHANNEL, type: ChannelType.GUILD_TEXT, topic: null });
      return; // CHANNEL_CREATE will reconcile again
    }
    const path = projectPath(g);
    await this.housekeeping.noticeProjectStatus(g, path);
    if (!path) return;

    await this.housekeeping.quietJoins(g);
    const wanted = agentChannels(g);
    // First retire agents whose channel was deleted, so new channels can reuse their bots.
    const wantedIds = new Set(wanted.map((c) => c.id));
    for (const a of Object.values(this.state.agents))
      if (a.guildId === g.id && !wantedIds.has(a.channelId) && (await this.channelDeleted(a.channelId)))
        await this.retireAgent(a.channelId);
    for (const ch of wanted) await this.ensureAgent(g, ch, path);
    await this.housekeeping.ensureRoles(g).catch((e) => log(`"${g.name}": roles: ${e?.message ?? e}`));

    await this.syncTabs(g, path);
  }

  private async ensureAgent(g: GuildInfo, ch: Channel, path: string) {
    let rec = this.state.agents[ch.id];
    if (!rec) {
      rec = { channelId: ch.id, guildId: g.id, ...(await this.newBot(g, ch)), sessionId: randomUUID() };
      this.state.agents[ch.id] = rec;
      saveState(this.state);
    }
    if (rec.channelName !== ch.name) {
      if (rec.channelName) await this.onRenamed(g, rec, rec.channelName, ch.name!);
      rec.channelName = ch.name;
      saveState(this.state);
    }
    try {
      await this.user.post("/oauth2/authorize/consent", {
        client_id: rec.appId,
        scope: "bot",
        guild_id: g.id,
        permissions: BOT_PERMISSIONS,
      });
      log(`"${g.name}": installed the #${ch.name} bot`);
    } catch (e) {
      if (!(e instanceof FluxerError && e.code === "BOT_ALREADY_IN_GUILD")) throw e;
    }
    writeAgentFiles(g, ch, path, rec);
  }

  /** A bot for a new agent: a spare one if there is any, else a new one. */
  private async newBot(g: GuildInfo, ch: Channel): Promise<{ appId: string; botToken: string }> {
    const profile = { username: botUsername(ch.name!), bio: `Agent for #${ch.name} in ${g.name}.` };
    for (let spare; (spare = this.state.spareBots?.shift()); ) {
      try {
        await this.user.patch(`/oauth2/applications/${spare.appId}/bot`, profile);
        log(`"${g.name}": reusing a spare bot for #${ch.name}`);
        return spare;
      } catch (e) {
        if (e instanceof FluxerError && e.status === 404) continue; // deleted by hand: try the next one
        this.state.spareBots!.unshift(spare);
        throw e;
      }
    }
    log(`"${g.name}": creating a bot for #${ch.name}`);
    const app = await this.user.post("/oauth2/applications", { name: `${APP_NAME} agent`, bot_public: false });
    await this.user
      .patch(`/oauth2/applications/${app.id}/bot`, profile)
      .catch((e) => log(`could not rename the bot for #${ch.name}: ${e.message}`));
    return { appId: app.id, botToken: app.bot.token };
  }

  private async onRenamed(g: GuildInfo, rec: AgentRecord, from: string, to: string) {
    log(`"${g.name}": #${from} was renamed to #${to}`);
    this.deliver(rec.channelId, {
      t: "event",
      content: `Your channel was renamed from #${from} to #${to}; you are now the #${to} agent.`,
      meta: { kind: "system", chat_id: rec.channelId },
    });
    await this.user
      .patch(`/oauth2/applications/${rec.appId}/bot`, { username: botUsername(to) })
      .catch((e) => log(`could not rename the bot for #${to}: ${e.message}`));
  }

  /** One tab per agent: finds existing ones, renames them, and starts missing ones. */
  private async syncTabs(g: GuildInfo, path: string) {
    const session = sessionName(g);
    const fresh = await zj.ensureSession(session, path);
    const panes = await zj.listPanes(session);
    // A new session starts with an empty shell tab; it goes once the agents' tabs exist.
    const shellTab = fresh ? panes[0]?.tabId : undefined;
    const tabsByName = new Map<string, number>();
    for (const p of panes) tabsByName.set(p.tabName, p.tabId);
    const liveTabIds = new Set(tabsByName.values());

    const agents = Object.values(this.state.agents).filter((a) => a.guildId === g.id);
    const wanted = new Set(agentChannels(g).map((c) => c.id));
    const missing: { rec: AgentRecord; ch: Channel }[] = [];
    for (const rec of agents) {
      const ch = g.channels.get(rec.channelId);
      if (!ch || !wanted.has(ch.id)) continue; // not an agent's channel (anymore)
      const known = this.tabs.get(rec.channelId);
      const tabId = known && known.session === session && liveTabIds.has(known.tabId) ? known.tabId : undefined;
      const id = tabId ?? tabsByName.get(rec.tabName ?? `#${ch.name}`);
      if (id === undefined) {
        missing.push({ rec, ch });
        continue;
      }
      // The topic's [pi] tag changed: relaunch on the other harness (or model), once idle.
      if (!sameHarness(rec, ch)) {
        if (this.isIdle(rec.channelId)) {
          log(`"${g.name}": restarting #${ch.name} on ${parseTopic(ch.topic).harness ?? "claude"}`);
          await zj.closeTab(session, id).catch(() => {});
          this.tabs.delete(rec.channelId);
          this.restartWhenIdle.delete(rec.channelId);
          this.conns.delete(rec.channelId);
          missing.push({ rec, ch });
          continue;
        }
        this.restartWhenIdle.add(rec.channelId);
      }
      this.tabs.set(rec.channelId, { session, tabId: id });
      const want = `#${ch.name}`;
      if (panes.find((p) => p.tabId === id)?.tabName !== want) await zj.renameTab(session, id, want).catch(() => {});
      if (rec.tabName !== want) {
        rec.tabName = want;
        saveState(this.state);
      }
    }
    if (!missing.length) return;

    await zj.withClient(session, async () => {
      for (const { rec, ch } of missing) {
        // Saved before launching: launch.ts reads it from the state file.
        const { harness, piModel } = parseTopic(ch.topic);
        rec.harness = harness;
        rec.piModel = piModel;
        rec.tabName = `#${ch.name}`;
        saveState(this.state);
        const tabId = await zj.newTab(session, rec.tabName, path, [
          process.execPath,
          join(ROOT, "src", "agent", "launch.ts"),
          rec.channelId,
        ]);
        this.tabs.set(rec.channelId, { session, tabId });
        log(`"${g.name}": started #${ch.name} in zellij session ${session}`);
      }
      if (shellTab !== undefined) await zj.closeTab(session, shellTab).catch(() => {});
    });
  }

  /**
   * Answers the two startup dialogs an unattended agent would hang on: the
   * development-channels warning and folder trust (the folder is the one you
   * put in #project). Only looks at agents that haven't connected.
   */
  private async watchDialogs() {
    for (const [agentId, tab] of this.tabs) {
      if (this.conns.has(agentId)) continue;
      try {
        const pane = (await zj.listPanes(tab.session)).find((p) => p.tabId === tab.tabId && p.isTerminal);
        if (!pane) continue;
        // Only the screen's last dialog counts: earlier ones may still be in view above it.
        const screen = (await zj.dumpScreen(tab.session, pane.paneId)).split("Press Enter to start").pop()!;
        if (/I am using this for local development/.test(screen)) await zj.sendKeys(tab.session, pane.paneId, "Enter");
        else if (/trust (the files in )?this folder/i.test(screen)) {
          // "No, exit" may be the one selected: move to "Yes" first.
          const yes = /❯\s*(\d\.\s*)?Yes/.test(screen);
          await zj.sendKeys(tab.session, pane.paneId, ...(yes ? ["Enter"] : ["Down"]));
        }
      } catch {
        // session may be gone or restarting; reconcile will recreate it
      }
    }
  }

  // --- Message routing -------------------------------------------------------

  private async onMessage(m: Message) {
    if (!m.author || !m.guild_id) return;
    // Only things written by someone: system notices (pins, etc.) are skipped.
    const DEFAULT = 0;
    const REPLY = 19;
    if (m.type !== undefined && m.type !== DEFAULT && m.type !== REPLY) return;
    const g = this.guilds.get(m.guild_id);
    if (!g || g.ownerId !== this.state.userId) return;
    // Our own #project notices.
    if (m.webhook_id && Object.values(this.state.projectHooks ?? {}).some((h) => h.id === m.webhook_id)) return;
    const fromUser = m.author.id === this.state.userId && !m.webhook_id;

    // @mentioned agents get the message; otherwise the channel's own agent does.
    const mentioned = (m.mentions ?? [])
      .map((u) => Object.values(this.state.agents).find((a) => a.appId === u.id))
      .filter((a): a is AgentRecord => !!a && a.guildId === m.guild_id);
    const own = this.state.agents[m.channel_id];
    const targets = (mentioned.length ? mentioned : own ? [own] : [])
      // An agent never gets its own messages.
      .filter((a) => a.appId !== m.author.id);

    for (const a of new Set(targets)) {
      const meta: Record<string, string> = {
        chat_id: m.channel_id,
        channel: g.channels.get(m.channel_id)?.name ?? m.channel_id,
        message_id: m.id,
        user: m.author.username,
        ts: m.timestamp,
      };
      if (!fromUser) meta.from_bot = "true";
      if (a.channelId !== m.channel_id) meta.mentioned_from_other_channel = "true";
      this.lastChat.set(a.channelId, m.channel_id);
      if (fromUser) {
        // A pending question takes your message as its answer (its "type something else").
        if (this.questions.answerWithText(a.channelId, m.content ?? "")) continue;
        // Writing instead of reacting answers a pending permission prompt with "no",
        // like Claude Code's "No, and tell Claude what to do differently": otherwise the
        // agent stays blocked on the prompt and the message just waits behind it.
        if (this.denyPendingApprovals(a.channelId)) meta.denied_pending_permission = "true";
      }
      const content = await this.renderIncoming(m, g, a);
      this.deliver(a.channelId, { t: "event", content, meta });
      this.typing.start(a.channelId, m.channel_id);
    }
  }

  /** The message as the agent sees it: mentions resolved, the reply quoted, attachments downloaded. */
  private async renderIncoming(m: Message, g: GuildInfo, a: AgentRecord) {
    let text = resolveMentions(m.content ?? "", m, g);
    if (m.referenced_message) {
      const r = m.referenced_message;
      text = `(replying to @${r.author?.username}: "${truncate(resolveMentions(r.content ?? "", r, g), 300)}")\n${text}`;
    }
    for (const at of m.attachments ?? []) {
      try {
        const path = await download(this.state, a, at.url, m.id, at.filename);
        text += `\n[attachment: ${at.filename} (${at.content_type ?? "file"}, ${at.size ?? "?"} bytes) saved at ${path}]`;
      } catch (e: any) {
        text += `\n[attachment: ${at.filename} ${at.url} (download failed: ${e?.message ?? e})]`;
      }
    }
    return text;
  }

  private deliver(agentId: string, msg: ToAgent) {
    const conn = this.conns.get(agentId);
    if (conn) conn.data.out.send(msg);
    else {
      const q = this.queues.get(agentId) ?? [];
      q.push(msg);
      this.queues.set(agentId, q);
    }
  }

  /** An API error ended the agent's turn: it can't say so itself, so post the reason as its bot. */
  private async onTurnFailed({ agent, error, message }: Extract<ToDaemon, { t: "turn_failed" }>) {
    this.typing.stop(agent);
    const a = this.state.agents[agent];
    if (!a) return;
    log(`${this.label(agent)}: turn failed (${error})`);
    const reason = truncate(message.trim() || error, 1500).replace(/^/gm, "> ");
    await this.bot(a).sendMessage(this.lastChat.get(agent) ?? agent, {
      content: `⚠️ **An error stopped my turn**, so I didn't finish.\n${reason}`,
    });
  }

  /** Not mid-turn and not waiting on you (permission prompt or question). */
  private isIdle(agentId: string) {
    const prompting = Object.values(this.state.approvals ?? {}).some((ap) => ap.agentId === agentId);
    return !this.typing.has(agentId) && !this.questions.has(agentId) && !prompting;
  }

  // --- Permission prompts, approved with reactions ---------------------------------

  private async onPermissionRequest(agent: AgentRecord, req: Extract<ToDaemon, { t: "permission_request" }>) {
    const preview = truncate(withoutDescription(req.input_preview).replace(/```/g, "ʼʼʼ"), 1500);
    const text = `🔐 **Permission request** · \`${req.tool_name}\`\n` + (preview ? "```\n" + preview + "\n```" : "");
    this.typing.pause(agent.channelId);
    const bot = this.bot(agent);
    const msg = await bot.sendMessage(agent.channelId, { content: text });
    (this.state.approvals ??= {})[msg.id] = { agentId: agent.channelId, requestId: req.request_id, channelId: agent.channelId };
    saveState(this.state);
    await bot.react(agent.channelId, msg.id, APPROVE_EMOJI).catch(() => {});
    await bot.react(agent.channelId, msg.id, DENY_EMOJI).catch(() => {});
  }

  /** Denies every unanswered permission prompt of an agent. Returns whether there were any. */
  private denyPendingApprovals(agentId: string): boolean {
    const pending = Object.entries(this.state.approvals ?? {}).filter(([, ap]) => ap.agentId === agentId);
    for (const [messageId, ap] of pending) {
      this.deliver(agentId, { t: "permission", request_id: ap.requestId, behavior: "deny" });
      delete this.state.approvals![messageId];
    }
    if (pending.length) saveState(this.state);
    return pending.length > 0;
  }

  private async onReaction(r: ReactionEvent) {
    if (r.user_id !== this.state.userId) return;
    if (this.questions.onReaction(r, true)) return;
    const ap = this.state.approvals?.[r.message_id];
    if (!ap) return;
    const behavior = r.emoji.name === APPROVE_EMOJI ? "allow" : r.emoji.name === DENY_EMOJI ? "deny" : undefined;
    if (!behavior) return;
    delete this.state.approvals![r.message_id];
    saveState(this.state);
    this.deliver(ap.agentId, { t: "permission", request_id: ap.requestId, behavior });
    this.typing.resume(ap.agentId);
  }

  // --- The socket agents connect to -------------------------------------------------

  private bot(a: AgentRecord) {
    let r = this.bots.get(a.channelId);
    if (!r) this.bots.set(a.channelId, (r = new Rest(this.state.apiBase, `Bot ${a.botToken}`)));
    return r;
  }

  private listen() {
    if (existsSync(SOCKET_PATH)) rmSync(SOCKET_PATH);
    Bun.listen<Conn["data"]>({
      unix: SOCKET_PATH,
      socket: {
        open: (sock) => {
          sock.data = {
            read: lineReader((msg: ToDaemon) => void this.onAgentMessage(sock as Conn, msg)),
            out: new LineWriter(sock),
          };
        },
        data: (sock, chunk) => sock.data.read(chunk),
        drain: (sock) => sock.data.out.flush(),
        close: (sock) => {
          // A question's hook went away (answered in the terminal, or the agent stopped).
          this.questions.onClose(sock as Conn);
          const id = sock.data?.agent;
          if (id && this.conns.get(id) === sock) {
            this.conns.delete(id);
            const a = this.state.agents[id];
            if (a) this.setOnline(a, false);
            log(`agent ${this.label(id)} disconnected`);
          }
        },
        error: () => {},
      },
    });
  }

  private label(agentId: string) {
    const a = this.state.agents[agentId];
    const g = a && this.guilds.get(a.guildId);
    return g ? `"${g.name}" #${g.channels.get(agentId)?.name}` : agentId;
  }

  private async onAgentMessage(sock: Conn, msg: ToDaemon) {
    const write = (m: ToAgent) => sock.data.out.send(m);
    switch (msg.t) {
      case "turn_end":
        return this.typing.stop(msg.agent);
      case "turn_failed":
        return this.onTurnFailed(msg).catch((e) => log(`could not report a failed turn: ${e?.message ?? e}`));
      case "activity":
        // Posting clears typing by itself; any other tool means the agent is still working.
        if (msg.tool !== `mcp__${MCP_SERVER_NAME}__send_message`) this.typing.activity(msg.agent);
        return;
      case "question": {
        const a = this.state.agents[msg.agent];
        if (!a || !msg.questions.length) return sock.end();
        this.typing.pause(msg.agent);
        return this.questions.ask(sock, msg.agent, msg.questions, this.bot(a), this.lastChat.get(msg.agent) ?? msg.agent).catch((e) => {
          log(`question relay failed: ${e?.message ?? e}`);
          this.questions.end(msg.agent); // the hook then falls back to the terminal dialog
        });
      }
      case "hello": {
        const a = this.state.agents[msg.agent];
        if (!a) return write({ t: "error", message: `unknown agent ${msg.agent}` });
        sock.data.agent = a.channelId;
        this.conns.get(a.channelId)?.end();
        this.conns.set(a.channelId, sock);
        const g = this.guilds.get(a.guildId);
        write({ t: "welcome", agent: a.channelId, channel: g?.channels.get(a.channelId)?.name ?? "", guild: g?.name ?? "" });
        for (const q of this.queues.get(a.channelId) ?? []) write(q);
        this.queues.delete(a.channelId);
        log(`agent ${this.label(a.channelId)} connected`);
        this.setOnline(a, true);
        return;
      }
    }
    const a = sock.data.agent ? this.state.agents[sock.data.agent] : undefined;
    if (!a) return write({ t: "error", message: "say hello first" });
    if (msg.t === "call") {
      const guild = this.guilds.get(a.guildId);
      try {
        if (!guild) throw new Error("server not available");
        const ctx = { state: this.state, guild, agent: a, bot: this.bot(a), posted: (ch: string) => this.typing.posted(a.channelId, ch) };
        write({ t: "result", id: msg.id, ok: true, text: await callTool(ctx, msg.tool, msg.args) });
      } catch (e: any) {
        write({ t: "result", id: msg.id, ok: false, error: e?.message ?? String(e) });
      }
    } else if (msg.t === "permission_request") {
      await this.onPermissionRequest(a, msg).catch((e) => log(`permission relay failed: ${e?.message ?? e}`));
    }
  }
}

/** Drops the model-written `description` field from a tool's input preview. */
function withoutDescription(preview: string) {
  try {
    const obj = JSON.parse(preview);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      delete obj.description;
      return JSON.stringify(obj, null, 1).replace(/\n\s*/g, " ");
    }
  } catch {
    // not valid JSON (e.g. elided); fall back to removing the field textually
  }
  return preview.replace(/,?\s*"description"\s*:\s*"(?:[^"\\]|\\.)*"/, "").replace(/\{\s*,/, "{");
}
