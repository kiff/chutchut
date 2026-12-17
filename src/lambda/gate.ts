import { ConnectClient } from "@aws-sdk/client-connect";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { gate } from "../call.js";
import { callConfig } from "../config.js";
import { dynamoStore, greetings, lives } from "../dynamo.js";
import type { Live } from "../live.js";
import { gateAnswer, type Greeting } from "../greeting.js";
import { callerOf } from "../recording.js";
import { claimed } from "./doors.js";
import { secret } from "./secrets.js";

// The gate Connect's flow invokes before it records anything: `gate` open takes the caller's message, anything else has the
// flow say the line is busy and hang up. With an open line it hands the flow the door's own greeting (greeting.ts), and
// with a busy one the door's own busy line, if tafs cloud set them; the flow says the instance's own otherwise. Connect gives a flow's function a few seconds, so this
// does nothing else.
const c = callConfig(process.env);
const connect = new ConnectClient({ region: c.region });
const db = new DynamoDBClient({ region: c.home });
const store = dynamoStore(db, c.table, () => new Date());
const greeting = greetings(db, c.table);
const live = lives(db, c.table);
// Which numbers are doors, kept a minute: the flow gives the gate a few seconds, and a claim or a release is rare.
let known: { doors: ReadonlySet<string>; until: number } | undefined;
async function doors(): Promise<ReadonlySet<string>> {
  if (known === undefined || Date.now() >= known.until) known = { doors: await claimed(connect, c.instance), until: Date.now() + 60_000 };
  return known.doors;
}

export async function handler(event: unknown): Promise<Record<string, string>> {
  const call = callerOf(event);
  if (call === undefined) return { gate: "no door" };
  const took = await gate(call.door, call.caller, {
    doors, limits: c.limits, bump: (k) => store.bump(k), callerKey: await secret(c.home, c.callerKeyParam), now: () => new Date(),
  });
  if (took === "no door") return gateAnswer(took, undefined);
  const [g, l] = await Promise.all([doorGreeting(call.door), took === "open" ? doorLive(call.door) : Promise.resolve(undefined)]);
  return gateAnswer(took, g, l);
}

// Live words that can't be read within a second are left out: the door takes voicemail, never a lost call.
async function doorLive(door: string): Promise<Live | undefined> {
  const late = new Promise<undefined>((r) => setTimeout(() => r(undefined), 1000).unref());
  return Promise.race([live.get(door).catch(() => undefined), late]);
}

// A greeting that can't be read within a second is left out: the caller hears the instance's own, never a lost call.
async function doorGreeting(door: string): Promise<Greeting | undefined> {
  const late = new Promise<undefined>((r) => setTimeout(() => r(undefined), 1000).unref());
  return Promise.race([greeting.get(door).catch(() => undefined), late]);
}
