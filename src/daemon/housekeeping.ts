/**
 * Server setup that isn't about agents themselves: #project's status notices, the
 * member-list roles, join messages, and removing the voice channel new servers come with.
 */
import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { APP_NAME, PROJECT_CHANNEL } from "../config";
import { FluxerError, Rest } from "../fluxer/rest";
import { type Channel, ChannelType, snowflakeTime } from "../fluxer/types";
import { type State, saveState } from "../state";
import { agentChannels, type GuildInfo, log, projectChannel } from "./util";

export class Housekeeping {
  /** Servers already handled this run, per task. */
  private tidied = new Set<string>();
  private quieted = new Set<string>();
  /** Role assignments already made this run (guild:member:role). */
  private rolesGiven = new Set<string>();

  constructor(
    private readonly user: Rest,
    private readonly state: State,
  ) {}

  /** Posts the project's status in #project when it changes (bad path, or now in use). */
  async noticeProjectStatus(g: GuildInfo, path: string | undefined) {
    const ch = projectChannel(g);
    const topic = ch?.topic?.trim();
    if (!ch || !topic) return;
    let key: string;
    let text: string;
    if (path) {
      key = `ok:${path}`;
      const agents = agentChannels(g).map((c) => `#${c.name}`);
      text = `✅ Project folder: \`${path}\`. ${agents.length ? `Agents: ${agents.join(", ")}.` : "Add a text channel to start an agent."}`;
    } else if (!isAbsolute(topic)) {
      key = `relative:${topic}`;
      text = `⚠️ This channel's topic must be the project's **absolute** folder path, such as \`/home/you/code/app\`. Got \`${topic}\`.`;
    } else if (!existsSync(topic)) {
      key = `missing:${topic}`;
      text = `⚠️ \`${topic}\` doesn't exist. Create the folder, or fix the path in this channel's topic, and the agents will start.`;
    } else if (!statSync(topic).isDirectory()) {
      key = `notdir:${topic}`;
      text = `⚠️ \`${topic}\` is a file, not a folder. Point this channel's topic at the project folder.`;
    } else return;
    this.state.projectNotices ??= {};
    if (this.state.projectNotices[g.id] === key) return;
    try {
      await this.postToProject(g, ch.id, text);
      this.state.projectNotices[g.id] = key;
      saveState(this.state);
    } catch (e: any) {
      log(`"${g.name}": could not post in #${PROJECT_CHANNEL}: ${e?.message ?? e}`);
    }
  }

  /** Whether #project's folder was missing at the last notice. */
  waitingForFolder(g: GuildInfo) {
    return !!this.state.projectNotices?.[g.id]?.startsWith("missing:");
  }

  /** #project notices are posted by a webhook, so they need no bot. */
  private async postToProject(g: GuildInfo, channelId: string, content: string) {
    this.state.projectHooks ??= {};
    let hook = this.state.projectHooks[g.id];
    if (!hook || hook.channelId !== channelId) {
      const w = await this.user.post(`/channels/${channelId}/webhooks`, { name: APP_NAME });
      hook = { channelId, id: w.id, token: w.token };
      this.state.projectHooks[g.id] = hook;
      saveState(this.state);
    }
    try {
      await new Rest(this.state.apiBase).post(`/webhooks/${hook.id}/${hook.token}`, { content });
    } catch (e) {
      if (e instanceof FluxerError && e.status === 404) delete this.state.projectHooks[g.id]; // deleted: recreate next time
      throw e;
    }
  }

  /**
   * Fluxer gives every new server a "Voice channels" category with a voice channel,
   * which a project doesn't need. Remove voice channels and any category left empty
   * (the text category keeps its channels), but only on servers created in the last
   * few minutes that have no agents yet, so nothing set up by hand is touched.
   */
  async tidyNewServer(g: GuildInfo) {
    if (this.tidied.has(g.id)) return;
    this.tidied.add(g.id);
    const fresh = Date.now() - snowflakeTime(g.id) < 10 * 60_000;
    const hasAgents = Object.values(this.state.agents).some((a) => a.guildId === g.id);
    if (!fresh || hasAgents) return;
    const isVoice = (c: Channel) => c.type === ChannelType.GUILD_VOICE || c.type === ChannelType.GUILD_STAGE_VOICE;
    const voice = [...g.channels.values()].filter(isVoice);
    const emptyCategories = [...g.channels.values()].filter(
      (cat) =>
        cat.type === ChannelType.GUILD_CATEGORY &&
        ![...g.channels.values()].some((c) => c.parent_id === cat.id && !isVoice(c)),
    );
    for (const c of [...voice, ...emptyCategories]) {
      await this.user.delete(`/channels/${c.id}`).catch((e) => log(`could not delete ${c.name}: ${e.message}`));
      g.channels.delete(c.id);
    }
    if (voice.length) log(`"${g.name}": removed the default voice channel`);
  }

  /** Agent bots joining would post "X joined" system messages: turn those off for the server. */
  async quietJoins(g: GuildInfo) {
    if (this.quieted.has(g.id)) return;
    this.quieted.add(g.id);
    const SUPPRESS_JOIN_NOTIFICATIONS = 1;
    const guild = await this.user.guild(g.id);
    const flags = (guild as any).system_channel_flags ?? 0;
    if (!(flags & SUPPRESS_JOIN_NOTIFICATIONS)) {
      await this.user.patch(`/guilds/${g.id}`, { system_channel_flags: flags | SUPPRESS_JOIN_NOTIFICATIONS });
      log(`"${g.name}": turned off join messages`);
    }
  }

  /**
   * A "User" role for you and an "Agents" role for the agent bots, each shown as its
   * own group in the member list (User first). They grant no permissions.
   */
  async ensureRoles(g: GuildInfo) {
    const roles = await this.user.get<{ id: string }[]>(`/guilds/${g.id}/roles`);
    const exists = new Set(roles.map((r) => r.id));
    const saved = this.state.guildRoles?.[g.id];
    const ensure = async (key: "user" | "agents", name: string) => {
      const id = saved?.[key];
      if (id && exists.has(id)) return id;
      log(`"${g.name}": creating the ${name} role`);
      return (await this.user.post(`/guilds/${g.id}/roles`, { name, permissions: "0" })).id as string;
    };
    const user = await ensure("user", "User");
    const agents = await ensure("agents", "Agents");
    if (saved?.user !== user || saved?.agents !== agents) {
      (this.state.guildRoles ??= {})[g.id] = { user, agents };
      saveState(this.state);
      for (const id of [user, agents]) await this.user.patch(`/guilds/${g.id}/roles/${id}`, { hoist: true });
      // Higher position = listed first: User above Agents.
      await this.user.patch(`/guilds/${g.id}/roles`, [
        { id: user, position: 2 },
        { id: agents, position: 1 },
      ]);
    }

    const give = async (memberId: string, roleId: string) => {
      const key = `${g.id}:${memberId}:${roleId}`;
      if (this.rolesGiven.has(key)) return;
      await this.user.put(`/guilds/${g.id}/members/${memberId}/roles/${roleId}`);
      this.rolesGiven.add(key);
    };
    await give(this.state.userId, user);
    for (const a of Object.values(this.state.agents))
      if (a.guildId === g.id) await give(a.appId, agents).catch((e) => log(`role for bot ${a.appId}: ${e.message}`));
  }

  /** A bot left a server: if it comes back, it needs its role again. */
  forgetRoles(guildId: string, memberId: string) {
    for (const key of this.rolesGiven) if (key.startsWith(`${guildId}:${memberId}:`)) this.rolesGiven.delete(key);
  }
}
