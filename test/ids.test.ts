import { describe, expect, it } from "vitest";
import { idShape, isMessageId } from "../src/ids.js";

describe("message ids", () => {
  it("are SES's shape: lowercase letters and digits, up to 100", () => {
    for (const id of ["0bv2qg7o5d6hpcm1dlsvbfkcc4jvtke4c0e9uu01", "m1", "a".repeat(100)]) expect(isMessageId(id)).toBe(true);
    for (const id of ["AMAZON_SES_SETUP_NOTIFICATION", "", "a".repeat(101), "M1", "m-1", "m.1", "m/1", "m 1", "é1"]) expect(isMessageId(id)).toBe(false);
  });

  it("are within what tafs's email door takes", () => {
    const door = /^[A-Za-z0-9-]{1,100}$/;
    for (const id of ["0bv2qg7o5d6hpcm1dlsvbfkcc4jvtke4c0e9uu01", "a".repeat(100)]) expect(isMessageId(id) && door.test(id)).toBe(true);
  });

  it("are logged by shape only, never the name", () => {
    expect(idShape("AMAZON_SES_SETUP_NOTIFICATION")).toBe("29 chars: upper, underscore");
    expect(idShape("m1.eml")).toBe("6 chars: lower, digit, dot");
    expect(idShape("a+b")).toBe("3 chars: lower, other");
  });
});
