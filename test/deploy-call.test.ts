import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// The policies deploy/call.sh sets for the phone door, read with no AWS access (its `policies` mode, a made-up account).
const INSTANCE = "arn:aws:connect:us-east-1:000000000000:instance/3f1c2a4e-0000-4000-8000-000000000001";
const env = {
  ...process.env, CHUTCHUT_CALL_BUCKET: "chutchut-calls-test", CHUTCHUT_CONNECT_INSTANCE: INSTANCE,
  CHUTCHUT_WEBHOOK_SECRET_PARAM: "/chutchut/webhook-secret",
};
const policies = JSON.parse(execFileSync("bash", ["deploy/call.sh", "policies"], { env }).toString());
type Policy = { Statement: { Sid?: string; Effect: string; Action: string | string[]; Resource: string | string[] }[] };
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
      `dynamodb:PutItem ${table}`,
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

  it("lets the gate only count calls in the table and read which numbers are doors", () => {
    expect(actions(policies.gate)).toEqual([
      "connect:ListPhoneNumbersV2 *", `dynamodb:UpdateItem ${table}`, ...logs("gate"),
    ].sort());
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

  it("refuses settings that aren't an instance, tafs's call webhook or an SSM name, before calling AWS", () => {
    const run = (over: Record<string, string>) => spawnSync("bash", ["deploy/call.sh", "up"], { env: {
      PATH: "/usr/bin:/bin", CHUTCHUT_CALL_BUCKET: "b", CHUTCHUT_CONNECT_INSTANCE: INSTANCE,
      CHUTCHUT_TAFS_CALL_WEBHOOK: "https://tafs.example.test/v1/doors/call", CHUTCHUT_WEBHOOK_SECRET_PARAM: "/c/s", ...over,
    } }).status;
    expect(run({ CHUTCHUT_CONNECT_INSTANCE: "kiff-support-desk" })).toBe(2);
    expect(run({ CHUTCHUT_TAFS_CALL_WEBHOOK: "https://tafs.example.test/v1/doors/email" })).toBe(2);
    expect(run({ CHUTCHUT_TAFS_CALL_WEBHOOK: "http://tafs.example.test/v1/doors/call" })).toBe(2);
    expect(run({ CHUTCHUT_WEBHOOK_SECRET_PARAM: "c/s" })).toBe(2);
    expect(run({ CHUTCHUT_CALL_BUCKET: "" })).toBe(2);
  });

  it("refuses an instance outside the region it deploys to", () => {
    const status = spawnSync("bash", ["deploy/call.sh", "up"], { env: {
      PATH: "/usr/bin:/bin", CHUTCHUT_CALL_BUCKET: "b", CHUTCHUT_CONNECT_INSTANCE: INSTANCE.replace("us-east-1", "eu-west-2"),
      CHUTCHUT_TAFS_CALL_WEBHOOK: "https://tafs.example.test/v1/doors/call", CHUTCHUT_WEBHOOK_SECRET_PARAM: "/c/s",
    } }).status;
    expect(status).toBe(2);
  });
});
