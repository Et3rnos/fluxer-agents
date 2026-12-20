// The subset of Fluxer's object shapes this bridge uses. Fluxer's objects are
// close to Discord's; see https://docs.fluxer.com/http-api/.

export interface User {
  id: string;
  username: string;
  discriminator?: string;
  global_name?: string | null;
  bot?: boolean;
}

export interface Channel {
  id: string;
  type: number;
  guild_id?: string;
  name?: string;
  topic?: string | null;
  parent_id?: string | null;
  position?: number;
}

export const ChannelType = {
  GUILD_TEXT: 0,
  GUILD_VOICE: 2,
  GUILD_CATEGORY: 4,
  GUILD_ANNOUNCEMENT: 5,
  GUILD_STAGE_VOICE: 13,
} as const;

/** Creation time (Unix ms) of a Fluxer snowflake. Fluxer's epoch is 2015-01-01. */
export function snowflakeTime(id: string): number {
  return Number(BigInt(id) >> 22n) + Date.UTC(2015, 0, 1);
}

export interface Guild {
  id: string;
  name: string;
  owner_id: string;
  channels?: Channel[];
  unavailable?: boolean;
}

export interface Attachment {
  id: string;
  filename: string;
  url: string;
  size?: number;
  content_type?: string;
}

export interface Message {
  id: string;
  channel_id: string;
  guild_id?: string;
  author: User;
  content: string;
  timestamp: string;
  mentions?: User[];
  attachments?: Attachment[];
  message_reference?: { message_id?: string; channel_id?: string } | null;
  referenced_message?: Message | null;
  webhook_id?: string;
  type?: number;
}

export interface ReactionEvent {
  user_id: string;
  channel_id: string;
  message_id: string;
  guild_id?: string;
  emoji: { name: string; id?: string };
}
