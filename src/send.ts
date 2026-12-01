import { pngLogo } from "./mime.js";
import { mailboxes } from "./from.js";
import { readable } from "./provider.js";
import { entry } from "./webhook.js";

/**
 * A reply tafs cloud asks chutchut to send (its `send()`: `POST /emails`), checked before anything goes out:
 *
 * - **only a reply:** it names the message it answers (In-Reply-To), and that message reached us, was cleared by its
 *   malware scan, and is still within its 30 days;
 * - **only to whoever wrote it:** one recipient, the address that message came from, and nobody else;
 * - **only from the address of ours it was written to;**
 * - **once per idempotency key:** a key already sent is answered as sent, never sent twice; a key whose send failed may
 *   be tried again;
 * - **under the per-address cap:** at most so many replies a day from each address of ours (held, never sent past it).
 *
 * The words are tafs's; this checks only who it goes to, from where, and how often.
 *
 * **A notice** (`notice: true`) is tafs's own mail that answers no message: the copy of a door's answer to the account's
 * owner, an answer report to support. tafs asks for it by name, with its read key, and chooses the recipient. It goes to
 * one address, from one of the addresses we receive for, never threaded, once per idempotency key, and under its own day's
 * caps, apart from replies: one in all (`noticesPerDay`, every account's together, since one chutchut serves tafs for every
 * account) and one for each recipient (`noticesPerRecipient`), so a busy day elsewhere never takes an owner's copy, and a
 * leaked key reaches no one address more than that.
 *
 * **An outbound mail** (`outbound: true`) is a door's own send: a taf's mail from its door to an address its owner's Card
 * allows, which KIFF checked before tafs asked. tafs asks for it by name, with its read key. It goes to one bare,
 * lowercase address, exactly as sent (never a name or another case, so the address KIFF matched is the one written to),
 * from one of the addresses we receive for, threaded only under one Message-ID it names, once per idempotency key, and
 * under its own day's caps, apart from replies and notices: one for each entry of ours it's sent from (a domain entry as
 * one, so a new local part gives no fresh room: `outboundPerDay`), one for all of them together (`outboundAllPerDay`),
 * and one for each recipient (`outboundPerRecipient`), so a taf that went wrong reaches no one more than that.
 */
export interface Reply {
  from: string;
  to: string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string;
  idempotencyKey?: string;
  /** tafs's own mail to one address, answering no message: see above. */
  notice?: boolean;
  /** A door's own send: see below. */
  outbound?: boolean;
  /** The same words as HTML (tafs's brand kit layout), sent after the text as an alternative (mime.ts). */
  html?: string;
  /** The HTML's logo, a PNG in base64, sent as a part of the mail named `logo`. */
  logo?: string;
}

/** What a send may carry besides its text: an HTML alternative and its logo. */
export interface Rich { html?: string; logo?: string }

export interface Thread { messageId: string; from: string; recipient: string }

export interface Sending {
  /** The message a Message-ID names, as it was filed. */
  thread(rfcId: string): Promise<Thread | undefined>;
  item(messageId: string): Promise<{ state: string; shown?: boolean; clean?: boolean; purgeAt?: string } | undefined>;
  /** Claims an idempotency key: "new" (or "retry" after a failed send) to send now, "sent" if it went, "busy" if a send is under way. */
  claim(key: string): Promise<"new" | "retry" | "sent" | "busy">;
  done(key: string, ok: boolean): Promise<void>;
  bump(counter: string): Promise<number>;
  transport(reply: { from: string; to: string; subject: string; text: string; inReplyTo: string; references: string } & Rich): Promise<void>;
  /** Replies a day from each configured entry of ours (a catch-all domain as one). */
  perDay: number;
  /** Replies a day for the whole account, all addresses together. */
  accountPerDay: number;
  /** Notices a day in all, every account's together. */
  noticesPerDay: number;
  /** Notices a day to any one address. */
  noticesPerRecipient: number;
  /** Outbound mails a day from any one entry of ours (a domain entry as one). */
  outboundPerDay: number;
  /** Outbound mails a day in all, every account's together. */
  outboundAllPerDay: number;
  /** Outbound mails a day to any one address. */
  outboundPerRecipient: number;
  /** The addresses and domains we receive for: the send cap counts by the entry an address matches. */
  entries: string[];
  now: () => Date;
}

