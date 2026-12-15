import { describe, expect, it } from "vitest";
import { config } from "../src/config.js";

const env = {
  AWS_REGION: "eu-west-1", CHUTCHUT_BUCKET: "b", CHUTCHUT_TABLE: "t",
  CHUTCHUT_TOPIC_ARN: "arn:aws:sns:eu-west-1:000000000000:chutchut-inbound",
  CHUTCHUT_ALERTS_ARN: "arn:aws:sns:eu-west-1:000000000000:chutchut-alerts",
  CHUTCHUT_PAIRED: " Ana@Example.test , ,bob@example.test",
};

describe("config", () => {
  it("reads every setting, the paired senders keyed as the door keys them, and the Solo plan's limits by default", () => {
    const c = config(env);
    expect([...c.paired]).toEqual(["ana@example.test", "bob@example.test"]);
    expect(c.limits).toEqual({ inboundPerDay: 100, accountPerDay: 100, knocksPerSender: 1, knocksPerDomain: 10, knocksPerDay: 50, noticesPerDay: 5000, noticesPerRecipient: 100, outboundPerDay: 20, outboundAllPerDay: 200, outboundPerRecipient: 5 });
    expect(config({ ...env, CHUTCHUT_INBOUND_PER_DAY: "500" }).limits.inboundPerDay).toBe(500);
  });

  it("fails at start on a missing or malformed setting, before any mail", () => {
    for (const name of ["AWS_REGION", "CHUTCHUT_BUCKET", "CHUTCHUT_TABLE", "CHUTCHUT_TOPIC_ARN", "CHUTCHUT_ALERTS_ARN"]) {
      expect(() => config({ ...env, [name]: "" }), name).toThrow();
    }
    expect(() => config({ ...env, CHUTCHUT_TOPIC_ARN: "chutchut-inbound" })).toThrow();
    expect(() => config({ ...env, CHUTCHUT_INBOUND_PER_DAY: "-1" })).toThrow();
    expect(() => config({ ...env, CHUTCHUT_KNOCKS_PER_DAY: "lots" })).toThrow();
  });

  it("pairs no one when none is set, so every sender knocks", () => {
    expect(config({ ...env, CHUTCHUT_PAIRED: undefined }).paired.size).toBe(0);
  });
});

describe("the phone door's settings", () => {
  const env = {
    AWS_REGION: "us-east-1", CHUTCHUT_TABLE: "chutchut-calls", CHUTCHUT_CALL_BUCKET: "kiff-connect-recordings", CHUTCHUT_CALL_PREFIX: "connect/kiff-support-desk/",
    CHUTCHUT_CONNECT_INSTANCE: "arn:aws:connect:us-east-1:123456789012:instance/3f1c2a4e-0000-4000-8000-000000000001",
    CHUTCHUT_TAFS_CALL_WEBHOOK: "https://cloud.tafs.example/v1/doors/call", CHUTCHUT_WEBHOOK_SECRET_PARAM: "/chutchut/webhook-secret",
    CHUTCHUT_CALLER_KEY_PARAM: "/chutchut/caller-key",
  };

  it("reads the recordings, the instance and tafs cloud's call webhook, with the day's limits", async () => {
    const { callConfig } = await import("../src/config.js");
    expect(callConfig(env)).toEqual({ region: "us-east-1", home: "eu-west-1", name: "chutchut", callerKeyParam: "/chutchut/caller-key", table: "chutchut-calls", bucket: "kiff-connect-recordings", prefix: "connect/kiff-support-desk/",
      instance: env.CHUTCHUT_CONNECT_INSTANCE, tafsWebhook: env.CHUTCHUT_TAFS_CALL_WEBHOOK, webhookSecretParam: "/chutchut/webhook-secret",
      limits: { perDoor: 20, perCaller: 3, perDay: 100 } });
  });

  it("refuses a webhook that isn't tafs cloud's call door, an instance that isn't one, or a prefix that could match another's", async () => {
    const { callConfig } = await import("../src/config.js");
    expect(() => callConfig({ ...env, CHUTCHUT_TAFS_CALL_WEBHOOK: "https://cloud.tafs.example/v1/doors/email" })).toThrow();
    expect(() => callConfig({ ...env, CHUTCHUT_TAFS_CALL_WEBHOOK: "http://cloud.tafs.example/v1/doors/call" })).toThrow();
    expect(() => callConfig({ ...env, CHUTCHUT_CONNECT_INSTANCE: "kiff-support-desk" })).toThrow();
    expect(() => callConfig({ ...env, CHUTCHUT_CALL_PREFIX: "connect/kiff-support-desk" })).toThrow();
    expect(() => callConfig({ ...env, CHUTCHUT_HOME_REGION: "eu west" })).toThrow();
    expect(() => callConfig({ ...env, CHUTCHUT_CALLER_KEY_PARAM: "" })).toThrow();
    expect(() => callConfig({ ...env, CHUTCHUT_CALLER_KEY_PARAM: "caller-key" })).toThrow();
    expect(() => callConfig({ ...env, CHUTCHUT_NAME: "chut chut" })).toThrow();
    expect(callConfig({ ...env, CHUTCHUT_NAME: "kiff-desk" }).name).toBe("kiff-desk");
  });

  it("files calls and reads the webhook's secret in chutchut's home region, eu-west-1, not where Connect runs", async () => {
    const { callConfig } = await import("../src/config.js");
    expect(callConfig(env).home).toBe("eu-west-1");
    expect(callConfig({ ...env, CHUTCHUT_HOME_REGION: "eu-central-1" }).home).toBe("eu-central-1");
  });
});
