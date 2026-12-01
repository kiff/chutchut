import { describe, expect, it } from "vitest";
import { addressHeader, encodedWord, mimeOf, pngLogo } from "../src/mime.js";
import { sendReply, type Reply, type Sending } from "../src/send.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString("base64");
let n = 0;
const fixed = () => `b${++n}`;

/** A part's body: base64 lines after its headers, decoded. */
function partBody(mime: string, contentType: string): string {
  const at = mime.indexOf(`Content-Type: ${contentType}`);
  const start = mime.indexOf("\r\n\r\n", at) + 4;
  const end = mime.indexOf("\r\n--", start);
  return Buffer.from(mime.slice(start, end).replace(/\r\n/g, ""), "base64").toString("utf8");
}

describe("an HTML mail as MIME", () => {
  const mail = { from: "KIFF support <kiff-support@tafs.kiff.dev>", to: "lea@customer.example", subject: "Re: Plans", text: "Hello.\nDone.",
    html: "<p>Hello.<br>Done.</p>", headers: [{ Name: "In-Reply-To", Value: "<m1@x>" }, { Name: "Auto-Submitted", Value: "auto-replied" }] };
  it("puts the plain text first, then the HTML, then the logo as a part named logo, with the headers kept", () => {
    n = 0;
    const m = mimeOf({ ...mail, logo: PNG }, fixed).toString("utf8");
    expect(m.split("\r\n\r\n")[0]).toBe(["From: \"KIFF support\" <kiff-support@tafs.kiff.dev>", "To: lea@customer.example", "Subject: Re: Plans", "MIME-Version: 1.0",
      "In-Reply-To: <m1@x>", "Auto-Submitted: auto-replied", 'Content-Type: multipart/related; boundary="rel_b2"; type="multipart/alternative"'].join("\r\n"));
    expect(m.indexOf("text/plain")).toBeLessThan(m.indexOf("text/html"));
    expect(m.indexOf("text/html")).toBeLessThan(m.indexOf("image/png"));
    expect(partBody(m, "text/plain; charset=utf-8")).toBe("Hello.\nDone.");
    expect(partBody(m, "text/html; charset=utf-8")).toBe("<p>Hello.<br>Done.</p>");
    expect(m).toContain("Content-ID: <logo>");
    expect(m).not.toMatch(/[^\r]\n/);
  });
  it("leaves the logo out when there's none, and never lets a header or a text start a new header", () => {
    const m = mimeOf(mail).toString("utf8");
    expect(m).not.toContain("multipart/related");
    expect(() => mimeOf({ ...mail, subject: "x\r\nBcc: evil@example.test" })).toThrow();
    expect(() => mimeOf({ ...mail, headers: [{ Name: "X", Value: "a\nBcc: b" }] })).toThrow();
    // The taf's words are base64: a line "--boundary" or "Bcc:" in them is text, never structure.
    const tricky = mimeOf({ ...mail, text: "\r\n\r\nBcc: evil@example.test\r\n--alt_x--" }).toString("utf8");
    expect(tricky).not.toContain("Bcc: evil");
  });
  it("writes a subject and a name outside ASCII as encoded words", () => {
    expect(encodedWord("Réponse")).toBe(`=?UTF-8?B?${Buffer.from("Réponse").toString("base64")}?=`);
    expect(addressHeader("Équipe KIFF <a@b.example>")).toBe(`=?UTF-8?B?${Buffer.from("Équipe KIFF").toString("base64")}?= <a@b.example>`);
    expect(addressHeader("a@b.example")).toBe("a@b.example");
  });
  it("takes a logo only as a PNG, and only beside HTML", async () => {
    expect(pngLogo(PNG)).toBe(true);
    expect(pngLogo(Buffer.from("<svg/>").toString("base64"))).toBe(false);
    const sent: unknown[] = [];
    const s = { async thread() { return { messageId: "m1", from: "lea@customer.example", recipient: "support@kiff.test" }; },
      async item() { return { state: "clean", purgeAt: "2099-01-01T00:00:00Z" }; }, async claim() { return "new" as const; }, async done() {},
      async bump() { return 1; }, async transport(r: unknown) { sent.push(r); }, perDay: 9, accountPerDay: 9, noticesPerDay: 9, noticesPerRecipient: 9,
      outboundPerDay: 9, outboundAllPerDay: 9, outboundPerRecipient: 9, entries: ["kiff.test"], now: () => new Date("2026-12-01T12:00:00Z") } as unknown as Sending;
    const r: Reply = { from: "support@kiff.test", to: ["lea@customer.example"], subject: "Re: x", text: "Done.", inReplyTo: "<m1@x>", idempotencyKey: "run-1:reply" };
    expect(await sendReply({ ...r, logo: PNG }, s)).toMatchObject({ status: 400 });
    expect(await sendReply({ ...r, html: "<p>Done.</p>", logo: Buffer.from("<svg/>").toString("base64") }, s)).toMatchObject({ status: 400 });
    expect(await sendReply({ ...r, html: "<p>Done.</p>", logo: PNG }, s)).toMatchObject({ status: 200 });
    expect(sent).toEqual([expect.objectContaining({ html: "<p>Done.</p>", logo: PNG, text: "Done." })]);
    expect(await sendReply({ ...r, idempotencyKey: "door-owner:1", notice: true, html: "<p>N</p>" }, s)).toMatchObject({ status: 200 });
    expect(sent.at(-1)).toMatchObject({ html: "<p>N</p>" });
  });
});
