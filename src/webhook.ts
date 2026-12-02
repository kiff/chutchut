import type { Pairing } from "./door.js";
import { idShape, isMessageId } from "./ids.js";
import { route, type Auth, type Route } from "./ses.js";
import { checkSns, type SnsCheck } from "./sns.js";

/**
 * chutchut's webhook: one POST from SNS, checked, routed and filed. Nothing in a message is read here beyond SES's
 * verdicts and its From: a message's body and attachments are read later, and only once GuardDuty has tagged it
 * NO_THREATS_FOUND (`pending_scan` until then).
 *
 * - A message that doesn't check is refused (403) and nothing is filed.
 * - SNS's subscription is confirmed only for chutchut's own topic, at an SNS host in the topic's region.
 * - A message is filed once, by one conditional write keyed by its id: SNS's retry of a message already filed is told
 *   so, and a write that failed leaves nothing behind, so the retry files it. Nothing is claimed before it's filed.
 * - **Holds, not drops:** past a cap, mail is filed and held, never lost. A knock past its caps is kept for the day's
 *   digest, not shown on its own.
 * - Everything filed here is kept 30 days, then purged (`purgeAt`): a knock, refused or held mail, and mail still
 *   waiting for its scan. No sender's address is kept for good. A knock is never sent to the AI unless the owner hands
 *   it to an agent. (Mail a paired sender sent, once scanned clean, is kept as the owner's mail by the reader.)
 */
/**
 * A day's caps. The mail cap counts per address of ours and, as a backstop, for the whole account, so writing to
 * a1@ … a1000@ of a domain we receive for gets no fresh room. The knock caps count across every address of ours.
 */
export interface Limits {
  /** Messages a day for each address of ours, before the rest are held. */
  inboundPerDay: number;
  /** Messages a day for the whole account, all addresses together, before the rest are held. */
  accountPerDay: number;
  /** Knocks shown a day for one sender, across our addresses; the rest go to the digest. */
  knocksPerSender: number;
  /** Knocks shown a day for one sender domain, across our addresses; the rest go to the digest. */
  knocksPerDomain: number;
  /** Knocks shown a day in all; the rest go to the digest. */
  knocksPerDay: number;
  /** Notices sent a day in all (send.ts): tafs's own mail to one address, never a reply, every account's together. */
  noticesPerDay: number;
  /** Notices sent a day to any one address: an owner's copies, or support's reports. */
  noticesPerRecipient: number;
  /** A door's own sends a day from any one entry of ours (send.ts, outbound; a domain entry as one). */
  outboundPerDay: number;
  /** A door's own sends a day in all, every account's together. */
  outboundAllPerDay: number;
  /** A door's own sends a day to any one address. */
  outboundPerRecipient: number;
}

export type Filed = {
  messageId: string;
  objectKey: string;
  at: string;
  /** When it's deleted: 30 days after it was filed. */
  purgeAt: string;
  from?: string;
  /** SES's sender checks, for a sender proven here only (see `Auth`). */
  auth?: Auth;
  /** The address of ours SES delivered it to (its receipt's recipient): what tafs's door is chosen by. */
  recipient?: string;
  /** Its own Message-ID: what a reply's In-Reply-To is checked against. */
  rfcId?: string;
} & (
  | { state: "pending_scan" } // paired: read once GuardDuty says NO_THREATS_FOUND
  | { state: "knock"; shown: boolean }
  | { state: "held"; why: string }
  | { state: "refused"; why: string }
);

/** Where filed mail and the day's counts live. A real store is its own change; tests use memory. */
export interface Store {
  /** Whether a message id is filed already: a read, so a retry of a filed message counts against no cap. */
  filed(messageId: string): Promise<boolean>;
  /** Adds one to a day's counter and answers the new count. */
  bump(counter: string): Promise<number>;
  /** Files an item only if its message id isn't filed yet (one conditional write): true if this call filed it. A
   *  failure throws, and files nothing. */
  file(item: Filed): Promise<boolean>;
}

export interface Webhook {
  sns: SnsCheck;
  /**
   * The addresses and domains SES receives for, as configured (CHUTCHUT_RECIPIENTS). A message's per-address cap
   * counts against the entry it matched (the domain, for a catch-all), so a1@ … a1000@ share one count.
   */
  entries?: string[];
  bucket: string;
  paired: () => Promise<Pairing>;
  limits: Limits;
  store: Store;
  /** Confirms SNS's subscription by fetching its SubscribeURL. Only ever called with a URL `subscribeURL` accepts. */
  confirm: (url: string) => Promise<void>;
}

