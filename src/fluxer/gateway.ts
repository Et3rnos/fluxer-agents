import { APP_NAME } from "../config";

/**
 * Fluxer Gateway client (Discord-like protocol, v=1, JSON, no compression).
 * Handles heartbeats, resume and reconnects; hands every Dispatch to `onDispatch`.
 */
export type Dispatch = { t: string; d: any };

const OP = { DISPATCH: 0, HEARTBEAT: 1, IDENTIFY: 2, RESUME: 6, RECONNECT: 7, INVALID_SESSION: 9, HELLO: 10, ACK: 11 };

// Close codes after which reconnecting cannot help.
const FATAL_CLOSES = new Set([4004, 4010, 4011, 4012]);

export class Gateway {
  private ws?: WebSocket;
  private seq: number | null = null;
  private sessionId?: string;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private acked = true;
  private stopped = false;
  private backoff = 1000;

  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly onDispatch: (ev: Dispatch) => void | Promise<void>,
    private readonly log: (msg: string) => void = console.error,
    private readonly identifyExtra: { presence?: { status: string; afk?: boolean }; ignored_events?: string[] } = {},
  ) {}

  start() {
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.heartbeatTimer);
    this.ws?.close(1000);
  }

  private connect() {
    const url = new URL(this.url);
    url.searchParams.set("v", "1");
    url.searchParams.set("encoding", "json");
    const ws = new WebSocket(url.toString());
    this.ws = ws;
    ws.onmessage = (e) => this.onMessage(JSON.parse(String(e.data)));
    ws.onclose = (e) => {
      clearInterval(this.heartbeatTimer);
      if (this.stopped || ws !== this.ws) return;
      if (FATAL_CLOSES.has(e.code)) {
        this.log(`gateway closed fatally (${e.code} ${e.reason}); not reconnecting`);
        return;
      }
      this.log(`gateway closed (${e.code} ${e.reason}); reconnecting in ${this.backoff}ms`);
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30_000);
    };
    ws.onerror = () => {}; // onclose follows
  }

  private identify() {
    this.send(OP.IDENTIFY, {
      token: this.token,
      properties: { os: "linux", browser: APP_NAME, device: APP_NAME },
      ...this.identifyExtra,
    });
  }

  private send(op: number, d: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ op, d }));
  }

  private onMessage(p: { op: number; d: any; s?: number; t?: string }) {
    switch (p.op) {
      case OP.HELLO: {
        clearInterval(this.heartbeatTimer);
        this.acked = true;
        this.heartbeatTimer = setInterval(() => {
          if (!this.acked) {
            this.log("gateway heartbeat not acknowledged; reconnecting");
            this.ws?.close(4000);
            return;
          }
          this.acked = false;
          this.send(OP.HEARTBEAT, this.seq);
        }, p.d.heartbeat_interval);
        if (this.sessionId && this.seq !== null) {
          this.send(OP.RESUME, { token: this.token, session_id: this.sessionId, seq: this.seq });
        } else {
          this.identify();
        }
        break;
      }
      case OP.ACK:
        this.acked = true;
        break;
      case OP.HEARTBEAT:
        this.send(OP.HEARTBEAT, this.seq);
        break;
      case OP.RECONNECT:
        this.ws?.close(4000);
        break;
      case OP.INVALID_SESSION:
        this.sessionId = undefined;
        this.seq = null;
        this.identify();
        break;
      case OP.DISPATCH: {
        if (typeof p.s === "number") this.seq = p.s;
        if (p.t === "READY") {
          this.sessionId = p.d.session_id;
          this.backoff = 1000;
        }
        if (p.t === "RESUMED") this.backoff = 1000;
        Promise.resolve(this.onDispatch({ t: p.t!, d: p.d })).catch((err) =>
          this.log(`error handling ${p.t}: ${err?.stack ?? err}`),
        );
        break;
      }
    }
  }
}