export type Sent = { status: 200; said: "sent" | "sent before" } | { status: 400 | 403 | 409 | 429; said: string };

const ONE = (header: string): string | undefined => {
  const all = mailboxes(header);
  return all?.length === 1 ? all[0]!.toLowerCase() : undefined;
};

export async function sendReply(r: Reply, s: Sending): Promise<Sent> {
  if (typeof r.idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{8,200}$/.test(r.idempotencyKey)) return { status: 400, said: "an idempotency key is needed" };
  if (!Array.isArray(r.to) || r.to.length !== 1) return { status: 400, said: "one recipient only" };
  const to = ONE(r.to[0] ?? "");
  const from = ONE(r.from ?? "");
  if (to === undefined || from === undefined) return { status: 400, said: "not an address" };
  if (typeof r.subject !== "string" || typeof r.text !== "string" || r.text.length > 100_000 || /[\r\n]/.test(r.subject)) return { status: 400, said: "not a reply" };
  if (r.notice === true && r.outbound === true) return { status: 400, said: "a notice or an outbound mail, not both" };
  // An HTML alternative is the same words drawn by tafs; its logo a PNG, and only beside HTML.
  if (r.html !== undefined && (typeof r.html !== "string" || r.html.length > 300_000)) return { status: 400, said: "not a reply" };
  if (r.logo !== undefined && (r.html === undefined || typeof r.logo !== "string" || !pngLogo(r.logo))) return { status: 400, said: "a logo is a PNG beside HTML" };
  const rich: Rich = { ...(r.html !== undefined ? { html: r.html } : {}), ...(r.logo !== undefined ? { logo: r.logo } : {}) };
  if (r.notice === true) return sendNotice(r.idempotencyKey, from, to, r.subject, r.text, s, rich);
  if (r.outbound === true) return sendOutbound(r, from, to, s, rich);
  const inReplyTo = (r.inReplyTo ?? "").trim();
  // Each References token a Message-ID, nothing else: no header text can ride along in it.
  const refs = (r.references ?? "").trim().split(/\s+/).filter((x) => x !== "");
  if (refs.length > 100 || refs.some((x) => !/^<[^<>\s]{1,250}>$/.test(x))) return { status: 400, said: "not a reply" };
  if (!/^<[^<>\s]{1,250}>$/.test(inReplyTo)) return { status: 403, said: "only a reply to a message that came here" };
  const thread = await s.thread(inReplyTo);
  const item = thread && (await s.item(thread.messageId));
  if (thread === undefined || item === undefined || !readable(item) || !(Date.parse(item.purgeAt ?? "") > s.now().getTime())) {
    return { status: 403, said: "only a reply to a message that came here" };
  }
  if (thread.from.toLowerCase() !== to) return { status: 403, said: "only to whoever wrote it" };
  if (thread.recipient.toLowerCase() !== from) return { status: 403, said: "only from the address it was written to" };
  const claimed = await s.claim(r.idempotencyKey);
  if (claimed === "sent") return { status: 200, said: "sent before" };
  if (claimed === "busy") return { status: 409, said: "being sent" };
  const day = s.now().toISOString().slice(0, 10);
  // Both are counted for each reply, as the inbound caps are, so spreading replies over addresses gives no fresh room.
  const byEntry = await s.bump(`${day}:${entry(from, s.entries)}:sent`);
  const byAccount = await s.bump(`${day}:sent`);
  if (byEntry > s.perDay || byAccount > s.accountPerDay) {
    await s.done(r.idempotencyKey, false);
    return { status: 429, said: "over the day's replies from this address" };
  }
  // Threaded as the message it answers: its references, then its own id.
  const references = [...refs, inReplyTo].filter((x, i, all) => all.indexOf(x) === i).join(" ");
  try {
    await s.transport({ from, to, subject: r.subject, text: r.text, inReplyTo, references, ...rich });
  } catch (e) {
    await s.done(r.idempotencyKey, false);
    throw e;
  }
  await s.done(r.idempotencyKey, true);
  return { status: 200, said: "sent" };
}

