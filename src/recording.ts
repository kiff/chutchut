import type { Voicemail } from "./call.js";

/**
 * A voicemail is Connect's recording of the call's automated part (the flow's own, no agent), written to the
 * instance's recordings bucket once the call ends. Its file name starts with the contact's id; the door and the caller
 * come from the contact itself (DescribeContact), never from the file or anything said.
 */

/** A contact id, as Connect names a recording's file: `<id>_<time>.wav`. */
const FILE = /\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_[^/]*\.wav$/;

interface S3Event { Records?: Array<{ eventSource?: string; s3?: { bucket?: { name?: string }; object?: { key?: string } } }> }

/** The recording an S3 event names, when it's in our bucket, under the instance's prefix, and named for a contact. */
export function contactOf(event: unknown, bucket: string, prefix: string): { contactId: string; key: string } | undefined {
  const r = (typeof event === "object" && event !== null ? (event as S3Event).Records ?? [] : [])[0];
  if (r?.eventSource !== "aws:s3" || r.s3?.bucket?.name !== bucket || typeof r.s3.object?.key !== "string") return undefined;
  let key: string;
  try {
    key = decodeURIComponent(r.s3.object.key.replace(/\+/g, " "));
  } catch {
    return undefined;
  }
  if (!key.startsWith(prefix)) return undefined;
  const m = FILE.exec(key);
  return m === null ? undefined : { contactId: m[1]!, key };
}

/** The part of Connect's DescribeContact answer this reads. */
export interface Contact {
  Id?: string;
  Channel?: string;
  InitiationTimestamp?: Date;
  DisconnectTimestamp?: Date;
  SystemEndpoint?: { Type?: string; Address?: string };
  CustomerEndpoint?: { Type?: string; Address?: string };
}

/** The voicemail a call's contact makes: the number called is the door; a withheld caller is "unknown". */
export function voicemailOf(c: Contact, audioKey: string): Voicemail | undefined {
  if (c.Channel !== "VOICE" || typeof c.Id !== "string") return undefined;
  const door = c.SystemEndpoint?.Address;
  if (typeof door !== "string" || door === "") return undefined;
  const caller = c.CustomerEndpoint?.Address;
  const seconds = c.InitiationTimestamp && c.DisconnectTimestamp
    ? Math.max(0, Math.round((c.DisconnectTimestamp.getTime() - c.InitiationTimestamp.getTime()) / 1000)) : 0;
  return { contactId: c.Id, door, caller: typeof caller === "string" && caller !== "" ? caller : "unknown", audioKey, seconds };
}

interface FlowEvent { Details?: { ContactData?: Contact } }

/** The number called and the caller, from the contact Connect's flow sends the gate: never from a parameter or anything said. */
export function callerOf(event: unknown): { door: string; caller: string } | undefined {
  const c = typeof event === "object" && event !== null ? (event as FlowEvent).Details?.ContactData : undefined;
  if (c?.Channel !== "VOICE") return undefined;
  const door = c.SystemEndpoint?.Address;
  if (typeof door !== "string" || door === "") return undefined;
  const caller = c.CustomerEndpoint?.Address;
  return { door, caller: typeof caller === "string" && caller !== "" ? caller : "unknown" };
}
