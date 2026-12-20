// The chat tools agents call (see channel/tools.ts), run here with the agent's bot.
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, sep } from "node:path";
import { MAX_ATTACHMENT_BYTES, agentTmpDir, parseTopic } from "../config";
import type { Rest } from "../fluxer/rest";
import { type Channel, ChannelType, type Message } from "../fluxer/types";
import type { AgentRecord, State } from "../state";
import { type GuildInfo, projectPath, splitMessage } from "./util";

export interface ToolContext {
  state: State;
  guild: GuildInfo;
  agent: AgentRecord;
  bot: Rest;
  /** The agent posted in a channel (for the typing indicator). */
  posted(channelId: string): void;
}

export async function callTool(ctx: ToolContext, tool: string, args: Record<string, any>): Promise<string> {
  const { guild: g, agent: a, bot } = ctx;
  switch (tool) {
    case "send_message": {
      const ch = resolveChannel(ctx, args.channel);
      const files = [];
      const project = projectPath(g);
      const tmp = agentTmpDir(a.channelId);
      // Only files inside the project folder or the agent's own temp folder, symlinks resolved.
      const roots = [project, tmp].filter((r): r is string => !!r && existsSync(r)).map((r) => realpathSync(r));
      for (const p of (args.files ?? []) as string[]) {
        if (!isAbsolute(p) || !existsSync(p)) throw new Error(`file not found: ${p}`);
        const real = realpathSync(p);
        if (!roots.some((root) => real === root || real.startsWith(root + sep)))
          throw new Error(`can only attach files inside the project folder (${project}) or your temp folder (${tmp}); copy it there first`);
        files.push({ name: basename(p), data: Bun.file(real) });
      }
      const chunks = splitMessage(String(args.text ?? ""));
      let last: Message | undefined;
      for (let i = 0; i < chunks.length; i++) {
        last = await bot.sendMessage(ch.id, {
          content: chunks[i],
          reply_to: i === 0 ? args.reply_to : undefined,
          files: i === chunks.length - 1 ? files : undefined,
        });
        ctx.posted(ch.id);
      }
      return `sent to #${ch.name} (message id ${last?.id})`;
    }
    case "read_messages": {
      const ch = resolveChannel(ctx, args.channel);
      const limit = Math.min(100, Math.max(1, Number(args.limit ?? 30)));
      const msgs = await bot.messages(ch.id, { limit, before: args.before, after: args.after });
      msgs.sort((x, y) => (BigInt(x.id) < BigInt(y.id) ? -1 : 1));
      if (!msgs.length) return `#${ch.name}: no messages`;
      return `#${ch.name} (oldest first):\n` + msgs.map((m) => formatMessage(ctx, m)).join("\n");
    }
    case "search_messages": {
      const q: Record<string, unknown> = {
        context_guild_id: g.id,
        content: String(args.query),
        hits_per_page: Math.min(25, Math.max(1, Number(args.limit ?? 15))),
      };
      if (args.channel) q.channel_ids = [resolveChannel(ctx, args.channel).id];
      const res = await bot.search(q);
      const flat = ((res.messages ?? []) as any[]).map((m) => (Array.isArray(m) ? m[0] : m)) as Message[];
      if (!flat.length) return "no results";
      return (
        `${res.total_results ?? flat.length} result(s):\n` +
        flat.map((m) => `#${g.channels.get(m.channel_id)?.name ?? m.channel_id} ${formatMessage(ctx, m)}`).join("\n")
      );
    }
    case "fetch_attachment": {
      const url = String(args.url ?? "");
      const m = /\/attachments\/(\d+)\/(\d+)\/([^/?#]+)/.exec(new URL(url).pathname);
      if (!m) throw new Error("not a Fluxer attachment URL");
      return `saved at ${await download(ctx.state, a, url, m[2]!, decodeURIComponent(m[3]!))}`;
    }
    case "list_channels": {
      return [...g.channels.values()]
        .filter((c) => c.type === ChannelType.GUILD_TEXT)
        .sort((x, y) => (x.position ?? 0) - (y.position ?? 0))
        .map((c) => {
          const who = c.id === a.channelId ? " (you)" : ctx.state.agents[c.id] ? " (agent)" : "";
          const { topic } = parseTopic(c.topic);
          return `#${c.name}${who} id=${c.id}${topic ? ` — ${topic}` : ""}`;
        })
        .join("\n");
    }
    case "add_reaction": {
      const ch = resolveChannel(ctx, args.channel);
      await bot.react(ch.id, String(args.message_id), String(args.emoji));
      return "reacted";
    }
    default:
      throw new Error(`unknown tool ${tool}`);
  }
}

/** A channel id, name, "#name" or <#id>; the agent's own channel when empty. */
function resolveChannel({ guild: g, agent: a }: ToolContext, ref: unknown): Channel {
  if (ref === undefined || ref === null || ref === "") return g.channels.get(a.channelId)!;
  const s = String(ref).trim().replace(/^#/, "").replace(/^<#(\d+)>$/, "$1");
  const ch = g.channels.get(s) ?? [...g.channels.values()].find((c) => c.name === s);
  if (!ch) throw new Error(`no channel "${ref}" in this server`);
  return ch;
}

function formatMessage({ state, guild }: ToolContext, m: Message) {
  const who = m.author?.id === state.userId ? `${m.author.username} (user)` : m.author?.username;
  let line = `[${m.id}] ${m.timestamp?.slice(0, 16).replace("T", " ")} @${who}: ${resolveMentions(m.content ?? "", m, guild)}`;
  for (const at of m.attachments ?? []) line += ` [attachment: ${at.filename} ${at.url}]`;
  return line;
}

/** Writes user and channel mentions as @name and #name. */
export function resolveMentions(text: string, m: Message, g: GuildInfo) {
  const users = new Map((m.mentions ?? []).map((u) => [u.id, u.username]));
  return text
    .replace(/<@!?(\d+)>/g, (s, id) => (users.has(id) ? `@${users.get(id)}` : s))
    .replace(/<#(\d+)>/g, (s, id) => (g.channels.get(id) ? `#${g.channels.get(id)!.name}` : s));
}

/** Downloads an attachment from this instance into the agent's temp folder and returns its local path. */
export async function download(state: State, a: AgentRecord, url: string, messageId: string, filename: string) {
  const u = new URL(url);
  if (u.origin !== new URL(state.fluxerUrl).origin) throw new Error("not an attachment of this Fluxer instance");
  const name = basename(filename).replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "file";
  const dir = join(agentTmpDir(a.channelId), "attachments", messageId);
  const path = join(dir, name);
  if (existsSync(path)) return path;
  const res = await fetch(u);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const size = Number(res.headers.get("content-length") ?? 0);
  if (size > MAX_ATTACHMENT_BYTES) throw new Error(`too large (${size} bytes)`);
  const data = await res.arrayBuffer();
  if (data.byteLength > MAX_ATTACHMENT_BYTES) throw new Error(`too large (${data.byteLength} bytes)`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await Bun.write(path, data);
  return path;
}
