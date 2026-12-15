// The functions' bundles (deploy/aws.sh deploys dist/*.mjs). One place for the options, so the test that loads a built
// bundle (test/bundle.test.ts) builds exactly what's deployed.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { build } from "esbuild";

// An ES module bundle has no `require`, but some of mailparser's dependencies call require("stream") as CommonJS:
// without one, every function that parses mail crashed at load ("Dynamic require of "stream" is not supported").
export const banner = { js: "import { createRequire as __chutchutRequire } from 'node:module'; const require = __chutchutRequire(import.meta.url);" };

export const options = {
  bundle: true, platform: "node", target: "node22", format: "esm", outExtension: { ".js": ".mjs" },
  external: ["@aws-sdk/*"], sourcemap: true, banner,
};

export const entries = ["src/lambda/webhook.ts", "src/lambda/reader.ts", "src/lambda/stale.ts", "src/lambda/provider.ts", "src/lambda/call.ts", "src/lambda/gate.ts"];

// Run as `npm run build`; imported by the test, it builds nothing.
if (process.argv[1] && process.argv[1].endsWith("build.mjs")) {
  await build({ ...options, entryPoints: entries, outdir: "dist" });
  writeFileSync("dist/BUILD", `${builtFrom()}\n`);
}

// The commit the bundles were built from (dist/BUILD), which deploy/aws.sh checks against the checkout before `up`:
// "-dirty" when src/ or the lockfile had changes that weren't committed, so such a build is never deployed.
export function builtFrom() {
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"]).toString().trim();
    const dirty = execFileSync("git", ["status", "--porcelain", "--", "src", "package.json", "package-lock.json", "scripts/build.mjs"]).toString().trim();
    return dirty ? `${head}-dirty` : head;
  } catch {
    return "unknown";
  }
}
