import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { greetings, lives } from "../src/dynamo.js";

// The policies deploy/call.sh sets for the phone door, read with no AWS access (its `policies` mode, a made-up account).
const INSTANCE = "arn:aws:connect:us-east-1:000000000000:instance/3f1c2a4e-0000-4000-8000-000000000001";
const env = {
  ...process.env, CHUTCHUT_CALL_BUCKET: "chutchut-calls-test", CHUTCHUT_CONNECT_INSTANCE: INSTANCE,
  CHUTCHUT_WEBHOOK_SECRET_PARAM: "/chutchut/webhook-secret", CHUTCHUT_CALLER_KEY_PARAM: "/chutchut/caller-key",
};
const policies = JSON.parse(execFileSync("bash", ["deploy/call.sh", "policies"], { env }).toString());
type Policy = { Statement: { Sid?: string; Effect: string; Action: string | string[]; Resource: string | string[]; Condition?: Record<string, Record<string, string[]>> }[] };
const actions = (p: Policy) =>
  p.Statement.flatMap((s) => ([] as string[]).concat(s.Action).flatMap((a) => ([] as string[]).concat(s.Resource).map((r) => `${a} ${r}`))).sort();
const table = "arn:aws:dynamodb:eu-west-1:000000000000:table/chutchut-mail";
const logs = (f: string) => [
  `logs:CreateLogStream arn:aws:logs:us-east-1:000000000000:log-group:/aws/lambda/chutchut-${f}:*`,
  `logs:PutLogEvents arn:aws:logs:us-east-1:000000000000:log-group:/aws/lambda/chutchut-${f}:*`,
];

