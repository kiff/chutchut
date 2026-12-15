import { type ConnectClient, ListPhoneNumbersV2Command } from "@aws-sdk/client-connect";

/** The numbers claimed on the instance: the doors. A number tafs cloud released is no longer one. */
export async function claimed(connect: ConnectClient, instance: string): Promise<ReadonlySet<string>> {
  const out = new Set<string>();
  let token: string | undefined;
  do {
    const page = await connect.send(new ListPhoneNumbersV2Command({ TargetArn: instance, NextToken: token }));
    for (const n of page.ListPhoneNumbersSummaryList ?? []) if (n.PhoneNumber) out.add(n.PhoneNumber);
    token = page.NextToken;
  } while (token);
  return out;
}
