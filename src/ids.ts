/**
 * SES's id for a message it received, which also names the message's object under in/: lowercase letters and digits.
 * Nothing else under in/ is a message. SES's own AMAZON_SES_SETUP_NOTIFICATION, written there whenever a receipt
 * rule's S3 action is set up (a deploy), is the one known case. So a name that isn't this shape is never filed, read,
 * changed or told to tafs: the webhook, the reader and the signed webhook to tafs all check it. The shape is also
 * within what tafs cloud's email door takes (letters, digits and dashes, up to 100), so tafs never gets an id it
 * refuses. The length isn't held to SES's usual 40: it's documented nowhere, and a wrong guess would drop real mail.
 */
export function isMessageId(id: string): boolean {
  return /^[a-z0-9]{1,100}$/.test(id);
}

/** A name's shape for a log: its length and the kinds of characters in it, never the name itself. */
export function idShape(name: string): string {
  const kinds = [
    [/[a-z]/, "lower"], [/[A-Z]/, "upper"], [/[0-9]/, "digit"], [/-/, "dash"], [/_/, "underscore"], [/\./, "dot"],
    [/[^A-Za-z0-9._-]/, "other"],
  ] as const;
  return `${name.length} chars: ${kinds.filter(([re]) => re.test(name)).map(([, k]) => k).join(", ") || "none"}`;
}