describe("the phone door's deploy", () => {
  it("deletes every recording and transcript in the bucket after a day, as the backstop to the function's own delete", () => {
    expect(policies.lifecycle.Rules).toEqual([
      { ID: "calls-1-day", Status: "Enabled", Filter: { Prefix: "" }, Expiration: { Days: 1 } },
    ]);
  });

  it("refuses every request to the recordings bucket that isn't over TLS, and allows nothing more", () => {
    expect(policies.bucket.Statement).toEqual([expect.objectContaining({
      Effect: "Deny", Principal: "*", Action: "s3:*", Condition: { Bool: { "aws:SecureTransport": "false" } },
    })]);
  });

  it("lets the call function read and delete only recordings and transcripts, have them transcribed, and file in the home region's table", () => {
    expect(actions(policies.call)).toEqual([
      `connect:DescribeContact ${INSTANCE}/contact/*`,
      "connect:ListPhoneNumbersV2 *",
      `dynamodb:GetItem ${table}`,
      `dynamodb:PutItem ${table}`,
      `dynamodb:UpdateItem ${table}`,
      "s3:DeleteObject arn:aws:s3:::chutchut-calls-test/calls/*",
      "s3:DeleteObject arn:aws:s3:::chutchut-calls-test/transcripts/*",
      "s3:GetObject arn:aws:s3:::chutchut-calls-test/calls/*",
      "s3:GetObject arn:aws:s3:::chutchut-calls-test/transcripts/*",
      "s3:PutObject arn:aws:s3:::chutchut-calls-test/transcripts/*",
      "ssm:GetParameter arn:aws:ssm:eu-west-1:000000000000:parameter/chutchut/webhook-secret",
      "transcribe:DeleteTranscriptionJob arn:aws:transcribe:us-east-1:000000000000:transcription-job/chutchut-call-*",
      "transcribe:GetTranscriptionJob arn:aws:transcribe:us-east-1:000000000000:transcription-job/chutchut-call-*",
      "transcribe:StartTranscriptionJob arn:aws:transcribe:us-east-1:000000000000:transcription-job/chutchut-call-*",
      ...logs("call"),
    ].sort());
  });

  it("lets the gate only count calls in the table, read which numbers are doors, a door's greeting, and the key callers are counted with", () => {
    expect(actions(policies.gate)).toEqual([
      "connect:ListPhoneNumbersV2 *", `dynamodb:GetItem ${table}`, `dynamodb:UpdateItem ${table}`,
      "ssm:GetParameter arn:aws:ssm:eu-west-1:000000000000:parameter/chutchut/caller-key", ...logs("gate"),
    ].sort());
  });

  it("lets the gate read only greetings and live words from the table: never a filed call, with its caller's full number", () => {
    const read = (policies.gate as Policy).Statement.filter((s) => ([] as string[]).concat(s.Action).includes("dynamodb:GetItem"));
    expect(read).toEqual([expect.objectContaining({
      Sid: "Greeting", Action: "dynamodb:GetItem", Resource: table,
      Condition: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["greeting#*", "live#*"] } },
    })]);
  });

  // A read the role doesn't allow is denied, and the gate reads the denial as nothing kept: a door would take voicemail
  // with no error anywhere. So every key the gate's two reads ask for is checked against the role, not only the list.
  it("lets the gate read every key its greeting and live-words reads ask for", async () => {
    const keys: string[] = [];
    const client = { send: async (cmd: { input: { Key?: { pk?: { S?: string } } } }) => { keys.push(cmd.input.Key?.pk?.S ?? ""); return {}; } };
    await greetings(client as never, "t").get("+15551230000");
    await lives(client as never, "t").get("+15551230000");
    const allowed = (policies.gate as Policy).Statement.find((s) => s.Sid === "Greeting")!.Condition!["ForAllValues:StringLike"]!["dynamodb:LeadingKeys"]!;
    expect(keys).toHaveLength(2);
    for (const k of keys) expect(allowed.some((pattern: string) => k.startsWith(pattern.replace(/\*$/, "")))).toBe(true);
  });

  it("names * only for listing the instance's numbers, which IAM can't scope to a resource", () => {
    for (const p of [policies.call, policies.gate] as Policy[]) {
      for (const s of p.Statement) {
        if (JSON.stringify(s.Resource) === '"*"') expect(s.Action).toBe("connect:ListPhoneNumbersV2");
      }
    }
  });

  it("starts the call function only for a .wav under calls/, from this bucket in this account", () => {
    expect(policies.notification).toEqual({ LambdaFunctionConfigurations: [{
      Id: "chutchut-call", LambdaFunctionArn: "arn:aws:lambda:us-east-1:000000000000:function:chutchut-call", Events: ["s3:ObjectCreated:*"],
      Filter: { Key: { FilterRules: [{ Name: "prefix", Value: "calls/" }, { Name: "suffix", Value: ".wav" }] } },
    }] });
  });

  it("has Connect write the flow's recordings under calls/ of this bucket", () => {
    expect(policies.storage).toEqual({ StorageType: "S3", S3Config: { BucketName: "chutchut-calls-test", BucketPrefix: "calls" } });
  });

  // `check` runs every check `up` runs before it calls AWS, and stops there: the baseline passes, so each refusal below
  // is that setting's own.
  const check = (over: Record<string, string>) => spawnSync("bash", ["deploy/call.sh", "check"], { env: {
    PATH: "/usr/bin:/bin", CHUTCHUT_CALL_BUCKET: "chutchut-calls-test", CHUTCHUT_CONNECT_INSTANCE: INSTANCE,
    CHUTCHUT_TAFS_CALL_WEBHOOK: "https://tafs.example.test/v1/doors/call", CHUTCHUT_WEBHOOK_SECRET_PARAM: "/c/s", CHUTCHUT_CALLER_KEY_PARAM: "/c/k", ...over,
  } });

  it("passes its checks with every setting right, and calls no AWS for it", () => {
    const r = check({});
    expect(r.stderr.toString()).toBe("");
    expect(r.status).toBe(0);
  });

  it("refuses each setting that isn't an instance in its region, tafs's call webhook, an SSM name, a bucket or a name", () => {
    for (const [name, bad] of [
      ["CHUTCHUT_CONNECT_INSTANCE", "kiff-support-desk"],
      ["CHUTCHUT_CONNECT_INSTANCE", INSTANCE.replace("us-east-1", "eu-west-2")],
      ["CHUTCHUT_TAFS_CALL_WEBHOOK", "https://tafs.example.test/v1/doors/email"],
      ["CHUTCHUT_TAFS_CALL_WEBHOOK", "http://tafs.example.test/v1/doors/call"],
      ["CHUTCHUT_WEBHOOK_SECRET_PARAM", "c/s"],
      ["CHUTCHUT_CALLER_KEY_PARAM", ""],
      ["CHUTCHUT_CALLER_KEY_PARAM", "c/k"],
      ["CHUTCHUT_CALL_BUCKET", ""],
      ["CHUTCHUT_CALL_BUCKET", "B"],
      ["CHUTCHUT_NAME", "chut chut"],
      ["CHUTCHUT_CALLS_PER_DAY", "lots"],
    ] as const) {
      expect(check({ [name]: bad }).status, `${name}=${bad}`).toBe(2);
    }
  });

  it("passes the deployment's name to the functions, so the transcription job is named as its role allows", () => {
    const named = JSON.parse(execFileSync("bash", ["deploy/call.sh", "policies"], { env: { ...env, CHUTCHUT_NAME: "kiff-desk" } }).toString());
    const job = named.call.Statement.find((x: { Sid: string }) => x.Sid === "Transcribe");
    expect(job.Resource).toBe("arn:aws:transcribe:us-east-1:000000000000:transcription-job/kiff-desk-call-*");
    expect(named.environment.Variables.CHUTCHUT_NAME).toBe("kiff-desk");
  });
});
