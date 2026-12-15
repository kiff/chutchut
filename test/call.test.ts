import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type CallDeps, type Filed, type GateDeps, gate, signedCall, voicemail } from "../src/call.js";

const DOOR = "+5716011234";
const CALLER = "+573001234567";
const NOW = new Date("2026-12-16T10:00:00Z");

function deps(over: Partial<CallDeps> = {}) {
  const counts = new Map<string, number>();
  const filed: Filed[] = [];
  const told: string[] = [];
  const deleted: string[] = [];
  const d: CallDeps = {
    doors: async () => new Set([DOOR]),
    transcribe: async () => ({ text: "Quiero saber qué datos tienen de mí.", language: "es-CO" }),
    deleteAudio: async (k) => { deleted.push(k); },
    file: async (f) => { filed.push(f); return true; },
    notify: async (id) => { told.push(id); },
    now: () => NOW,
    ...over,
  };
  return { d, filed, told, deleted };
}
const vm = (over: object = {}) => ({ contactId: "3f1c2a4e-0000-4000-8000-000000000001", door: DOOR, caller: CALLER, audioKey: "voicemail/3f1c2a4e.wav", seconds: 42, ...over });

describe("a call's voicemail", () => {
  it("answers nothing and keeps nothing for a number that is no door", async () => {
    const t = deps();
    expect(await voicemail(vm({ door: "+5716019999" }), t.d)).toBe("no door");
    expect(t.filed).toEqual([]);
    expect(t.told).toEqual([]);
    expect(t.deleted).toEqual(["voicemail/3f1c2a4e.wav"]);
  });

  it("is transcribed, filed with the full number, told to tafs by its id alone, and its audio is gone after", async () => {
    const t = deps();
    expect(await voicemail(vm(), t.d)).toBe("told");
    expect(t.filed).toEqual([{ callId: vm().contactId, door: DOOR, caller: CALLER, last4: "4567", at: NOW.toISOString(), seconds: 42,
      heard: true, transcript: "Quiero saber qué datos tienen de mí.", language: "es-CO", purgeAt: "2027-01-15T10:00:00.000Z" }]);
    expect(t.told).toEqual([vm().contactId]);
    expect(t.deleted).toEqual(["voicemail/3f1c2a4e.wav"]);
  });

  it("still files a voicemail it couldn't hear, so a person calls back, and deletes its audio all the same", async () => {
    const t = deps({ transcribe: async () => undefined });
    expect(await voicemail(vm(), t.d)).toBe("told");
    expect(t.filed[0]).toMatchObject({ heard: false, transcript: "" });
    expect(t.deleted).toEqual(["voicemail/3f1c2a4e.wav"]);
  });

  it("deletes the audio even when transcribing or filing fails, and tells tafs nothing then", async () => {
    const t = deps({ transcribe: async () => { throw new Error("Transcribe failed"); } });
    await expect(voicemail(vm(), t.d)).rejects.toThrow("Transcribe failed");
    expect(t.deleted).toEqual(["voicemail/3f1c2a4e.wav"]);
    expect(t.told).toEqual([]);
  });

  it("tells tafs once: a retry of a call already filed tells nothing more", async () => {
    const t = deps({ file: async () => false });
    expect(await voicemail(vm(), t.d)).toBe("filed before");
    expect(t.told).toEqual([]);
  });
});

function gates(over: Partial<GateDeps> = {}) {
  const counts = new Map<string, number>();
  const d: GateDeps = {
    doors: async () => new Set([DOOR]),
    limits: { perDoor: 3, perCaller: 2, perDay: 10 },
    bump: async (k) => { counts.set(k, (counts.get(k) ?? 0) + 1); return counts.get(k)!; },
    now: () => NOW,
    ...over,
  };
  return { d, counts };
}

describe("the gate, before anything is recorded", () => {
  it("opens a door's line for a caller within the day's limits", async () => {
    expect(await gate(DOOR, CALLER, gates().d)).toBe("open");
  });

  it("is no door for a number that isn't one, and counts nothing", async () => {
    const t = gates();
    expect(await gate("+5716019999", CALLER, t.d)).toBe("no door");
    expect(t.counts.size).toBe(0);
  });

  it("says busy past a day's limits, per caller, per door and in all, and a call past one cap isn't counted against the next", async () => {
    const t = gates();
    expect(await gate(DOOR, CALLER, t.d)).toBe("open");
    expect(await gate(DOOR, CALLER, t.d)).toBe("open");
    expect(await gate(DOOR, CALLER, t.d)).toBe("busy");
    // Another caller still gets in until the door's own limit.
    expect(await gate(DOOR, "+593991234567", t.d)).toBe("busy");
    expect(t.counts.get("2026-12-16:call:door:+5716011234")).toBe(4);
    expect(t.counts.get("2026-12-16:call")).toBe(2);
    const all = gates({ limits: { perDoor: 50, perCaller: 50, perDay: 1 } });
    expect(await gate(DOOR, CALLER, all.d)).toBe("open");
    expect(await gate(DOOR, "+593991234567", all.d)).toBe("busy");
  });

  it("counts a caller by a hash of their number, so no counter keeps it", async () => {
    const t = gates();
    await gate(DOOR, CALLER, t.d);
    expect([...t.counts.keys()].join(" ")).not.toMatch(/573001234567|4567/);
  });

  it("counts every withheld caller as one, so withholding gets no more calls in", async () => {
    const t = gates();
    expect(await gate(DOOR, "unknown", t.d)).toBe("open");
    expect(await gate(DOOR, "unknown", t.d)).toBe("open");
    expect(await gate(DOOR, "unknown", t.d)).toBe("busy");
  });
});

describe("the signed crossing", () => {
  it("names the call by its id alone, never a number or words, signed as the email door's is", () => {
    const { body, headers } = signedCall("whsec_" + Buffer.from("k").toString("base64"), "3f1c2a4e-0000-4000-8000-000000000001", NOW);
    expect(JSON.parse(body)).toEqual({ type: "call.received", created_at: NOW.toISOString(), data: { call_id: "3f1c2a4e-0000-4000-8000-000000000001" } });
    expect(body).not.toMatch(/\+57|4567|datos/);
    const sig = createHmac("sha256", Buffer.from("k")).update(`${headers["svix-id"]}.${headers["svix-timestamp"]}.${body}`).digest("base64");
    expect(headers["svix-signature"]).toBe(`v1,${sig}`);
  });

  it("refuses to sign an id that isn't a call's", () => {
    expect(() => signedCall("k", "../x", NOW)).toThrow();
  });
});
