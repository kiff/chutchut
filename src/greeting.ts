/**
 * A phone door's own greeting: what the flow says to a caller before it records, in the words and language tafs cloud
 * set for the door's taf. tafs cloud writes it (`PUT /phone/greetings/{number}`) and clears it (`DELETE`); the gate
 * hands it to the flow with its "open". A door with none, or a greeting that can't be read in time, gets the instance's
 * own greeting, so a call is never lost to it.
 *
 * - The words are said as written: no speech markup reaches the voice, so nothing in them can pause, mute or change it.
 * - One line, at most 1,000 characters: what the flow says before the tone.
 * - Only a language Connect's voices speak, as the flow sets its voice from it.
 * - tafs cloud writes the whole greeting, the line saying an AI answers and how the call is kept included: this keeps
 *   and says it, never adds to it.
 * - With it, the door's own busy line, said in place of recording on a day past the door's limits: the instance's
 *   names KIFF's own desk, which is wrong for a business's door.
 */
export interface Greeting {
  text: string;
  busy: string;
  language: string;
}

/** The languages the flow's voices speak (Amazon Polly's), as the flow's Set voice takes them. */
export const GREETING_LANGUAGES = ["es-US", "es-MX", "es-ES", "en-US", "en-GB", "fr-FR", "fr-CA", "pt-BR", "de-DE", "it-IT"] as const;

const E164 = /^\+[1-9][0-9]{6,14}$/;
const MAX = 1000;

/** The greeting tafs cloud asked for, or why it can't be kept. */
export function greetingOf(number: string, body: unknown): Greeting | string {
  if (!E164.test(number)) return "not a phone number";
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const text = typeof b.text === "string" ? b.text.replace(/\s+/g, " ").trim() : "";
  if (text === "" || text.length > MAX) return `the greeting's words: 1 to ${MAX} characters`;
  // Connect reads text with <, > or & as speech markup in places: none of it is ever passed on.
  if (/[<>&]/.test(text)) return "the greeting's words carry no markup";
  const busy = typeof b.busy === "string" ? b.busy.replace(/\s+/g, " ").trim() : "";
  if (busy === "" || busy.length > MAX) return `the busy line's words: 1 to ${MAX} characters`;
  if (/[<>&]/.test(busy)) return "the busy line's words carry no markup";
  const language = typeof b.language === "string" ? b.language : "";
  if (!(GREETING_LANGUAGES as readonly string[]).includes(language)) return `the greeting's language is one of ${GREETING_LANGUAGES.join(", ")}`;
  return { text, busy, language };
}

/**
 * What the gate answers the flow: Connect takes a flat map of strings. An open line carries the door's greeting, a busy
 * one its busy line, each with the language for the flow's voice; a number that's no door carries neither.
 */
export function gateAnswer(took: "open" | "busy" | "no door", greeting: Greeting | undefined, live?: import("./live.js").Live): Record<string, string> {
  // An open line whose door answers live: the flow's live branch, told only the door's words. Its greeting stays, for the
  // voicemail the flow falls back to. A busy line or no door is never live.
  const lively: Record<string, string> = took === "open" && live !== undefined
    ? { mode: "live", opening: live.opening, instructions: live.instructions, purpose: live.purpose, live_language: live.language } : {};
  if (took === "no door" || greeting === undefined) return { gate: took, ...lively };
  if (took === "busy") return { gate: took, busy: greeting.busy, language: greeting.language };
  return { gate: took, greeting: greeting.text, language: greeting.language, ...lively };
}
