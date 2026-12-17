import { GetItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { describe, expect, it } from "vitest";
import { greetings } from "../src/dynamo.js";
import { GREETING_LANGUAGES, type Greeting, gateAnswer, greetingOf } from "../src/greeting.js";

const DOOR = "+5716011234";
const BUSY = "La línea de Acme no puede recibir más mensajes hoy. Vuelva a llamar mañana.";

describe("a door's own greeting, as tafs cloud sets it", () => {
  it("takes a greeting's words and the language they're said in", () => {
    expect(greetingOf(DOOR, { text: "Gracias por llamar a la mesa de ayuda.", busy: BUSY, language: "es-US" }))
      .toEqual({ text: "Gracias por llamar a la mesa de ayuda.", busy: BUSY, language: "es-US" });
  });

  it("refuses a number that isn't one, words that are empty or too long, and a language the flow can't say", () => {
    expect(greetingOf("5716011234", { text: "Hola", language: "es-US", busy: BUSY })).toMatch(/number/);
    expect(greetingOf(DOOR, { text: "  ", language: "es-US", busy: BUSY })).toMatch(/words/);
    expect(greetingOf(DOOR, { text: "a".repeat(1001), language: "es-US", busy: BUSY })).toMatch(/words/);
    expect(greetingOf(DOOR, { text: "Hola", language: "es-CO", busy: BUSY })).toMatch(/language/);
    expect(greetingOf(DOOR, { text: "Hola", busy: BUSY })).toMatch(/language/);
    expect(greetingOf(DOOR, null)).toMatch(/words/);
  });

  it("takes the door's busy line with it, and refuses a greeting without one, too long, or with markup", () => {
    expect(greetingOf(DOOR, { text: "Hola", language: "es-US" })).toMatch(/busy/);
    expect(greetingOf(DOOR, { text: "Hola", busy: "a".repeat(1001), language: "es-US" })).toMatch(/busy/);
    expect(greetingOf(DOOR, { text: "Hola", busy: "Mañana <break/>", language: "es-US" })).toMatch(/markup/);
  });

  it("never passes markup to the voice: the words are said as written, never read as speech markup", () => {
    expect(greetingOf(DOOR, { text: "Hola <break time=\"9s\"/> adiós", language: "es-US", busy: BUSY })).toMatch(/markup/);
    expect(greetingOf(DOOR, { text: "Hola & adiós", language: "es-US", busy: BUSY })).toMatch(/markup/);
  });

  it("keeps it on one line, the way the flow says it", () => {
    expect(greetingOf(DOOR, { text: "Hola.\n\nGracias  por llamar.", busy: BUSY, language: "es-US" }))
      .toEqual({ text: "Hola. Gracias por llamar.", busy: BUSY, language: "es-US" });
  });

  it("says only languages Connect's voices speak", () => {
    expect(GREETING_LANGUAGES).toContain("es-US");
    expect(GREETING_LANGUAGES).toContain("en-US");
    for (const l of GREETING_LANGUAGES) expect(l).toMatch(/^[a-z]{2}-[A-Z]{2}$/);
  });
});

describe("the gate's answer to the flow", () => {
  const g: Greeting = { text: "Gracias por llamar.", busy: BUSY, language: "es-US" };

  it("carries the door's greeting when the line is open, and its busy line when it's busy", () => {
    expect(gateAnswer("open", g)).toEqual({ gate: "open", greeting: "Gracias por llamar.", language: "es-US" });
    expect(gateAnswer("busy", g)).toEqual({ gate: "busy", busy: BUSY, language: "es-US" });
    expect(gateAnswer("busy", undefined)).toEqual({ gate: "busy" });
    expect(gateAnswer("no door", g)).toEqual({ gate: "no door" });
  });

  it("leaves the greeting out when the door has none, so the flow says the instance's own", () => {
    expect(gateAnswer("open", undefined)).toEqual({ gate: "open" });
  });
});

describe("the greeting's record", () => {
  /** DynamoDB, as far as the greeting's three calls go: UpdateItem's SET and REMOVE, and GetItem. */
  function fake() {
    const items = new Map<string, Record<string, { S: string }>>();
    const sent: unknown[] = [];
    return {
      items, sent,
      async send(command: unknown): Promise<any> {
        sent.push(command);
        if (command instanceof GetItemCommand) return { Item: items.get(command.input.Key!.pk!.S!) };
        if (command instanceof UpdateItemCommand) {
          const pk = command.input.Key!.pk!.S!;
          if (command.input.UpdateExpression!.startsWith("SET")) {
            const v = command.input.ExpressionAttributeValues!;
            items.set(pk, { pk: { S: pk }, text: { S: v[":t"]!.S! }, busy: { S: v[":b"]!.S! }, language: { S: v[":l"]!.S! } });
          } else items.set(pk, { pk: { S: pk } });
          return {};
        }
        throw new Error(`not expected: ${command?.constructor.name}`);
      },
    };
  }

  it("is set, read and cleared by the door's number alone, with UpdateItem and GetItem only, as the two roles allow", async () => {
    const db = fake();
    const g = greetings(db, "t");
    expect(await g.get(DOOR)).toBeUndefined();
    await g.set(DOOR, { text: "Gracias por llamar.", busy: BUSY, language: "es-US" });
    expect(await g.get(DOOR)).toEqual({ text: "Gracias por llamar.", busy: BUSY, language: "es-US" });
    expect([...db.items.keys()]).toEqual(["greeting#+5716011234"]);
    await g.clear(DOOR);
    expect(await g.get(DOOR)).toBeUndefined();
    expect(db.sent.every((c) => c instanceof GetItemCommand || c instanceof UpdateItemCommand)).toBe(true);
  });
});

// A door that answers live (live.ts): an open line hands the flow its live words beside the greeting, which stays for
// the voicemail fallback; a busy line or no door is never live.
describe("the gate's answer for a live door", () => {
  const g = { text: "Gracias por llamar.", busy: "Ocupado.", language: "es-US" };
  const live = { opening: "Habla con un asistente de IA.", instructions: "Take the request and pass it on.", purpose: "Bookings for the shop.", language: "es-US" };
  it("carries the live words on an open line, the greeting kept, and never on a busy one", () => {
    expect(gateAnswer("open", g, live)).toEqual({ gate: "open", greeting: "Gracias por llamar.", language: "es-US",
      mode: "live", opening: "Habla con un asistente de IA.", instructions: "Take the request and pass it on.", purpose: "Bookings for the shop.", live_language: "es-US" });
    expect(gateAnswer("busy", g, live)).toEqual({ gate: "busy", busy: "Ocupado.", language: "es-US" });
    expect(gateAnswer("no door", undefined, live)).toEqual({ gate: "no door" });
    expect(gateAnswer("open", g)).toEqual({ gate: "open", greeting: "Gracias por llamar.", language: "es-US" });
  });
});
