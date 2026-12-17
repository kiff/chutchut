/**
 * A phone door's live words: what the flow's voice AI is told when the door answers live, set by tafs cloud for the
 * door's taf (`PUT /phone/live/{number}`) and cleared (`DELETE`), kept beside its greeting. The gate hands them to the
 * flow with its "open"; with none, the door takes voicemail as built.
 *
 * - `opening`: what the caller hears first, tafs cloud's own line that they're talking with an AI assistant and how the
 *   call is kept. Said as written: one line, at most 1,000 characters, no speech markup.
 * - `instructions`: the bot's rules for this door, tafs cloud's alone (take the request, never promise, price or take a
 *   payment, offer the voicemail). At most 2,000 characters, one line, no markup.
 * - `purpose`: what the door is for, in the owner's words as tafs cloud checked them, at most 300 characters, one line,
 *   no markup. The bot's prompts read it beside the instructions; it never widens them.
 * - `language`: one Connect's voices speak, as the greeting's.
 * - This keeps and hands them on as written, never adds to them. A caller's words never reach them.
 */
import { GREETING_LANGUAGES } from "./greeting.js";

export interface Live {
  opening: string;
  instructions: string;
  purpose: string;
  language: string;
}

const E164 = /^\+[1-9][0-9]{6,14}$/;
const OPENING = 1000;
const INSTRUCTIONS = 2000;
const PURPOSE = 300;
const line = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

/** The live words tafs cloud asked for, or why they can't be kept. */
export function liveOf(number: string, body: unknown): Live | string {
  if (!E164.test(number)) return "not a phone number";
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const opening = line(b.opening);
  if (opening === "" || opening.length > OPENING) return `the opening: 1 to ${OPENING} characters`;
  if (/[<>&]/.test(opening)) return "the opening carries no markup";
  const instructions = line(b.instructions);
  if (instructions === "" || instructions.length > INSTRUCTIONS) return `the instructions: 1 to ${INSTRUCTIONS} characters`;
  if (/[<>&]/.test(instructions)) return "the instructions carry no markup";
  const purpose = line(b.purpose);
  if (purpose === "" || purpose.length > PURPOSE) return `the purpose: 1 to ${PURPOSE} characters`;
  if (/[<>&]/.test(purpose)) return "the purpose carries no markup";
  const language = typeof b.language === "string" ? b.language : "";
  if (!(GREETING_LANGUAGES as readonly string[]).includes(language)) return `the language is one of ${GREETING_LANGUAGES.join(", ")}`;
  return { opening, instructions, purpose, language };
}
