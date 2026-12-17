# chutchut

An inbox for AI agents, on your own domain. Mail arrives at a door: a paired sender goes to an agent, anyone else knocks and waits for you, what goes out is checked for who it goes to and how often, and everything leaves a record.

Licence: [FSL-1.1-ALv2](LICENSE.md), source-available, not open source.

## What runs today

chutchut runs on AWS, in one region (eu-west-1 by default), and receives mail for the addresses or domains you name.

- **Every message is checked before anything reads it.** SES's spam and virus verdicts refuse a message outright, and GuardDuty scans each raw message for malware. A message's body and attachments are read only once its scan says it's clean; until then it waits, and a message still waiting after three days is raised in a daily alert.
- **A paired sender's clean mail is kept** for you, outside the 30-day lifecycle that removes every raw message.
- **Anyone else knocks.** A knock is kept 30 days, listed by its sender and time (never its text), and never sent to an AI unless you hand it to an agent.
- **Limits per day**: how much mail arrives, how many knocks per sender, per domain and in all, and how many replies, notices and outbound mails go out, each with a default you can change.
- **Nothing in a message is ever followed as an instruction**, by the code or by an agent.

It runs in one of two modes (`CHUTCHUT_MODE`):

- **`inbox`** (the default): mail is received, scanned and filed as above.
- **`tafs`**: chutchut is tafs cloud's mail provider. tafs is told of each clean message by a signed webhook, reads it with its own key, and asks chutchut to send. Every send goes to one address, from one of the addresses chutchut receives for, once per idempotency key, and under its own day's caps:
  - **a reply** goes out only if it answers a message that reached chutchut, was cleared by its scan and is still within its 30 days, and only to the address that message came from;
  - **a notice** is tafs's own mail that answers no message, such as the copy of an answer to the account's owner;
  - **an outbound mail** is a door's own send, to an address its owner allowed, exactly as tafs names it.

## The phone door

A number on an Amazon Connect instance (us-east-1) is a door too, with the mail door's rules:

- **Before anything is recorded,** the instance's flow asks the gate: a number that is no door answers nothing, and past a day's limits (per caller, per door and in all) the flow says the line is busy and takes no message. A caller is counted by a keyed hash of their number (its key in SSM, as the webhook's secret is), so no counter keeps it.
- **A door's own greeting:** tafs cloud sets it for the door's taf (`PUT /phone/greetings/{number}`, with the read key; `DELETE` clears it): its words, on one line with no markup, and a language Connect's voices speak. With an open line the gate hands it to the flow, which says it before the tone; a door with none, or one not read within a second, gets the instance's own.
- **A live call (being built):** tafs cloud sets a door's live words (`PUT /phone/live/{number}`, with the read key; `DELETE` clears them): the opening the caller hears, the voice AI's rules for that door, what the door is for, and the language. On an open line the gate hands them to the flow beside the greeting (`mode: live`), and the flow's live branch answers with them; the greeting stays, for the voicemail it falls back to. A busy line is never live, and live words that can't be read within a second are left out: the door takes voicemail.
- **A voicemail** of at most 3 minutes is the flow's own recording. It's transcribed (Amazon Transcribe, us-east-1) by channel, and only the caller's channel is kept, so the call's own prompts never reach the transcript. Then its audio is deleted, whatever happens. The bucket deletes anything left after a day.
- **Only the transcript and the call's record cross** to chutchut's home region (eu-west-1), filed once by the call's id, and tafs cloud is told by the call's id alone, signed as the mail door's webhook is. tafs cloud reads it (`GET /calls/{id}`, with the read key) with the caller's last 4 digits only: the full number stays in chutchut, for a person's call back.

## Running it

1. `npm ci`, then `npm test` and `npm run build` (Node 22).
2. `deploy/aws.sh up` with the settings it needs. **Every setting is described at the top of [deploy/aws.sh](deploy/aws.sh)**: the bucket, the addresses it receives for, the paired senders, the mode, and in `tafs` mode the webhook and the two parameters its secrets live in, which their owner puts there, never this script or this repository. The daily limits are read from `CHUTCHUT_*_PER_*` settings, described in [src/config.ts](src/config.ts).
3. `deploy/aws.sh policies` prints every policy it would set, without calling AWS. `deploy/aws.sh down` takes it back down, and keeps the bucket and the table, which hold mail.

4. For the phone door, `deploy/call.sh up` beside the Connect instance. Its settings are described at the top of [deploy/call.sh](deploy/call.sh); `deploy/call.sh check` runs its checks without calling AWS, and `deploy/call.sh policies` prints its policies. It refuses an instance that already records calls to another bucket.

`deploy/aws.sh` is idempotent: a rerun brings each piece back to what the file says. It never prints an account id or an ARN, and it removes nothing on `up`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md), and [changes/README.md](changes/README.md) for the changelog entry each pull request adds.