export type Answer = { status: 200 | 400 | 403; said: string };

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whether SNS's confirmation link may be fetched: HTTPS, SNS's host in the topic's region, confirming that topic. */
export function subscribeURL(url: string, topicArn: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const region = topicArn.split(":")[3];
  return (
    u.protocol === "https:" && u.port === "" && u.username === "" && u.password === "" &&
    region !== undefined && u.hostname === `sns.${region}.amazonaws.com` && u.pathname === "/" &&
    u.searchParams.get("Action") === "ConfirmSubscription" && u.searchParams.get("TopicArn") === topicArn &&
    (u.searchParams.get("Token") ?? "") !== ""
  );
}

export async function webhook(body: string, w: Webhook): Promise<Answer> {
  const checked = await checkSns(body, w.sns);
  if (!checked.ok) return { status: 403, said: checked.why };
  const m = checked.message;
  if (m.Type === "SubscriptionConfirmation") {
    if (typeof m.SubscribeURL !== "string" || !subscribeURL(m.SubscribeURL, w.sns.topicArn)) {
      return { status: 403, said: "a confirmation link from elsewhere" };
    }
    await w.confirm(m.SubscribeURL);
    return { status: 200, said: "subscribed" };
  }
  if (m.Type === "UnsubscribeConfirmation") return { status: 200, said: "noted" };
  const r = route(m.Message, await w.paired(), w.bucket);
  if (r === undefined) return { status: 400, said: "not a received message for this bucket" };
  // Not a message (SES's own setup object): never filed, so nothing reads or tells it. A 200, so SNS doesn't resend it.
  if (!isMessageId(r.messageId)) {
    console.warn(`webhook: not filed, a received object whose name isn't a message id; ${idShape(r.messageId)}`);
    return { status: 200, said: "not a message" };
  }
  if (await w.store.filed(r.messageId)) return { status: 200, said: "filed before" };
  const now = w.sns.now();
  const at = now.toISOString();
  const day = at.slice(0, 10);
  const base = { messageId: r.messageId, objectKey: r.objectKey, at, purgeAt: new Date(now.getTime() + 30 * DAY_MS).toISOString() };
  // A failure here throws: the webhook answers 500, SNS sends it again, and nothing was filed in between.
  const first = await w.store.file(await place(r, base, day, w));
  return { status: 200, said: first ? "filed" : "filed before" };
}

/** The configured entry a recipient matched: the address itself if it's listed, else its domain if that is. */
export function entry(recipient: string, entries: string[] | undefined): string {
  const r = recipient.toLowerCase();
  const listed = (entries ?? []).map((e) => e.trim().toLowerCase());
  if (listed.includes(r)) return r;
  const domain = r.split("@")[1];
  if (domain !== undefined) {
    // The most specific listed domain the address is in (sub.example.test before example.test).
    const match = listed.filter((e) => !e.includes("@") && (domain === e || domain.endsWith(`.${e}`))).sort((a, b) => b.length - a.length)[0];
    if (match !== undefined) return match;
  }
  return r;
}

async function place(r: Route, base: { messageId: string; objectKey: string; at: string; purgeAt: string }, day: string, w: Webhook): Promise<Filed> {
  if (r.to === "refused") return { ...base, state: "refused", why: r.why };
  if (r.to === "held") return { ...base, state: "held", why: r.why };
  const sent = "from" in r ? r.from : undefined;
  const proven = "auth" in r && r.auth !== null ? { auth: r.auth } : {};
  const thread = { recipient: r.recipient, ...("rfcId" in r && r.rfcId !== undefined ? { rfcId: r.rfcId } : {}) };
  const from = { ...(sent === undefined ? {} : { from: sent }), ...proven, ...thread };
  // Both are counted for each message, so neither can be got round by spreading mail over the other.
  const byAddress = await w.store.bump(`${day}:${entry(r.recipient, w.entries)}:in`);
  const byAccount = await w.store.bump(`${day}:in`);
  if (byAddress > w.limits.inboundPerDay || byAccount > w.limits.accountPerDay) {
    return { ...base, ...from, state: "held", why: "over the day's mail" };
  }
  if (r.to === "paired") return { ...base, ...from, state: "pending_scan" };
  // A knock: shown only while it's within its sender's, its domain's and the day's caps. A knock past one cap isn't
  // counted against the next, so one noisy sender can't push other strangers' knocks into the digest.
  // Counted case-insensitively, so Spam@ and spam@ are one sender.
  const sender = sent?.toLowerCase() ?? "(no sender)";
  const domain = sender.split("@")[1] ?? "(no sender)";
  const shown =
    (await w.store.bump(`${day}:knock:sender:${sender}`)) <= w.limits.knocksPerSender &&
    (await w.store.bump(`${day}:knock:domain:${domain}`)) <= w.limits.knocksPerDomain &&
    (await w.store.bump(`${day}:knock`)) <= w.limits.knocksPerDay;
  return { ...base, ...from, state: "knock", shown };
}
