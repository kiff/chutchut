import { describe, expect, it } from "vitest";
import { callerOf, contactOf, voicemailOf } from "../src/recording.js";

const ID = "3f1c2a4e-0000-4000-8000-000000000001";
const s3 = (bucket: string, key: string) => ({ Records: [{ eventSource: "aws:s3", s3: { bucket: { name: bucket }, object: { key: encodeURIComponent(key) } } }] });

describe("a voicemail's recording", () => {
  it("is known by the contact id that starts its file name, under the instance's recordings prefix, in our bucket", () => {
    expect(contactOf(s3("rec", `connect/kiff-support-desk/CallRecordings/2026/12/16/${ID}_20261216T10:00_UTC.wav`), "rec", "connect/kiff-support-desk/")).toEqual({ contactId: ID, key: `connect/kiff-support-desk/CallRecordings/2026/12/16/${ID}_20261216T10:00_UTC.wav` });
  });

  it("is never another bucket's, another prefix's, or a name with no contact id", () => {
    expect(contactOf(s3("other", `connect/kiff-support-desk/CallRecordings/${ID}_x.wav`), "rec", "connect/kiff-support-desk/")).toBeUndefined();
    expect(contactOf(s3("rec", `elsewhere/${ID}_x.wav`), "rec", "connect/kiff-support-desk/")).toBeUndefined();
    expect(contactOf(s3("rec", "connect/kiff-support-desk/CallRecordings/notes.wav"), "rec", "connect/kiff-support-desk/")).toBeUndefined();
    expect(contactOf({ Records: [] }, "rec", "connect/kiff-support-desk/")).toBeUndefined();
    expect(contactOf("nonsense", "rec", "connect/kiff-support-desk/")).toBeUndefined();
  });
});

describe("a voicemail from its contact", () => {
  const contact = {
    Id: ID, Channel: "VOICE",
    InitiationTimestamp: new Date("2026-12-16T10:00:00Z"), DisconnectTimestamp: new Date("2026-12-16T10:01:12Z"),
    SystemEndpoint: { Type: "TELEPHONE_NUMBER", Address: "+5716011234" },
    CustomerEndpoint: { Type: "TELEPHONE_NUMBER", Address: "+573001234567" },
  };

  it("takes the door from the number called and the caller from the customer's number, with the call's length", () => {
    expect(voicemailOf(contact, `k/${ID}_x.wav`)).toEqual({ contactId: ID, door: "+5716011234", caller: "+573001234567", audioKey: `k/${ID}_x.wav`, seconds: 72 });
  });

  it("is nothing for a contact that isn't a phone call, or names no number called", () => {
    expect(voicemailOf({ ...contact, Channel: "CHAT" }, "k")).toBeUndefined();
    expect(voicemailOf({ ...contact, SystemEndpoint: undefined }, "k")).toBeUndefined();
  });

  it("keeps a caller who withheld their number as unknown, never a guess", () => {
    expect(voicemailOf({ ...contact, CustomerEndpoint: undefined }, "k")?.caller).toBe("unknown");
  });
});

describe("the gate's call, as Connect's flow sends it", () => {
  const flow = (data: object) => ({ Name: "ContactFlowEvent", Details: { ContactData: { Channel: "VOICE", ...data }, Parameters: {} } });

  it("takes the number called and the caller from the contact Connect sends, never from a parameter", () => {
    expect(callerOf(flow({ SystemEndpoint: { Address: "+5716011234" }, CustomerEndpoint: { Address: "+573001234567" } })))
      .toEqual({ door: "+5716011234", caller: "+573001234567" });
    expect(callerOf({ ...flow({ SystemEndpoint: { Address: "+5716011234" }, CustomerEndpoint: { Address: "+573001234567" } }),
      Details: { ContactData: { Channel: "VOICE", SystemEndpoint: { Address: "+5716011234" } }, Parameters: { caller: "+1555" } } })?.caller).toBe("unknown");
  });

  it("is nothing for anything but a voice contact naming the number called", () => {
    expect(callerOf(flow({ Channel: "CHAT", SystemEndpoint: { Address: "+5716011234" } }))).toBeUndefined();
    expect(callerOf(flow({}))).toBeUndefined();
    expect(callerOf("nonsense")).toBeUndefined();
  });
});
