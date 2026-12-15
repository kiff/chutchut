import { ConnectClient } from "@aws-sdk/client-connect";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { gate } from "../call.js";
import { callConfig } from "../config.js";
import { dynamoStore } from "../dynamo.js";
import { callerOf } from "../recording.js";
import { claimed } from "./doors.js";
import { secret } from "./secrets.js";

// The gate Connect's flow invokes before it records anything: `gate` open takes the caller's message, anything else has the
// flow say the line is busy and hang up. Connect gives a flow's function a few seconds, so this does nothing else.
const c = callConfig(process.env);
const connect = new ConnectClient({ region: c.region });
const store = dynamoStore(new DynamoDBClient({ region: c.home }), c.table, () => new Date());
// Which numbers are doors, kept a minute: the flow gives the gate a few seconds, and a claim or a release is rare.
let known: { doors: ReadonlySet<string>; until: number } | undefined;
async function doors(): Promise<ReadonlySet<string>> {
  if (known === undefined || Date.now() >= known.until) known = { doors: await claimed(connect, c.instance), until: Date.now() + 60_000 };
  return known.doors;
}

export async function handler(event: unknown): Promise<{ gate: "open" | "busy" | "no door" }> {
  const call = callerOf(event);
  if (call === undefined) return { gate: "no door" };
  const took = await gate(call.door, call.caller, {
    doors, limits: c.limits, bump: (k) => store.bump(k), callerKey: await secret(c.home, c.callerKeyParam), now: () => new Date(),
  });
  return { gate: took };
}
