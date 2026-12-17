import { describe, expect, it } from "vitest";
import { liveOf } from "../src/live.js";

describe("a phone door's live words", () => {
  const body = { opening: "  You're speaking with an AI assistant  for Acme. ", instructions: "Take the request and pass it on.", purpose: " Bookings  for the shop. ", language: "en-US" };
  it("are kept as written, on one line, in a voice's language", () => {
    expect(liveOf("+5716011234", body)).toEqual({ opening: "You're speaking with an AI assistant for Acme.", instructions: "Take the request and pass it on.", purpose: "Bookings for the shop.", language: "en-US" });
  });
  it("are refused for a number that isn't one, markup, an empty or too long line, or another language", () => {
    expect(liveOf("5716011234", body)).toBe("not a phone number");
    expect(liveOf("+5716011234", { ...body, opening: "<speak>Hi</speak>" })).toBe("the opening carries no markup");
    expect(liveOf("+5716011234", { ...body, instructions: "a & b" })).toBe("the instructions carry no markup");
    expect(liveOf("+5716011234", { ...body, opening: "" })).toMatch(/the opening: 1 to/);
    expect(liveOf("+5716011234", { ...body, instructions: "x".repeat(2001) })).toMatch(/the instructions: 1 to/);
    expect(liveOf("+5716011234", { ...body, purpose: "" })).toMatch(/the purpose: 1 to/);
    expect(liveOf("+5716011234", { ...body, purpose: "x".repeat(301) })).toMatch(/the purpose: 1 to/);
    expect(liveOf("+5716011234", { ...body, purpose: "<b>" })).toBe("the purpose carries no markup");
    expect(liveOf("+5716011234", { ...body, language: "en" })).toMatch(/the language is one of/);
    expect(liveOf("+5716011234", null)).toMatch(/the opening/);
  });
});
