// Small shared pieces of the daemon: the guild model, its project folder, and text helpers.
import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Socket } from "bun";
import { PROJECT_CHANNEL, ZELLIJ_PREFIX, parseTopic } from "../config";
import { type Channel, ChannelType } from "../fluxer/types";
import type { LineWriter } from "../protocol";
import type { AgentRecord } from "../state";
import { slug } from "../zellij";

export const log = (msg: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${msg}`);

/** A server the daemon knows about, with its channels. */
export interface GuildInfo {
  id: string;
  name: string;
  ownerId: string;
  channels: Map<string, Channel>;
}

/** A connection on the daemon's socket: an agent's channel server, or one of its hooks. */
export type Conn = Socket<{ agent?: string; question?: string; read: (c: Uint8Array) => void; out: LineWriter }>;

export const projectChannel = (g: GuildInfo) =>
  [...g.channels.values()].find((c) => c.type === ChannelType.GUILD_TEXT && c.name === PROJECT_CHANNEL);

/** The project folder from #project's topic, if it's an existing absolute folder. */
export function projectPath(g: GuildInfo): string | undefined {
  const path = projectChannel(g)?.topic?.trim();
  if (!path || !isAbsolute(path) || !existsSync(path) || !statSync(path).isDirectory()) return undefined;
  return path;
}

/** Every text channel but #project: one agent each. */
export const agentChannels = (g: GuildInfo) =>
  [...g.channels.values()].filter((c) => c.type === ChannelType.GUILD_TEXT && c.name !== PROJECT_CHANNEL);

/** The zellij session a server's agents run in. */
export const sessionName = (g: GuildInfo) => ZELLIJ_PREFIX + slug(g.name);

/** Whether an agent was launched with the harness and model its channel's topic asks for. */
export function sameHarness(rec: AgentRecord, ch: Channel) {
  const want = parseTopic(ch.topic);
  return rec.harness === want.harness && rec.piModel === want.piModel;
}

export function truncate(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

export function botUsername(channelName: string) {
  return channelName.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32) || "agent";
}

const MAX_MESSAGE = 3900;

/** Splits text into chat-sized chunks, preferring line boundaries. */
export function splitMessage(text: string): string[] {
  if (!text.trim()) return ["(empty)"];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > MAX_MESSAGE) {
    let cut = rest.lastIndexOf("\n", MAX_MESSAGE);
    if (cut < MAX_MESSAGE / 2) cut = MAX_MESSAGE;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  chunks.push(rest);
  return chunks;
}
