import type { CallDeps, Filed, Took } from "./call.js";

/**
 * A phone door's live call (live.ts): Connect's voice AI answered it inside the door's words, and the call is filed as a
 * voicemail is, by Connect's contact id, so tafs cloud reads it with the same key and the taf files it as a chat.
 *
 * - **Its words** come from the Lex V2 bot's conversation logs, text only, one CloudWatch event per turn: the caller's
 *   words (`inputTranscript`) and what the bot said (`messages`). A turn is the call's when its Lex session is the
 *   contact (`sessionId`) or the flow put the contact's id in its session attributes (`contact_id`): which one the
 *   flow uses is read on its first test call, and either is the same call.
 * - **The transcript is the caller's words alone,** as a voicemail's is, so nothing the bot said reads as the caller's.
 *   What the bot said is kept apart, in order, as `turns`, for the record: never followed as an instruction, here or by
 *   a taf.
 * - A call whose log has no turn yet (the log lags the hang-up) throws, so it's tried again; past its tries the call is
 *   filed unheard, so a person still calls back.
 */
export interface Turn {
  who: "caller" | "assistant";
  text: string;
}

export interface LiveCall {
  contactId: string;
  door: string;
  caller: string;
  seconds: number;
}

/** A CloudWatch log event, as FilterLogEvents gives it. */
export interface LogEvent {
  timestamp?: number;
  message?: string;
}

const MAX_TURNS = 200;
const MAX_TEXT = 2000;
const said = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT) : "");

/** The call's turns from its Lex log events, oldest first; events that aren't this call's, or aren't JSON, are skipped. */
export function liveTurns(events: readonly LogEvent[], contactId: string): Turn[] {
  const turns: Turn[] = [];
  const sorted = [...events].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
  for (const e of sorted) {
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(e.message ?? "");
    } catch {
      continue;
    }
    if (typeof rec !== "object" || rec === null) continue;
    const attrs = ((rec.sessionState as { sessionAttributes?: Record<string, unknown> } | undefined)?.sessionAttributes) ?? {};
    if (rec.sessionId !== contactId && attrs.contact_id !== contactId) continue;
    const heard = said(rec.inputTranscript);
    if (heard !== "") turns.push({ who: "caller", text: heard });
    for (const m of Array.isArray(rec.messages) ? rec.messages : []) {
      const text = said((m as { content?: unknown })?.content);
      if (text !== "") turns.push({ who: "assistant", text });
    }
  }
  return turns.slice(0, MAX_TURNS);
}

export interface LiveDeps extends Omit<CallDeps, "transcribe" | "deleteAudio"> {
  /** The call's Lex log events. A failure throws. */
  logs: (contactId: string) => Promise<LogEvent[]>;
  /** Whether this is the last try: a call still without turns is then filed unheard. */
  lastTry: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export async function liveCall(l: LiveCall, d: LiveDeps): Promise<Took> {
  if (!(await d.doors()).has(l.door)) return "no door";
  const was = await d.filed(l.contactId);
  if (was === "told") return "filed before";
  if (was === "filed") {
    await d.notify(l.contactId);
    await d.markTold(l.contactId);
    return "told";
  }
  const turns = liveTurns(await d.logs(l.contactId), l.contactId);
  if (turns.length === 0 && !d.lastTry) throw new Error("the call's log has no turn yet");
  const words = turns.filter((t) => t.who === "caller").map((t) => t.text).join(" ");
  const now = d.now();
  const filed: Filed = {
    callId: l.contactId, door: l.door, caller: l.caller, last4: l.caller.replace(/\D/g, "").slice(-4), at: now.toISOString(),
    seconds: l.seconds, heard: words !== "", transcript: words, mode: "live", turns,
    purgeAt: new Date(now.getTime() + 30 * DAY_MS).toISOString(),
  };
  if (!(await d.file(filed))) return "filed before";
  await d.notify(l.contactId);
  await d.markTold(l.contactId);
  return "told";
}
