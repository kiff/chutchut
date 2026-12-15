import { ConnectClient, DescribeContactCommand, ListPhoneNumbersV2Command } from "@aws-sdk/client-connect";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteObjectCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { DeleteTranscriptionJobCommand, GetTranscriptionJobCommand, StartTranscriptionJobCommand, TranscribeClient } from "@aws-sdk/client-transcribe";
import { signedCall, voicemail } from "../call.js";
import { callConfig } from "../config.js";
import { dynamoStore, fileCall } from "../dynamo.js";
import { contactOf, voicemailOf } from "../recording.js";
import { secret } from "./secrets.js";

// The phone door behind the recordings bucket's ObjectCreated event: a voicemail is Connect's recording of the call's
// automated part. Its door and caller come from Connect's contact, it's transcribed, filed, told to tafs cloud by its id,
// and its audio deleted whatever happens.
const c = callConfig(process.env);
const connect = new ConnectClient({ region: c.region });
const s3 = new S3Client({ region: c.region });
const transcribe = new TranscribeClient({ region: c.region });
const db = new DynamoDBClient({ region: c.region });
const store = dynamoStore(db, c.table, () => new Date());

/** The numbers claimed on the instance: the doors. A number tafs cloud released is no longer one. */
async function doors(): Promise<ReadonlySet<string>> {
  const out = new Set<string>();
  let token: string | undefined;
  do {
    const page = await connect.send(new ListPhoneNumbersV2Command({ TargetArn: c.instance, NextToken: token }));
    for (const n of page.ListPhoneNumbersSummaryList ?? []) if (n.PhoneNumber) out.add(n.PhoneNumber);
    token = page.NextToken;
  } while (token);
  return out;
}

/** Transcribes the recording in Spanish or English (Transcribe tells which), waiting at most 5 minutes. Its job is deleted after. */
async function words(key: string, contactId: string): Promise<{ text: string; language: string } | undefined> {
  const job = `chutchut-call-${contactId}`;
  await transcribe.send(new StartTranscriptionJobCommand({
    TranscriptionJobName: job, Media: { MediaFileUri: `s3://${c.bucket}/${key}` }, IdentifyLanguage: true, LanguageOptions: ["es-US", "es-ES", "en-US"],
    OutputBucketName: c.bucket, OutputKey: `transcripts/${contactId}.json`,
  }));
  try {
    for (let i = 0; i < 60; i += 1) {
      const got = (await transcribe.send(new GetTranscriptionJobCommand({ TranscriptionJobName: job }))).TranscriptionJob;
      if (got?.TranscriptionJobStatus === "FAILED") return undefined;
      if (got?.TranscriptionJobStatus === "COMPLETED") {
        const out = await s3.send(new GetObjectCommand({ Bucket: c.bucket, Key: `transcripts/${contactId}.json` }));
        const json = JSON.parse(await out.Body!.transformToString()) as { results?: { transcripts?: Array<{ transcript?: string }> } };
        return { text: json.results?.transcripts?.[0]?.transcript ?? "", language: got.LanguageCode ?? "" };
      }
      await new Promise((r) => setTimeout(r, 5_000));
    }
    throw new Error("the transcription didn't finish in 5 minutes");
  } finally {
    await transcribe.send(new DeleteTranscriptionJobCommand({ TranscriptionJobName: job })).catch(() => undefined);
    await s3.send(new DeleteObjectCommand({ Bucket: c.bucket, Key: `transcripts/${contactId}.json` })).catch(() => undefined);
  }
}

async function notify(callId: string): Promise<void> {
  const { body, headers } = signedCall(await secret(c.region, c.webhookSecretParam), callId, new Date());
  const res = await fetch(c.tafsWebhook, { method: "POST", headers, body, redirect: "error" });
  if (!res.ok) throw new Error(`tafs cloud answered ${res.status}`);
}

export async function handler(event: unknown): Promise<string> {
  const rec = contactOf(event, c.bucket, c.prefix);
  if (rec === undefined) return "not ours";
  const instanceId = c.instance.split("/").pop()!;
  const contact = (await connect.send(new DescribeContactCommand({ InstanceId: instanceId, ContactId: rec.contactId }))).Contact ?? {};
  const v = voicemailOf(contact, rec.key);
  const deleteAudio = async (k: string) => { await s3.send(new DeleteObjectCommand({ Bucket: c.bucket, Key: k })); };
  if (v === undefined) {
    await deleteAudio(rec.key);
    return "not a call";
  }
  return voicemail(v, {
    doors, limits: c.limits, bump: (k) => store.bump(k), transcribe: (k) => words(k, v.contactId), deleteAudio,
    file: fileCall(db, c.table), notify, now: () => new Date(),
  });
}
