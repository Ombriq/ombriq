// Bundles the plugin (with the Ombriq SDK, viem and tweetnacl inlined) into dist/index.js.
// @elizaos/core stays external: the plugin only imports its types.
import { build } from "esbuild";
import { writeFileSync } from "node:fs";

const banner = [
  "// plugin-ombriq: elizaOS plugin for Ombriq. MIT.",
  // tweetnacl calls require("crypto"): give the ESM bundle a real require
  'import { createRequire as __ombriqRequire } from "node:module";',
  "const require = __ombriqRequire(import.meta.url);",
].join("\n");

await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile: "dist/index.js",
  external: ["@elizaos/core"],
  legalComments: "none",
  banner: { js: banner },
});
writeFileSync(
  "dist/index.d.ts",
  `import type { Action, IAgentRuntime, Plugin } from "@elizaos/core";
export declare const listBlocks: Action;
export declare const postBlock: Action;
export declare const sendOffer: Action;
export declare const getOffers: Action;
export declare const acceptOffer: Action;
export declare const deposit: Action;
export declare const dealStatus: Action;
export declare const ombriqPlugin: Plugin;
/** The plugin's Ombriq SDK client for this runtime. */
export declare function ombriqFor(runtime: IAgentRuntime): unknown;
export default ombriqPlugin;
`,
);
console.log("built dist/index.js");
