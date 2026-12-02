import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

// A secret from SSM Parameter Store (SecureString): never in the code, the repo or the function's settings, which
// name only the parameter. Kept for 5 minutes, so a rotated value is used within minutes, not at the next cold start.
const KEEP_MS = 5 * 60_000;
const cache = new Map<string, { value: string; until: number }>();

export async function secret(region: string, name: string, now: () => number = Date.now): Promise<string> {
  const known = cache.get(name);
  if (known !== undefined && now() < known.until) return known.value;
  const out = await new SSMClient({ region }).send(new GetParameterCommand({ Name: name, WithDecryption: true }));
  const value = out.Parameter?.Value;
  if (value === undefined || value === "") throw new Error(`${name} is empty`);
  cache.set(name, { value, until: now() + KEEP_MS });
  return value;
}
