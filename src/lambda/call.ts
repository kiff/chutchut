import { ConnectClient, DescribeContactCommand } from "@aws-sdk/client-connect";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteObjectCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { DeleteTranscriptionJobCommand, GetTranscriptionJobCommand, StartTranscriptionJobCommand, TranscribeClient } from "@aws-sdk/client-transcribe";
import { callerWords, signedCall, transcriptionJob, voicemail } from "../call.js";
import { callConfig } from "../config.js";
import { callFiled, fileCall, markCallTold } from "../dynamo.js";
import { contactOf, voicemailOf } from "../recording.js";
import { claimed } from "./doors.js";
import { secret } from "./secrets.js";

// The phone door behind the recordings bucket's ObjectCreated event: a voicemail is Connect's recording of the call's
// automated part. Its door and caller come from Connect's contact, it's transcribed, filed, told to tafs cloud by its id,
// and its audio deleted whatever happens. The gate counted the call before it was recorded.
const c = callConfig(process.env);
const connect = new ConnectClient({ region: c.region });
const s3 = new S3Client({ region: c.region });
const transcribe = new TranscribeClient({ region: c.region });
const db = new DynamoDBClient({ region: c.home });

const doors = () => claimed(connect, c.instance);

/** Transcribes the recording in Spanish or English (Transcribe tells which), waiting at most 5 minutes. Its job is deleted after. */
async function words(key: string, contactId: string): Promise<{ text: string; language: string } | undefined> {
  const job = transcriptionJob(c.name, contactId);
  await transcribe.send(new StartTranscriptionJobCommand({
    TranscriptionJobName: job, Media: { MediaFileUri: `s3://${c.bucket}/${key}` }, IdentifyLanguage: true, LanguageOptions: ["es-US", "es-ES", "en-US"],
    OutputBucketName: c.bucket, OutputKey: `transcripts/${contactId}.json`,
    // The caller's channel apart from the flow's prompts (callerWords).
    Settings: { ChannelIdentification: true },
  }));
  try {
    for (let i = 0; i < 60; i += 1) {
      const got = (await transcribe.send(new GetTranscriptionJobCommand({ TranscriptionJobName: job }))).TranscriptionJob;
      if (got?.TranscriptionJobStatus === "FAILED") return undefined;
      if (got?.TranscriptionJobStatus === "COMPLETED") {
        const out = await s3.send(new GetObjectCommand({ Bucket: c.bucket, Key: `transcripts/${contactId}.json` }));
        return { text: callerWords(JSON.parse(await out.Body!.transformToString())), language: got.LanguageCode ?? "" };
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
  const { body, headers } = signedCall(await secret(c.home, c.webhookSecretParam), callId, new Date());
  const res = await fetch(c.tafsWebhook, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`tafs cloud answered ${res.status}`);
}

export async function handler(event: unknown): Promise<string> {
  const rec = contactOf(event, c.bucket, c.prefix);
  if (rec === undefined) return "not ours";
  const instanceId = c.instance.split("/").pop()!;
  // A failed read of the contact throws before anything is deleted: the event is sent again, and the recording waits
  // for it (the bucket's 1-day expiry is the backstop when every try fails).
  const contact = (await connect.send(new DescribeContactCommand({ InstanceId: instanceId, ContactId: rec.contactId }))).Contact ?? {};
  const v = voicemailOf(contact, rec.key);
  const deleteAudio = async (k: string) => { await s3.send(new DeleteObjectCommand({ Bucket: c.bucket, Key: k })); };
  if (v === undefined) {
    await deleteAudio(rec.key);
    return "not a call";
  }
  return voicemail(v, {
    doors, transcribe: (k) => words(k, v.contactId), deleteAudio,
    filed: callFiled(db, c.table), file: fileCall(db, c.table), notify, markTold: markCallTold(db, c.table), now: () => new Date(),
  });
}
