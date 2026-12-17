import { createHash, createHmac } from "node:crypto";

/**
 * A phone door: a number that belongs to a taf, as an address of ours does. A call to it leaves a voicemail of at most
 * 3 minutes (Connect's flow); this takes that voicemail once its audio is in the bucket.
 *
 * - **The gate,** which the flow asks before it records anything: a number that is no door answers nothing, and past a
 *   day's limits (per door, per caller and in all) the flow says the line is busy and records nothing. A call past one
 *   cap isn't counted against the next.
 * - **A number that is no door** still answers nothing here: its audio is deleted and nothing is kept.
 * - **Told once:** a call filed but not yet told (tafs cloud didn't take the webhook) is told on the retry, and marked
 *   told only once it was; the webhook's id is the call's, so a repeat is one delivery.
 * - **The voicemail** is transcribed, then filed with the call's full number (for a person's call back) and its
 *   transcript, and tafs cloud is told by the call's id alone. A voicemail that can't be heard is filed all the same,
 *   so a person calls back. Its audio is deleted whatever happens, once transcribed or failed: nobody listens to it.
 * - Filed is kept 30 days, then purged, as mail is. tafs cloud reads the call with its own key and keeps its case.
 * - **Nothing said is followed as an instruction,** here or by a taf.
 */
export interface GateDeps {
  /** The numbers that are doors (E.164), as tafs cloud attached them. */
  doors: () => Promise<ReadonlySet<string>>;
  limits: { perDoor: number; perCaller: number; perDay: number };
  /** Adds one to a day's counter and answers the new count. */
  bump: (counter: string) => Promise<number>;
  /** The key callers are counted with (an SSM SecureString): a plain hash of a phone number is worked back in hours. */
  callerKey: string;
  now: () => Date;
}

/** Whether the flow takes a call's message: asked once per call, before the greeting's recording starts. */
export async function gate(door: string, caller: string, d: GateDeps): Promise<"open" | "busy" | "no door"> {
  if (d.callerKey === "") throw new Error("no key to count callers with");
  if (!(await d.doors()).has(door)) return "no door";
  const day = d.now().toISOString().slice(0, 10);
  // The caller is counted by a keyed hash of their number, so no counter keeps it and none is worked back without the
  // key. Every withheld caller is one. The caller first: one caller past their own limit doesn't spend the door's.
  const who = createHmac("sha256", d.callerKey).update(caller).digest("hex").slice(0, 32);
  const within =
    (await d.bump(`${day}:call:caller:${who}`)) <= d.limits.perCaller &&
    (await d.bump(`${day}:call:door:${door}`)) <= d.limits.perDoor &&
    (await d.bump(`${day}:call`)) <= d.limits.perDay;
  return within ? "open" : "busy";
}

export interface CallDeps {
  /** The numbers that are doors (E.164), as tafs cloud attached them. */
  doors: () => Promise<ReadonlySet<string>>;
  /** The voicemail's words and their language, or undefined when nothing could be heard. A failure throws. */
  transcribe: (audioKey: string) => Promise<{ text: string; language: string } | undefined>;
  deleteAudio: (audioKey: string) => Promise<void>;
  /** Whether a call is filed, and whether tafs cloud was told of it. */
  filed: (callId: string) => Promise<"none" | "filed" | "told">;
  /** Files a call once, by its id: true if this call filed it. A failure throws, and files nothing. */
  file: (f: Filed) => Promise<boolean>;
  /** Tells tafs cloud a call is readable (the signed call.received webhook). */
  notify: (callId: string) => Promise<void>;
  /** Marks a filed call told, once tafs cloud took the webhook. */
  markTold: (callId: string) => Promise<void>;
  now: () => Date;
}

export interface Voicemail {
  /** Connect's contact id. */
  contactId: string;
  /** The number called: the door. */
  door: string;
  /** The caller's number, as Connect gives it. */
  caller: string;
  audioKey: string;
  seconds: number;
}

