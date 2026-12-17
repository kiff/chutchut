import { DynamoDBClient, GetItemCommand } from "@aws-sdk/client-dynamodb";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { dynamoSending, dynamoStore, greetings, lives } from "../dynamo.js";
import { liveOf } from "../live.js";
import { greetingOf } from "../greeting.js";
import { mimeOf } from "../mime.js";
import { sendReply, sentHeaders, type Reply } from "../send.js";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { config } from "../config.js";
import { CALL_ID } from "../call.js";
import { authorized, callJson, MESSAGE_ID, readable, receivedJson } from "../provider.js";
import type { Auth } from "../ses.js";
import { secret } from "./secrets.js";

// tafs cloud's read of one message (GET /emails/receiving/{id}), of one call (GET /calls/{id}), its replies
// (POST /emails), and a phone door's own greeting (PUT and DELETE /phone/greetings/{number}), behind a function URL and
// the read key.
const c = config(process.env);
const db = new DynamoDBClient({ region: c.region });
const s3 = new S3Client({ region: c.region });
const ses = new SESv2Client({ region: c.region });
const sending = { ...dynamoSending(db, c.table, () => new Date()), bump: dynamoStore(db, c.table, () => new Date()).bump };

interface UrlEvent {
  rawPath?: string; body?: string; isBase64Encoded?: boolean;
  headers?: Record<string, string | undefined>; requestContext?: { http?: { method?: string } };
}

