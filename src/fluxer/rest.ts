import { APP_NAME } from "../config";
import { solveAltcha } from "./captcha";
import type { Channel, Guild, Message, User } from "./types";

export class FluxerError extends Error {
  constructor(
    readonly status: number,
    readonly body: any,
  ) {
    super(`Fluxer API ${status}: ${body?.code ?? ""} ${body?.message ?? JSON.stringify(body)}`.trim());
  }
  get code(): string | undefined {
    return this.body?.code;
  }
}

export interface Discovery {
  endpoints: { api: string; gateway: string; webapp: string; media: string };
  captcha?: { provider: string };
}

export async function discover(baseUrl: string): Promise<Discovery> {
  const res = await fetch(new URL("/.well-known/fluxer", baseUrl));
  if (!res.ok) throw new Error(`Could not reach Fluxer at ${baseUrl} (${res.status})`);
  return (await res.json()) as Discovery;
}

type Body = { json?: unknown; form?: FormData; query?: Record<string, string | number | undefined> };

/**
 * Minimal Fluxer REST client. `auth` is the full Authorization header value:
 * `Bot <token>` for bots, or the raw `flx_...` session token for a user.
 * Handles 429 rate limits and ALTCHA captchas transparently.
 */
export class Rest {
  constructor(
    readonly apiBase: string,
    private readonly auth?: string,
  ) {}

  async request<T = any>(method: string, path: string, body: Body = {}): Promise<T> {
    const url = new URL(this.apiBase.replace(/\/$/, "") + "/v1" + path);
    for (const [k, v] of Object.entries(body.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));

    let captchaToken: string | undefined;
    for (let attempt = 0; attempt < 6; attempt++) {
      const headers: Record<string, string> = { "User-Agent": `${APP_NAME} (bridge)` };
      if (this.auth) headers.Authorization = this.auth;
      if (captchaToken) headers["X-Captcha-Token"] = captchaToken;
      let payload: BodyInit | undefined;
      if (body.form) payload = body.form;
      else if (body.json !== undefined) {
        headers["Content-Type"] = "application/json";
        payload = JSON.stringify(body.json);
      }

      const res = await fetch(url, { method, headers, body: payload });
      if (res.status === 204) return undefined as T;
      const text = await res.text();
      let data: any;
      try {
        data = text ? JSON.parse(text) : undefined;
      } catch {
        data = text;
      }

      if (res.status === 429) {
        await Bun.sleep(Math.max(0.05, Number(data?.retry_after ?? 1)) * 1000);
        continue;
      }
      if (res.status === 400 && data?.altcha_challenge && /CAPTCHA/.test(data?.code ?? "")) {
        captchaToken = await solveAltcha(data.altcha_challenge);
        continue;
      }
      if (!res.ok) throw new FluxerError(res.status, data);
      return data as T;
    }
    throw new Error(`Gave up on ${method} ${path} after repeated rate limits / captchas`);
  }

  get = <T = any>(path: string, query?: Body["query"]) => this.request<T>("GET", path, { query });
  post = <T = any>(path: string, json?: unknown) => this.request<T>("POST", path, { json });
  patch = <T = any>(path: string, json?: unknown) => this.request<T>("PATCH", path, { json });
  put = <T = any>(path: string, json?: unknown) => this.request<T>("PUT", path, { json });
  delete = <T = any>(path: string) => this.request<T>("DELETE", path);

  // --- Typed helpers -------------------------------------------------------

  me = () => this.get<User>("/users/@me");
  guild = (id: string) => this.get<Guild>(`/guilds/${id}`);
  guildChannels = (guildId: string) => this.get<Channel[]>(`/guilds/${guildId}/channels`);
  channel = (id: string) => this.get<Channel>(`/channels/${id}`);
  messages = (channelId: string, q: { limit?: number; before?: string; after?: string; around?: string }) =>
    this.get<Message[]>(`/channels/${channelId}/messages`, q);
  message = (channelId: string, messageId: string) => this.get<Message>(`/channels/${channelId}/messages/${messageId}`);

  sendMessage(channelId: string, msg: { content?: string; reply_to?: string; files?: { name: string; data: Blob }[] }) {
    const json: Record<string, unknown> = {
      content: msg.content,
      allowed_mentions: { parse: ["users"], replied_user: false },
    };
    if (msg.reply_to) json.message_reference = { message_id: msg.reply_to, fail_if_not_exists: false };
    if (!msg.files?.length) return this.request<Message>("POST", `/channels/${channelId}/messages`, { json });

    const form = new FormData();
    json.attachments = msg.files.map((f, i) => ({ id: i, filename: f.name }));
    form.set("payload_json", JSON.stringify(json));
    msg.files.forEach((f, i) => form.set(`files[${i}]`, f.data, f.name));
    return this.request<Message>("POST", `/channels/${channelId}/messages`, { form });
  }

  editMessage = (channelId: string, messageId: string, content: string) =>
    this.patch<Message>(`/channels/${channelId}/messages/${messageId}`, { content });

  react = (channelId: string, messageId: string, emoji: string) =>
    this.put(`/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`);

  typing = (channelId: string) => this.post(`/channels/${channelId}/typing`);

  search = (q: Record<string, unknown>) =>
    this.post<{ messages: Message[][] | Message[]; total_results: number }>("/search/messages", q);
}
