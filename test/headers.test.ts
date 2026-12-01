import { describe, expect, it } from "vitest";
import { sentHeaders } from "../src/send.js";

// RFC 3834: every mail this provider sends says a machine sent it, so an autoresponder (or a door, which knocks on any
// Auto-Submitted other than "no") never answers it, and two machines never write to each other.
describe("the headers a sent mail carries", () => {
  it("threads a reply under its message and says it was sent automatically", () => {
    expect(sentHeaders({ inReplyTo: "<m1@example.test>", references: "<m0@example.test> <m1@example.test>" })).toEqual([
      { Name: "In-Reply-To", Value: "<m1@example.test>" },
      { Name: "References", Value: "<m0@example.test> <m1@example.test>" },
      { Name: "Auto-Submitted", Value: "auto-replied" },
    ]);
  });
  it("says a notice or an outbound mail that answers nothing was generated automatically, with no thread", () => {
    expect(sentHeaders({ inReplyTo: "", references: "" })).toEqual([{ Name: "Auto-Submitted", Value: "auto-generated" }]);
  });
});