const answer = (statusCode: number, body: unknown) => ({ statusCode, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export async function handler(event: UrlEvent) {
  if (c.mode !== "tafs" || c.readKeyParam === undefined) return answer(404, { error: "not found" });
  if (!authorized(event.headers?.authorization, await secret(c.region, c.readKeyParam))) return answer(401, { error: "unauthorized" });
  if (event.rawPath === "/emails" && event.requestContext?.http?.method === "POST") return send(event);
  const greet = /^\/phone\/greetings\/([^/]+)$/.exec(event.rawPath ?? "");
  if (greet !== null) return setGreeting(greet[1]!.replace(/^%2B/i, "+"), event);
  const live = /^\/phone\/live\/([^/]+)$/.exec(event.rawPath ?? "");
  if (live !== null) return setLive(live[1]!.replace(/^%2B/i, "+"), event);
  const call = /^\/calls\/([^/]+)$/.exec(event.rawPath ?? "");
  if (call !== null && event.requestContext?.http?.method === "GET") return readCall(call[1]!);
  const m = /^\/emails\/receiving\/([^/]+)$/.exec(event.rawPath ?? "");
  if (event.requestContext?.http?.method !== "GET" || m === null) return answer(404, { error: "not found" });
  const id = m[1]!;
  if (!MESSAGE_ID.test(id)) return answer(400, { error: "not an email id" });
  const got = await db.send(new GetItemCommand({
    TableName: c.table, Key: { pk: { S: `msg#${id}` } }, ConsistentRead: true,
    // `auth` is one of DynamoDB's reserved words, as `state`, `at` and `from` are: each is named through a #name.
    ProjectionExpression: "#s, #at, shown, clean, #auth, objectKey, purgeAt, #from, recipient",
    ExpressionAttributeNames: { "#s": "state", "#at": "at", "#from": "from", "#auth": "auth" },
  }));
  const i = got.Item;
  const item = i && { state: i.state?.S ?? "", shown: i.shown?.S === "yes", clean: i.clean?.S === "yes" };
  // Never one the scan didn't clear, or one past its 30 days: the same answer as one that isn't there.
  if (!item || !readable(item) || !(Date.parse(i.purgeAt?.S ?? "") > Date.now())) return answer(404, { error: "not found" });
  const obj = await s3.send(new GetObjectCommand({ Bucket: c.bucket, Key: i.objectKey?.S ?? `in/${id}` }));
  const raw = Buffer.from(await obj.Body!.transformToByteArray());
  const auth = i.auth?.S !== undefined ? (JSON.parse(i.auth.S) as Auth) : undefined;
  const filed = {
    at: i.at?.S ?? "", ...(auth ? { auth } : {}),
    ...(i.from?.S !== undefined ? { from: i.from.S } : {}), ...(i.recipient?.S !== undefined ? { recipient: i.recipient.S } : {}),
  };
  return answer(200, await receivedJson(id, raw, filed));
}

async function readCall(id: string) {
  if (!CALL_ID.test(id)) return answer(400, { error: "not a call id" });
  // The caller's full number isn't read: only what tafs cloud is given. Every name goes through a #name, since several
  // (`at`, `language`) are DynamoDB reserved words.
  const fields = ["pk", "callId", "door", "last4", "at", "seconds", "heard", "transcript", "language", "mode", "turns", "purgeAt"];
  const got = await db.send(new GetItemCommand({
    TableName: c.table, Key: { pk: { S: `call#${id}` } }, ConsistentRead: true,
    ProjectionExpression: fields.map((f) => `#${f}`).join(", "), ExpressionAttributeNames: Object.fromEntries(fields.map((f) => [`#${f}`, f])),
  }));
  const out = callJson(got.Item as Record<string, { S?: string; N?: string; BOOL?: boolean }> | undefined, new Date());
  return out === undefined ? answer(404, { error: "not found" }) : answer(200, out);
}

// tafs's send(): its body as it posts it, the idempotency key in its header.
async function send(event: UrlEvent) {
  const text = event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf8") : (event.body ?? "");
  // The text, an HTML alternative and its logo (base64).
  if (text.length > 900_000) return answer(413, { error: "too large" });
  let b: { from?: unknown; to?: unknown; subject?: unknown; text?: unknown; html?: unknown; logo?: unknown; headers?: Record<string, unknown>; notice?: unknown; outbound?: unknown };
  try {
    b = JSON.parse(text);
  } catch {
    return answer(400, { error: "not JSON" });
  }
  const h = b.headers ?? {};
  const reply: Reply = {
    from: typeof b.from === "string" ? b.from : "", to: Array.isArray(b.to) ? b.to.filter((x): x is string => typeof x === "string") : [],
    subject: typeof b.subject === "string" ? b.subject : "", text: typeof b.text === "string" ? b.text : "",
    ...(typeof h["In-Reply-To"] === "string" ? { inReplyTo: h["In-Reply-To"] } : {}),
    ...(typeof h.References === "string" ? { references: h.References } : {}),
    ...(event.headers?.["idempotency-key"] !== undefined ? { idempotencyKey: event.headers["idempotency-key"] } : {}),
    ...(b.notice === true ? { notice: true } : {}),
    ...(b.outbound === true ? { outbound: true } : {}),
    ...(typeof b.html === "string" ? { html: b.html } : {}),
    ...(typeof b.logo === "string" ? { logo: b.logo } : {}),
  };
  const out = await sendReply(reply, {
    ...sending, perDay: c.limits.inboundPerDay, accountPerDay: c.limits.accountPerDay, noticesPerDay: c.limits.noticesPerDay, noticesPerRecipient: c.limits.noticesPerRecipient,
    outboundPerDay: c.limits.outboundPerDay, outboundAllPerDay: c.limits.outboundAllPerDay, outboundPerRecipient: c.limits.outboundPerRecipient,
    entries: c.entries, now: () => new Date(),
    transport: async (r) => {
      // tafs's branded mail: the text first, then the HTML and its logo, as raw MIME with the same headers (mime.ts).
      if (r.html !== undefined) {
        const raw = mimeOf({ from: r.from, to: r.to, subject: r.subject, text: r.text, html: r.html, ...(r.logo ? { logo: r.logo } : {}), headers: sentHeaders(r) });
        await ses.send(new SendEmailCommand({ FromEmailAddress: r.from, Destination: { ToAddresses: [r.to] }, Content: { Raw: { Data: raw } } }));
        return;
      }
      await ses.send(new SendEmailCommand({
        FromEmailAddress: r.from, Destination: { ToAddresses: [r.to] },
        Content: { Simple: {
          Subject: { Data: r.subject, Charset: "UTF-8" }, Body: { Text: { Data: r.text, Charset: "UTF-8" } },
          // A reply is threaded under the message it answers; a notice answers none; an outbound mail only one it names.
          // Each says a machine sent it (sentHeaders).
          Headers: sentHeaders(r),
        } },
      }));
    },
  });
  return answer(out.status, out.status === 200 ? { id: reply.idempotencyKey } : { error: out.said });
}

// A phone door's live words, set or cleared by tafs cloud for the door's taf (live.ts). Set takes them whole, as the gate
// hands them to the flow; cleared, the door takes voicemail.
async function setLive(number: string, event: UrlEvent) {
  const method = event.requestContext?.http?.method;
  const kept = lives(db, c.table);
  if (method === "DELETE") {
    if (!/^\+[1-9][0-9]{6,14}$/.test(number)) return answer(400, { error: "not a phone number" });
    await kept.clear(number);
    return answer(200, { number, live: null });
  }
  if (method !== "PUT") return answer(404, { error: "not found" });
  let body: unknown;
  try {
    body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf8") : event.body ?? "");
  } catch {
    return answer(400, { error: "not JSON" });
  }
  const l = liveOf(number, body);
  if (typeof l === "string") return answer(400, { error: l });
  await kept.set(number, l);
  return answer(200, { number, live: l });
}

// A phone door's own greeting, set or cleared by tafs cloud for the door's taf. Set takes the whole greeting, as the
// gate hands it to the flow; cleared, the flow says the instance's own.
async function setGreeting(number: string, event: UrlEvent) {
  const method = event.requestContext?.http?.method;
  const kept = greetings(db, c.table);
  if (method === "DELETE") {
    if (!/^\+[1-9][0-9]{6,14}$/.test(number)) return answer(400, { error: "not a phone number" });
    await kept.clear(number);
    return answer(200, { number, greeting: null });
  }
  if (method !== "PUT") return answer(404, { error: "not found" });
  let body: unknown;
  try {
    body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf8") : event.body ?? "");
  } catch {
    return answer(400, { error: "not JSON" });
  }
  const g = greetingOf(number, body);
  if (typeof g === "string") return answer(400, { error: g });
  await kept.set(number, g);
  return answer(200, { number, greeting: g });
}
