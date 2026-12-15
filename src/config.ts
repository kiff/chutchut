import { anyone, pairing, type Pairing } from "./door.js";
import type { Limits } from "./webhook.js";

/**
 * What a deployed function reads from its environment (`deploy/aws.sh` sets it). Each value is checked at start, so a
 * function with a missing or malformed setting fails before it touches any mail.
 */
export interface Config {
  region: string;
  bucket: string;
  table: string;
  topicArn: string;
  /** The topic the daily stale alert publishes to. */
  alertsArn: string;
  /** "inbox": chutchut's own; "tafs": tafs cloud's mail provider, where tafs keeps the pairing. */
  mode: "inbox" | "tafs";
  /** Inbox mode: the paired senders. tafs mode: every proven sender (tafs decides key or knock). */
  paired: Pairing;
  /** The addresses and domains SES receives for (CHUTCHUT_RECIPIENTS): the per-address cap counts by them. */
  entries: string[];
  /** tafs mode: tafs cloud's email webhook, and the SSM parameters holding the webhook's secret and the read key's hash. */
  tafsWebhook?: string;
  webhookSecretParam?: string;
  readKeyParam?: string;
  limits: Limits;
}

function need(env: Record<string, string | undefined>, name: string): string {
  const v = env[name];
  if (v === undefined || v.trim() === "") throw new Error(`${name} isn't set`);
  return v.trim();
}

function count(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const v = env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${name} isn't a whole number`);
  return n;
}

export function config(env: Record<string, string | undefined>): Config {
  const topicArn = need(env, "CHUTCHUT_TOPIC_ARN");
  if (!/^arn:aws:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]+$/.test(topicArn)) throw new Error("CHUTCHUT_TOPIC_ARN isn't a topic");
  const alertsArn = need(env, "CHUTCHUT_ALERTS_ARN");
  if (!/^arn:aws:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]+$/.test(alertsArn)) throw new Error("CHUTCHUT_ALERTS_ARN isn't a topic");
  const paired = (env.CHUTCHUT_PAIRED ?? "").split(",").map((a) => a.trim()).filter((a) => a !== "");
  const mode = (env.CHUTCHUT_MODE ?? "inbox") as Config["mode"];
  if (mode !== "inbox" && mode !== "tafs") throw new Error("CHUTCHUT_MODE is inbox or tafs");
  let tafs = {};
  if (mode === "tafs") {
    const url = need(env, "CHUTCHUT_TAFS_WEBHOOK");
    if (!/^https:\/\/[a-z0-9.-]+(:\d+)?\/v1\/doors\/email$/.test(url)) throw new Error("CHUTCHUT_TAFS_WEBHOOK isn't tafs cloud's email webhook");
    const param = (name: string) => { const v = need(env, name); if (!/^\/[A-Za-z0-9_./-]+$/.test(v)) throw new Error(`${name} isn't an SSM parameter`); return v; };
    tafs = { tafsWebhook: url, webhookSecretParam: param("CHUTCHUT_WEBHOOK_SECRET_PARAM"), readKeyParam: param("CHUTCHUT_READ_KEY_PARAM") };
  }
  return {
    mode,
    ...tafs,
    region: need(env, "AWS_REGION"),
    bucket: need(env, "CHUTCHUT_BUCKET"),
    table: need(env, "CHUTCHUT_TABLE"),
    topicArn,
    alertsArn,
    paired: mode === "tafs" ? anyone() : pairing(paired),
    entries: (env.CHUTCHUT_RECIPIENTS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter((e) => e !== ""),
    // The Solo plan's limits by default (one address): the design's numbers.
    limits: {
      inboundPerDay: count(env, "CHUTCHUT_INBOUND_PER_DAY", 100),
      // One address on the Solo plan, so the account's cap is the address's by default.
      accountPerDay: count(env, "CHUTCHUT_ACCOUNT_PER_DAY", 100),
      knocksPerSender: count(env, "CHUTCHUT_KNOCKS_PER_SENDER", 1),
      knocksPerDomain: count(env, "CHUTCHUT_KNOCKS_PER_DOMAIN", 10),
      knocksPerDay: count(env, "CHUTCHUT_KNOCKS_PER_DAY", 50),
      // Sized for every account's door answers in a day together; each address gets at most as many as one inbox takes.
      noticesPerDay: count(env, "CHUTCHUT_NOTICES_PER_DAY", 5000),
      noticesPerRecipient: count(env, "CHUTCHUT_NOTICES_PER_RECIPIENT", 100),
      // A door's own send starts small: raised per deployment, as its owner raises the Card's count.
      outboundPerDay: count(env, "CHUTCHUT_OUTBOUND_PER_DAY", 20),
      outboundAllPerDay: count(env, "CHUTCHUT_OUTBOUND_ALL_PER_DAY", 200),
      outboundPerRecipient: count(env, "CHUTCHUT_OUTBOUND_PER_RECIPIENT", 5),
    },
  };
}

