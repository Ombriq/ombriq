// Bundle the MCP server into one runnable file for the ombriq-mcp npm package.
//   npm run build:mcp   ->  packages/ombriq-mcp/bin/ombriq-mcp.mjs
import { build } from "esbuild";
import { chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";

const out = fileURLToPath(new URL("../../packages/ombriq-mcp/bin/ombriq-mcp.mjs", import.meta.url));
await build({
  entryPoints: [fileURLToPath(new URL("../src/mcp/stdio.ts", import.meta.url))],
  outfile: out,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  legalComments: "none",
  // some dependencies are CommonJS and call require(); give the ESM bundle a real one
  banner: { js: '#!/usr/bin/env node\nimport { createRequire as __ombriqRequire } from "node:module";\nconst require = __ombriqRequire(import.meta.url);' },
});
chmodSync(out, 0o755);
console.log("built", out);
