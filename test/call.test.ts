import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type CallDeps, type Filed, type GateDeps, callerWords, gate, signedCall, transcriptionJob, voicemail } from "../src/call.js";

const DOOR = "+5716011234";
const CALLER = "+573001234567";
const NOW = new Date("2026-12-16T10:00:00Z");

function deps(over: Partial<CallDeps> = {}) {
  const counts = new Map<string, number>();
  const filed: Filed[] = [];
  const told: string[] = [];
  const deleted: string[] = [];
  const marks = new Map<string, "filed" | "told">();
  const d: CallDeps = {
    doors: async () => new Set([DOOR]),
    transcribe: async () => ({ text: "Quiero saber qué datos tienen de mí.", language: "es-CO" }),
    deleteAudio: async (k) => { deleted.push(k); },
    filed: async (id) => marks.get(id) ?? "none",
    file: async (f) => { if (marks.has(f.callId)) return false; filed.push(f); marks.set(f.callId, "filed"); return true; },
    notify: async (id) => { told.push(id); },
    markTold: async (id) => { marks.set(id, "told"); },
    now: () => NOW,
    ...over,
  };
  return { d, filed, told, deleted, marks };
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

  it("tells tafs once: a retry of a call already told transcribes and tells nothing more", async () => {
    let heard = 0;
    const t = deps({ transcribe: async () => { heard += 1; return { text: "hola", language: "es-US" }; } });
    expect(await voicemail(vm(), t.d)).toBe("told");
    expect(await voicemail(vm(), t.d)).toBe("filed before");
    expect(t.told).toEqual([vm().contactId]);
    expect(heard).toBe(1);
  });

  it("tells tafs on the retry when telling failed after filing, without transcribing again", async () => {
    let fails = 1;
    let heard = 0;
    const t = deps({
      transcribe: async () => { heard += 1; return { text: "hola", language: "es-US" }; },
      notify: async (id) => { if (fails-- > 0) throw new Error("tafs cloud answered 503"); t.told.push(id); },
    });
    await expect(voicemail(vm(), t.d)).rejects.toThrow("503");
    expect(t.marks.get(vm().contactId)).toBe("filed");
    expect(await voicemail(vm(), t.d)).toBe("told");
    expect(t.told).toEqual([vm().contactId]);
    expect(t.filed).toHaveLength(1);
    expect(heard).toBe(1);
    expect(t.marks.get(vm().contactId)).toBe("told");
  });
});

function gates(over: Partial<GateDeps> = {}) {
  const counts = new Map<string, number>();
  const d: GateDeps = {
    doors: async () => new Set([DOOR]),
    limits: { perDoor: 3, perCaller: 2, perDay: 10 },
    bump: async (k) => { counts.set(k, (counts.get(k) ?? 0) + 1); return counts.get(k)!; },
    callerKey: "a key only chutchut holds",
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
    // One caller past their own limit doesn't spend the door's: another still gets in, until the door's own limit.
    expect(await gate(DOOR, "+593991234567", t.d)).toBe("open");
    expect(await gate(DOOR, "+593991234568", t.d)).toBe("busy");
    expect(t.counts.get("2026-12-16:call:door:+5716011234")).toBe(4);
    expect(t.counts.get("2026-12-16:call")).toBe(3);
    const all = gates({ limits: { perDoor: 50, perCaller: 50, perDay: 1 } });
    expect(await gate(DOOR, CALLER, all.d)).toBe("open");
    expect(await gate(DOOR, "+593991234567", all.d)).toBe("busy");
  });

  it("counts a caller by a keyed hash of their number, so no counter keeps it and none can be worked back without the key", async () => {
    const t = gates();
    await gate(DOOR, CALLER, t.d);
    const keys = [...t.counts.keys()];
    expect(keys.join(" ")).not.toMatch(/573001234567|4567/);
    expect(keys.join(" ")).not.toContain(createHash("sha256").update(CALLER).digest("hex").slice(0, 16));
    const other = gates({ callerKey: "another key" });
    await gate(DOOR, CALLER, other.d);
    const callerOf = (m: Map<string, number>) => [...m.keys()].find((k) => k.includes(":caller:"));
    expect(callerOf(other.counts)).not.toBe(callerOf(t.counts));
  });

  it("refuses to count with no key, rather than with a guessable hash", async () => {
    await expect(gate(DOOR, CALLER, gates({ callerKey: "" }).d)).rejects.toThrow();
  });

  it("counts every withheld caller as one, so withholding gets no more calls in", async () => {
    const t = gates();
    expect(await gate(DOOR, "unknown", t.d)).toBe("open");
    expect(await gate(DOOR, "unknown", t.d)).toBe("open");
    expect(await gate(DOOR, "unknown", t.d)).toBe("busy");
  });
});

describe("the transcription job", () => {
  it("is named with the deployment's prefix, as its role allows", () => {
    expect(transcriptionJob("chutchut", "3f1c2a4e")).toBe("chutchut-call-3f1c2a4e");
    expect(transcriptionJob("kiff-desk", "3f1c2a4e")).toBe("kiff-desk-call-3f1c2a4e");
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

describe("callerWords: a voicemail's transcript is the caller's channel only (T22)", () => {
  // Transcribe's answer for a stereo file with channel identification: Connect's flow recording puts the flow's
  // prompts on the left channel (ch_0) and the caller on the right (ch_1).
  const item = (content: string, type = "pronunciation") => ({ type, alternatives: [{ content }] });
  const answer = (ch0: string[], ch1: string[]) => ({
    results: {
      transcripts: [{ transcript: [...ch0, ...ch1].join(" ") }],
      channel_labels: { number_of_channels: 2, channels: [
        { channel_label: "ch_0", items: ch0.map((w) => item(w)) },
        { channel_label: "ch_1", items: [...ch1.slice(0, -1).map((w) => item(w)), item(ch1[ch1.length - 1] ?? ""), item(".", "punctuation")] },
      ] },
    },
  });

  it("keeps the caller's words and none of the greeting's", () => {
    const got = callerWords(answer(["Hola", "deje", "su", "mensaje"], ["quiero", "devolver", "mi", "pedido"]));
    expect(got).toBe("quiero devolver mi pedido.");
    expect(got).not.toMatch(/mensaje|Hola/u);
  });

  it("is empty when only the flow spoke", () => {
    expect(callerWords({ results: { channel_labels: { channels: [{ channel_label: "ch_0", items: [item("Hola")] }, { channel_label: "ch_1", items: [] }] } } })).toBe("");
    expect(callerWords({ results: { channel_labels: { channels: [{ channel_label: "ch_0", items: [item("Hola")] }] } } })).toBe("");
  });

  it("never falls back to the combined transcript when the channels are missing", () => {
    expect(callerWords({ results: { transcripts: [{ transcript: "Hola deje su mensaje" }] } })).toBe("");
    expect(callerWords(undefined)).toBe("");
  });
});
