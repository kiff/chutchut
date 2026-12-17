import { describe, expect, it } from "vitest";
import type { Filed } from "../src/call.js";
import { type LiveDeps, type LogEvent, liveCall, liveTurns } from "../src/livecall.js";
import { callJson } from "../src/provider.js";

const DOOR = "+15551230000";
const CALLER = "+15557654567";
const ID = "c0ffee00-1111-2222-3333-444455556666";
const NOW = new Date("2026-12-17T10:00:00Z");

// One Lex V2 conversation-log record (text), as the bot writes it per turn.
const rec = (at: number, input: string, said: string[], over: Record<string, unknown> = {}): LogEvent => ({
  timestamp: at,
  message: JSON.stringify({ sessionId: ID, inputMode: "Speech", inputTranscript: input, messages: said.map((content) => ({ content, contentType: "PlainText" })), ...over }),
});

function deps(events: LogEvent[], over: Partial<LiveDeps> = {}) {
  const filed: Filed[] = [];
  const told: string[] = [];
  const marks = new Map<string, "filed" | "told">();
  const d: LiveDeps = {
    doors: async () => new Set([DOOR]),
    logs: async () => events,
    lastTry: false,
    filed: async (id) => marks.get(id) ?? "none",
    file: async (f) => { if (marks.has(f.callId)) return false; filed.push(f); marks.set(f.callId, "filed"); return true; },
    notify: async (id) => { told.push(id); },
    markTold: async (id) => { marks.set(id, "told"); },
    now: () => NOW,
    ...over,
  };
  return { d, filed, told, marks };
}

describe("a live call's turns", () => {
  it("are the call's caller and bot words, oldest first, whatever order the log gives", () => {
    const turns = liveTurns([rec(3, "Tomorrow at ten.", ["I've passed that on."]), rec(1, "", ["Hi, how can I help?"]), rec(2, "I need  a  booking.", ["For when?"])], ID);
    expect(turns).toEqual([
      { who: "assistant", text: "Hi, how can I help?" },
      { who: "caller", text: "I need a booking." },
      { who: "assistant", text: "For when?" },
      { who: "caller", text: "Tomorrow at ten." },
      { who: "assistant", text: "I've passed that on." },
    ]);
  });

  it("take another call's records, or ones that aren't JSON, as none, and match the contact in the session attributes too", () => {
    const other = rec(1, "Someone else's call.", [], { sessionId: "another" });
    const byAttr = rec(2, "Mine, by attribute.", [], { sessionId: "lex-own", sessionState: { sessionAttributes: { contact_id: ID } } });
    expect(liveTurns([other, { timestamp: 3, message: "not json" }, byAttr], ID)).toEqual([{ who: "caller", text: "Mine, by attribute." }]);
  });
});

describe("a live call", () => {
  it("is filed with the caller's words alone as its transcript, the turns kept apart, and told by its id", async () => {
    const t = deps([rec(1, "", ["Hi, how can I help?"]), rec(2, "Please call me back.", ["I'll pass that on."])]);
    expect(await liveCall({ contactId: ID, door: DOOR, caller: CALLER, seconds: 61 }, t.d)).toBe("told");
    expect(t.filed).toHaveLength(1);
    expect(t.filed[0]).toMatchObject({ callId: ID, door: DOOR, caller: CALLER, last4: "4567", seconds: 61, heard: true, transcript: "Please call me back.", mode: "live" });
    expect(t.filed[0]!.transcript).not.toContain("pass that on");
    expect(t.filed[0]!.turns).toHaveLength(3);
    expect(t.told).toEqual([ID]);
  });

  it("whose log has no turn yet is tried again, and on its last try is filed unheard, so a person calls back", async () => {
    await expect(liveCall({ contactId: ID, door: DOOR, caller: CALLER, seconds: 5 }, deps([]).d)).rejects.toThrow(/no turn yet/);
    const t = deps([], { lastTry: true });
    expect(await liveCall({ contactId: ID, door: DOOR, caller: CALLER, seconds: 5 }, t.d)).toBe("told");
    expect(t.filed[0]).toMatchObject({ heard: false, transcript: "", turns: [] });
  });

  it("to a number that is no door files nothing, and a call told before is not told again", async () => {
    const none = deps([rec(1, "Hello?", [])], { doors: async () => new Set() });
    expect(await liveCall({ contactId: ID, door: DOOR, caller: CALLER, seconds: 5 }, none.d)).toBe("no door");
    expect(none.filed).toEqual([]);
    const t = deps([rec(1, "Hello?", [])]);
    await liveCall({ contactId: ID, door: DOOR, caller: CALLER, seconds: 5 }, t.d);
    expect(await liveCall({ contactId: ID, door: DOOR, caller: CALLER, seconds: 5 }, t.d)).toBe("filed before");
    expect(t.told).toEqual([ID]);
  });

  it("is read by tafs cloud with its mode and turns, still with the caller's last 4 alone", () => {
    const at = new Date("2026-12-17T10:00:00Z");
    const item = {
      pk: { S: `call#${ID}` }, callId: { S: ID }, door: { S: DOOR }, last4: { S: "4567" }, at: { S: at.toISOString() }, seconds: { N: "61" },
      heard: { BOOL: true }, transcript: { S: "Please call me back." }, mode: { S: "live" },
      turns: { S: JSON.stringify([{ who: "assistant", text: "Hi." }, { who: "caller", text: "Please call me back." }, { who: "x", text: "dropped" }]) },
      purgeAt: { S: "2027-01-16T10:00:00Z" },
    };
    const out = callJson(item, at)!;
    expect(out).toMatchObject({ mode: "live", transcript: "Please call me back.", caller_last4: "4567" });
    expect(out.turns).toEqual([{ who: "assistant", text: "Hi." }, { who: "caller", text: "Please call me back." }]);
    expect(JSON.stringify(out)).not.toContain(CALLER);
    const { mode: _m, turns: _t, ...voicemail } = item;
    expect(callJson(voicemail, at)).not.toHaveProperty("turns");
  });
});
