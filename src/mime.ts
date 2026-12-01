/**
 * A mail with an HTML part, as raw MIME for SES (`Content.Raw`): tafs's branded mail (its brand kit's layout). The plain
 * text comes first (`multipart/alternative`), so a client that reads text reads the same words; the logo, when there is
 * one, is a part of the mail (`multipart/related`, `Content-ID: <logo>`), never a URL. Every part is base64, so no line
 * of the taf's words can end a part or start a header; the subject and a display name outside ASCII are RFC 2047 words.
 */
import { randomBytes } from "node:crypto";

export interface MimeMail {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  /** A PNG, base64. */
  logo?: string;
  headers: Array<{ Name: string; Value: string }>;
}

/** A header value outside printable ASCII as an RFC 2047 encoded word (UTF-8, base64); plain ASCII as it is. */
export function encodedWord(s: string): string {
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;
}

/** An address with a display name ("Name <a@b>"), its name encoded when it isn't plain ASCII. */
export function addressHeader(a: string): string {
  const m = /^(.*?)\s*<([^<>\s]+)>$/.exec(a.trim());
  if (!m || !m[1]) return a.trim();
  const name = m[1].replace(/^"|"$/g, "");
  return /^[\x20-\x7e]*$/.test(name) ? `"${name.replace(/["\\]/g, "")}" <${m[2]}>` : `${encodedWord(name)} <${m[2]}>`;
}

/** Base64 in lines of 76, as MIME wants. */
function b64(data: Buffer): string {
  return (data.toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");
}

/** The mail as MIME, CRLF line ends. `boundary` is for tests; otherwise random, so no text can guess it. */
export function mimeOf(m: MimeMail, boundary: () => string = () => randomBytes(12).toString("hex")): Buffer {
  for (const h of m.headers) if (/[\r\n]/.test(h.Name + h.Value)) throw new Error("a header with a line break");
  if (/[\r\n]/.test(m.from + m.to + m.subject)) throw new Error("a header with a line break");
  const alt = `alt_${boundary()}`;
  const rel = `rel_${boundary()}`;
  const head = [
    `From: ${addressHeader(m.from)}`, `To: ${m.to}`, `Subject: ${encodedWord(m.subject)}`, "MIME-Version: 1.0",
    ...m.headers.map((h) => `${h.Name}: ${h.Value}`),
  ];
  const alternative = [
    `Content-Type: multipart/alternative; boundary="${alt}"`, "",
    `--${alt}`, "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", b64(Buffer.from(m.text, "utf8")),
    `--${alt}`, "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: base64", "", b64(Buffer.from(m.html, "utf8")),
    `--${alt}--`,
  ];
  const body = m.logo
    ? [`Content-Type: multipart/related; boundary="${rel}"; type="multipart/alternative"`, "",
      `--${rel}`, ...alternative,
      `--${rel}`, "Content-Type: image/png", "Content-Transfer-Encoding: base64", "Content-ID: <logo>", 'Content-Disposition: inline; filename="logo.png"', "", b64(Buffer.from(m.logo, "base64")),
      `--${rel}--`, ""]
    : [...alternative, ""];
  return Buffer.from([...head, ...body].join("\r\n"), "utf8");
}

/** Whether base64 is a PNG of at most `max` bytes: the only image a mail here carries. */
export function pngLogo(data: string, max = 300 * 1024): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return false;
  const b = Buffer.from(data, "base64");
  return b.length <= max && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
}