/** What the phone door's function reads (`deploy/aws.sh` sets it): Connect's recordings, the instance, tafs cloud's call door. */
export interface CallConfig {
  /** Where Connect, the recordings and Transcribe run (us-east-1). */
  region: string;
  /** chutchut's home region, where the table and the webhook's secret are: only a call's transcript and record cross to it. */
  home: string;
  /** The deployment's prefix (CHUTCHUT_NAME): its Transcribe jobs are named with it, as their role allows. */
  name: string;
  /** The SSM SecureString, in the home region, holding the key callers are counted with. */
  callerKeyParam: string;
  table: string;
  /** The instance's recordings bucket, and the prefix its recordings are written under (ending "/"). */
  bucket: string;
  prefix: string;
  /** The Connect instance whose claimed numbers are the doors. */
  instance: string;
  /** tafs cloud's call webhook, and the SSM parameter holding its secret. */
  tafsWebhook: string;
  webhookSecretParam: string;
  limits: { perDoor: number; perCaller: number; perDay: number };
}

export function callConfig(env: Record<string, string | undefined>): CallConfig {
  const instance = need(env, "CHUTCHUT_CONNECT_INSTANCE");
  if (!/^arn:aws:connect:[a-z0-9-]+:\d{12}:instance\/[0-9a-f-]{36}$/.test(instance)) throw new Error("CHUTCHUT_CONNECT_INSTANCE isn't an instance");
  const url = need(env, "CHUTCHUT_TAFS_CALL_WEBHOOK");
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?\/v1\/doors\/call$/.test(url)) throw new Error("CHUTCHUT_TAFS_CALL_WEBHOOK isn't tafs cloud's call webhook");
  const prefix = need(env, "CHUTCHUT_CALL_PREFIX");
  if (!/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*\/$/.test(prefix)) throw new Error("CHUTCHUT_CALL_PREFIX is a path ending in /");
  const home = env.CHUTCHUT_HOME_REGION || "eu-west-1";
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(home)) throw new Error("CHUTCHUT_HOME_REGION isn't a region");
  const param = need(env, "CHUTCHUT_WEBHOOK_SECRET_PARAM");
  if (!/^\/[A-Za-z0-9_./-]+$/.test(param)) throw new Error("CHUTCHUT_WEBHOOK_SECRET_PARAM isn't an SSM parameter");
  const callerKeyParam = need(env, "CHUTCHUT_CALLER_KEY_PARAM");
  if (!/^\/[A-Za-z0-9_./-]+$/.test(callerKeyParam)) throw new Error("CHUTCHUT_CALLER_KEY_PARAM isn't an SSM parameter");
  const name = env.CHUTCHUT_NAME || "chutchut";
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(name)) throw new Error("CHUTCHUT_NAME isn't a name");
  return {
    region: need(env, "AWS_REGION"), home, name, callerKeyParam, table: need(env, "CHUTCHUT_TABLE"), bucket: need(env, "CHUTCHUT_CALL_BUCKET"), prefix, instance,
    tafsWebhook: url, webhookSecretParam: param,
    limits: { perDoor: count(env, "CHUTCHUT_CALLS_PER_DOOR", 20), perCaller: count(env, "CHUTCHUT_CALLS_PER_CALLER", 3), perDay: count(env, "CHUTCHUT_CALLS_PER_DAY", 100) },
  };
}