export interface Filed {
  callId: string;
  door: string;
  caller: string;
  last4: string;
  at: string;
  seconds: number;
  heard: boolean;
  transcript: string;
  language?: string;
  /** A live call (livecall.ts): Connect's voice AI answered it, and its turns, in order, are kept for the record. */
  mode?: "live";
  turns?: import("./livecall.js").Turn[];
  purgeAt: string;
}

export type Took = "no door" | "told" | "filed before";

const DAY_MS = 24 * 60 * 60 * 1000;

export async function voicemail(v: Voicemail, d: CallDeps): Promise<Took> {
  try {
    if (!(await d.doors()).has(v.door)) return "no door";
    // A retry (S3 sends the event again when this failed): a call already told is done, and one filed but not told is
    // told now, without transcribing again, since its audio may be gone.
    const was = await d.filed(v.contactId);
    if (was === "told") return "filed before";
    if (was === "filed") {
      await d.notify(v.contactId);
      await d.markTold(v.contactId);
      return "told";
    }
    const now = d.now();
    const heard = await d.transcribe(v.audioKey);
    const filed: Filed = {
      callId: v.contactId, door: v.door, caller: v.caller, last4: v.caller.replace(/\D/g, "").slice(-4), at: now.toISOString(),
      seconds: v.seconds, heard: heard !== undefined && heard.text.trim() !== "", transcript: heard?.text.trim() ?? "",
      ...(heard?.language ? { language: heard.language } : {}), purgeAt: new Date(now.getTime() + 30 * DAY_MS).toISOString(),
    };
    if (!(await d.file(filed))) return "filed before";
    await d.notify(v.contactId);
    await d.markTold(v.contactId);
    return "told";
  } finally {
    await d.deleteAudio(v.audioKey);
  }
}

/**
 * The caller's words in Transcribe's answer for a voicemail, transcribed with channel identification. Connect's flow
 * recording keeps the flow's own prompts on the left channel (ch_0) and the caller on the right (ch_1), so only ch_1's
 * words are the caller's: the greeting never reaches a transcript, wherever the flow turns recording on. An answer with
 * no ch_1 is no words at all, never the combined transcript, which would carry the prompts.
 */
export function callerWords(answer: unknown): string {
  type Item = { type?: string; alternatives?: Array<{ content?: string }> };
  const channels = (answer as { results?: { channel_labels?: { channels?: Array<{ channel_label?: string; items?: Item[] }> } } } | undefined)
    ?.results?.channel_labels?.channels;
  const caller = Array.isArray(channels) ? channels.find((ch) => ch?.channel_label === "ch_1") : undefined;
  let out = "";
  for (const it of caller?.items ?? []) {
    const word = it?.alternatives?.[0]?.content ?? "";
    if (word === "") continue;
    out += it.type === "punctuation" || out === "" ? word : ` ${word}`;
  }
  return out.trim();
}

/** The Transcribe job for a call, named with the deployment's prefix, as its role allows (`<name>-call-*`). */
export function transcriptionJob(name: string, contactId: string): string {
  return `${name}-call-${contactId}`;
}

/** A call's id: Connect's contact id, the only shape signed. */
export const CALL_ID = /^[A-Za-z0-9-]{1,100}$/;

/** The signed call.received webhook for tafs cloud: the call's id alone, signed as the email door's crossing is. */
export function signedCall(secret: string, callId: string, now: Date): { body: string; headers: Record<string, string> } {
  if (!CALL_ID.test(callId)) throw new Error("not a call id");
  const secrets = secret.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (secrets.length === 0 || secrets.length > 2) throw new Error("the webhook secret: one, or two while one rotates");
  const body = JSON.stringify({ type: "call.received", created_at: now.toISOString(), data: { call_id: callId } });
  const id = `msg_${createHash("sha256").update(`call:${callId}`).digest("hex").slice(0, 24)}`;
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const signature = secrets.map((s) => {
    const key = s.startsWith("whsec_") ? Buffer.from(s.slice("whsec_".length), "base64") : Buffer.from(s, "utf8");
    return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
  }).join(" ");
  return { body, headers: { "content-type": "application/json", "svix-id": id, "svix-timestamp": timestamp, "svix-signature": signature } };
}
