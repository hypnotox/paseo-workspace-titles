import { build } from "esbuild";
import { bundleHooks } from "paseo-plugin-core/bundle";

await bundleHooks(
  build,
  new URL("../", import.meta.url),
  [{ entry: "server/topic.ts", output: "server/core.mjs" }],
  process.argv.includes("--check") ? "check" : "write",
);