/**
 * An outbound mail (see above): to one bare lowercase address as given, from one of ours, threaded only under one
 * Message-ID it names, under its two day's caps.
 */
async function sendOutbound(r: Reply, from: string, to: string, s: Sending, rich: Rich = {}): Promise<Sent> {
  if (r.to[0] !== to || !/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9.-]+$/.test(to)) return { status: 400, said: "one bare lowercase address, as given" };
  const ours = s.entries.map((e) => e.trim().toLowerCase());
  if (!ours.includes(entry(from, ours))) return { status: 403, said: "only from an address of ours" };
  const inReplyTo = (r.inReplyTo ?? "").trim();
  if (inReplyTo !== "" && !/^<[^<>\s]{1,250}>$/.test(inReplyTo)) return { status: 400, said: "in reply to one Message-ID, or none" };
  const key = r.idempotencyKey!;
  const claimed = await s.claim(key);
  if (claimed === "sent") return { status: 200, said: "sent before" };
  if (claimed === "busy") return { status: 409, said: "being sent" };
  const day = s.now().toISOString().slice(0, 10);
  // All three are counted for each mail, as replies' and notices' caps are. From counts by the entry the address
  // matches, so changing the local part of an address on a domain entry gives no fresh room.
  const byEntry = await s.bump(`${day}:outbound:from:${entry(from, ours)}`);
  const all = await s.bump(`${day}:outbound`);
  const toOne = await s.bump(`${day}:outbound:to:${to}`);
  if (byEntry > s.outboundPerDay || all > s.outboundAllPerDay || toOne > s.outboundPerRecipient) {
    await s.done(key, false);
    const said = toOne > s.outboundPerRecipient ? "over the day's outbound mails to this address"
      : all > s.outboundAllPerDay ? "over the day's outbound mails" : "over the day's outbound mails from this address";
    return { status: 429, said };
  }
  try {
    await s.transport({ from, to, subject: r.subject, text: r.text, inReplyTo, references: inReplyTo, ...rich });
  } catch (e) {
    await s.done(key, false);
    throw e;
  }
  await s.done(key, true);
  return { status: 200, said: "sent" };
}

/** A notice (see above): from one of our addresses, to one, never threaded, under its two day's caps. */
async function sendNotice(key: string, from: string, to: string, subject: string, text: string, s: Sending, rich: Rich = {}): Promise<Sent> {
  const ours = s.entries.map((e) => e.trim().toLowerCase());
  if (!ours.includes(entry(from, ours))) return { status: 403, said: "only from an address of ours" };
  const claimed = await s.claim(key);
  if (claimed === "sent") return { status: 200, said: "sent before" };
  if (claimed === "busy") return { status: 409, said: "being sent" };
  const day = s.now().toISOString().slice(0, 10);
  // Both are counted for each notice, as replies' caps are.
  const toOne = await s.bump(`${day}:notices:${to}`);
  const all = await s.bump(`${day}:notices`);
  if (toOne > s.noticesPerRecipient || all > s.noticesPerDay) {
    await s.done(key, false);
    return { status: 429, said: toOne > s.noticesPerRecipient ? "over the day's notices to this address" : "over the day's notices" };
  }
  try {
    await s.transport({ from, to, subject, text, inReplyTo: "", references: "", ...rich });
  } catch (e) {
    await s.done(key, false);
    throw e;
  }
  await s.done(key, true);
  return { status: 200, said: "sent" };
}

/**
 * The headers every mail sent here carries (RFC 3834): a reply is threaded under the message it answers and says it was
 * sent automatically (`Auto-Submitted: auto-replied`); a notice, or an outbound mail that answers nothing, says it was
 * generated automatically (`auto-generated`). So another mailer's autoresponder, and the doors themselves (their reader
 * knocks on any Auto-Submitted other than "no"), never answer one, and two machines never write to each other.
 */
export function sentHeaders(r: { inReplyTo: string; references: string }): Array<{ Name: string; Value: string }> {
  return [
    ...(r.inReplyTo !== "" ? [{ Name: "In-Reply-To", Value: r.inReplyTo }, { Name: "References", Value: r.references }] : []),
    { Name: "Auto-Submitted", Value: r.inReplyTo !== "" ? "auto-replied" : "auto-generated" },
  ];
}
