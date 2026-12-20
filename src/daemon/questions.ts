/**
 * Claude Code's multiple-choice questions (AskUserQuestion), relayed to the chat. The
 * agent's hook connects, the questions are posted with number reactions, and the answers
 * go back on that connection. A message from you answers the first open question.
 */
import { APPROVE_EMOJI } from "../config";
import type { ReactionEvent } from "../fluxer/types";
import type { Rest } from "../fluxer/rest";
import type { AskQuestion } from "../protocol";
import type { Conn } from "./util";

const NUMBER_EMOJIS = ["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣", "9️⃣"];
const bareEmoji = (e: string) => e.replace(/\uFE0F/g, "");

interface Session {
  agentId: string;
  conn: Conn;
  questions: AskQuestion[];
  answers: Record<string, string>;
  /** Posted message id -> question index. */
  messages: Map<string, number>;
  /** Picks so far for multi-select questions, by question index. */
  picks: Map<number, Set<string>>;
}

export class Questions {
  private sessions = new Map<string, Session>();

  /** Called when an agent's questions are answered or abandoned. */
  constructor(private readonly onEnd: (agentId: string) => void) {}

  has(agentId: string) {
    return this.sessions.has(agentId);
  }

  /** Posts an agent's questions in a channel, as its bot. */
  async ask(conn: Conn, agentId: string, questions: AskQuestion[], bot: Rest, channelId: string) {
    this.sessions.get(agentId)?.conn.end(); // a newer question replaces an older one
    const session: Session = { agentId, conn, questions, answers: {}, messages: new Map(), picks: new Map() };
    this.sessions.set(agentId, session);
    conn.data.question = agentId;
    for (const [i, q] of questions.entries()) {
      const options = q.options.slice(0, NUMBER_EMOJIS.length);
      const text =
        `${q.header ? `**${q.header}** · ` : ""}${q.question}\n` +
        options.map((o, j) => `${j + 1}. ${o.label}${o.description ? `: ${o.description}` : ""}`).join("\n");
      const msg = await bot.sendMessage(channelId, { content: text });
      session.messages.set(msg.id, i);
      for (const j of options.keys()) await bot.react(channelId, msg.id, NUMBER_EMOJIS[j]!).catch(() => {});
      if (q.multiSelect) await bot.react(channelId, msg.id, APPROVE_EMOJI).catch(() => {});
    }
  }

  /** Handles your reaction on a question message; returns whether it was one. */
  onReaction(r: ReactionEvent, added: boolean): boolean {
    for (const session of this.sessions.values()) {
      const i = session.messages.get(r.message_id);
      if (i === undefined) continue;
      const q = session.questions[i]!;
      if (q.question in session.answers) return true;
      const emoji = bareEmoji(r.emoji.name);
      const j = NUMBER_EMOJIS.findIndex((e) => bareEmoji(e) === emoji);
      if (!q.multiSelect) {
        if (added && j >= 0 && j < q.options.length) this.answer(session, i, q.options[j]!.label);
        return true;
      }
      const picks = session.picks.get(i) ?? new Set<string>();
      session.picks.set(i, picks);
      if (j >= 0 && j < q.options.length) {
        if (added) picks.add(q.options[j]!.label);
        else picks.delete(q.options[j]!.label);
      } else if (added && emoji === bareEmoji(APPROVE_EMOJI) && picks.size) {
        this.answer(session, i, q.options.filter((o) => picks.has(o.label)).map((o) => o.label).join(", "));
      }
      return true;
    }
    return false;
  }

  /** Your message to an agent with open questions answers the first one. Returns whether it did. */
  answerWithText(agentId: string, text: string): boolean {
    const session = this.sessions.get(agentId);
    if (!session || !text.trim()) return false;
    const i = session.questions.findIndex((q) => !(q.question in session.answers));
    if (i < 0) return false;
    this.answer(session, i, text.trim());
    return true;
  }

  /** The questions were answered (here or in the terminal) or abandoned. */
  end(agentId: string) {
    const session = this.sessions.get(agentId);
    if (!session) return;
    this.sessions.delete(agentId);
    session.conn.end();
    this.onEnd(agentId);
  }

  /** A hook's connection closed: if it was waiting for answers, they're no longer needed. */
  onClose(conn: Conn) {
    const agentId = conn.data?.question;
    if (agentId && this.sessions.get(agentId)?.conn === conn) this.end(agentId);
  }

  private answer(session: Session, i: number, value: string) {
    session.answers[session.questions[i]!.question] = value;
    if (session.questions.every((q) => q.question in session.answers)) {
      session.conn.data.out.send({ t: "answers", answers: session.answers });
      this.end(session.agentId);
    }
  }
}
