/**
 * Local MCP server (stdio). Register it in any MCP client as a stdio server:
 *   command: node   args: [/path/to/backend/src/mcp/stdio.ts]   env: OMBRIQ_API=https://your-backend/api
 *
 * Env:
 *   OMBRIQ_API            backend API URL, e.g. https://<site>/api (default http://localhost:8787/api)
 *   OMBRIQ_PRIVATE_KEY    optional agent wallet key; without it deposits come back unsigned
 *   OMBRIQ_RPC_URL        optional RPC override
 *   OMBRIQ_STATE          where bid/offer secrets are kept (default ~/.ombriq/state.json)
 *   OMBRIQ_AUTOPILOT_STATE  the autopilot's ledger of answers in play (default autopilot.json next to OMBRIQ_STATE)
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Hex } from "viem";
import { OtcAgent } from "../sdk/client.ts";
import { FileLedger, FileStore } from "../sdk/file-store.ts";
import { createMcpServer } from "./server.ts";
import { createAutopilot, validateConfig, type AutopilotConfig } from "../sdk/autopilot.ts";

/** One line of log text: a line break in a name or a message from elsewhere can't fake extra log lines. */
const oneLine = (s: unknown) => String(s).replace(/[\r\n\u2028\u2029]+/g, " ");

/** The rules file the person running this named: a .json file under the current folder or the home folder. */
function localJson(arg: string): string {
  const full = resolve(arg);
  const inside = (base: string) => {
    const r = relative(resolve(base), full);
    return r !== "" && !r.startsWith("..") && !isAbsolute(r);
  };
  if (extname(full).toLowerCase() !== ".json" || !(inside(process.cwd()) || inside(homedir())))
    throw new Error("the rules file must be a .json file under the current folder or your home folder");
  return full;
}

/** An OMBRIQ_* setting from the environment; blank counts as unset (MCP clients often pass "" for empty fields). */
const env = (name: string) => (process.env[`OMBRIQ_${name}`] ?? "").trim() || undefined;

const key = env("PRIVATE_KEY");
if (key && !/^0x[0-9a-fA-F]{64}$/.test(key)) {
  console.error("OMBRIQ_PRIVATE_KEY must be 0x + 64 hex chars");
  process.exit(1);
}

const STATE_PATH = env("STATE") ?? join(homedir(), ".ombriq", "state.json");

const agent = new OtcAgent({
  apiUrl: env("API") ?? "http://localhost:8787/api",
  privateKey: key as Hex | undefined,
  rpcUrl: env("RPC_URL"),
  store: new FileStore(STATE_PATH),
});

if (process.argv[2] === "maker") {
  // ombriq-mcp maker list "Name" | ombriq-mcp maker unlist "Name": show this wallet as a maker (a signed message, no gas)
  const [action, ...words] = process.argv.slice(3);
  const name = words.join(" ").trim();
  if ((action !== "list" && action !== "unlist") || !name) {
    console.error('usage: ombriq-mcp maker list "Your desk name"   (or: maker unlist "Your desk name")');
    process.exit(1);
  }
  try {
    const r = await agent.maker(action, name);
    console.log(r.listed ? `Listed ${oneLine(r.address)} as "${oneLine(r.name)}". See it on the Makers page of the site` : `Unlisted ${oneLine(r.address)}.`);
    process.exit(0);
  } catch (e) {
    console.error(oneLine((e as Error).message));
    process.exit(1);
  }
}

if (process.argv[2] === "desk") {
  // ombriq-mcp desk <command>: a maker's own desk contract, which backs firm quotes ("Fill now")
  const USAGE = `usage: ombriq-mcp desk <command> [--chain hyperevm]
  create [--owner 0x...]              create your desk; this wallet signs its quotes, the owner funds and withdraws
  status <desk> [token...]            who owns it, and what quotes can take out today
  limit <desk> <token> <amount>       the most of a token quotes can take out per UTC day (0 = none, the default)
  fund <desk> <token> <amount>        send a token (or HYPE) to it from this wallet
  withdraw <desk> <token> <amount> [to]   take it back (owner only)
  signer <desk> <address>             change who signs its quotes; 0x0000000000000000000000000000000000000000 closes it (owner only)`;
  const rest = process.argv.slice(3);
  const flag = (name: string) => {
    const i = rest.indexOf(`--${name}`);
    return i < 0 ? undefined : rest.splice(i, 2)[1];
  };
  const chain = flag("chain") as "elysium" | "hyperevm" | undefined;
  const owner = flag("owner");
  const [cmd, desk, a, b, c] = rest;
  const print = (v: unknown) => console.log(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2));
  try {
    if (cmd === "create") print(await agent.createDesk({ chain, owner }));
    else if (cmd === "status" && desk) print(await agent.deskView(desk, rest.slice(2), chain));
    else if ((cmd === "limit" || cmd === "fund") && desk && a && b) print(await agent.manageDesk({ do: cmd, desk, chain, token: a, amount: b }));
    else if (cmd === "withdraw" && desk && a && b) print(await agent.manageDesk({ do: "withdraw", desk, chain, token: a, amount: b, to: c }));
    else if (cmd === "signer" && desk && a) print(await agent.manageDesk({ do: "signer", desk, chain, signer: a }));
    else {
      console.error(USAGE);
      process.exit(1);
    }
    process.exit(0);
  } catch (e) {
    console.error(oneLine((e as Error).message));
    process.exit(1);
  }
}

if (process.argv[2] === "autopilot") {
  // ombriq-mcp autopilot rules.json : trade by rules until stopped (Ctrl+C). Dry run unless "live": true.
  const file = process.argv[3];
  if (!file) {
    console.error("usage: ombriq-mcp autopilot <rules.json>");
    process.exit(1);
  }
  let rulesPath: string;
  try {
    rulesPath = localJson(file);
  } catch (e) {
    console.error(oneLine((e as Error).message));
    process.exit(1);
  }
  const cfg = JSON.parse(readFileSync(rulesPath, "utf8")) as AutopilotConfig;
  // tokens may be named by symbol ("NVDA", "$OMBR"): check everything else now, each token once it's resolved
  const problems = Array.isArray(cfg?.rules)
    ? validateConfig({ ...cfg, rules: cfg.rules.map((r) => ({ ...r, token: "0x0000000000000000000000000000000000000001" })) })
    : validateConfig(cfg);
  if (problems.length) {
    console.error(["rules.json:", ...problems].join("\n  "));
    process.exit(1);
  }
  if (cfg.live === true && !key) {
    console.error("A live autopilot needs OMBRIQ_PRIVATE_KEY (use a dedicated wallet).");
    process.exit(1);
  }
  const stamp = () => new Date().toISOString().slice(11, 19);
  // answers in play survive a restart: the autopilot still deposits on ones accepted while it was down
  const ledgerPath = env("AUTOPILOT_STATE") ?? join(dirname(STATE_PATH), "autopilot.json");
  const pilot = await createAutopilot(agent, cfg, (line) => console.log(`${stamp()} ${oneLine(line)}`), cfg.live === true ? new FileLedger(ledgerPath) : undefined).catch(
    (e: Error) => {
      console.error(`rules.json: ${oneLine(e.message)}`); // e.g. a token symbol that isn't listed
      process.exit(1);
    },
  );
  const signal = { stopped: false };
  process.on("SIGINT", () => {
    signal.stopped = true;
    console.log("stopping after this tick…");
  });
  await pilot.run(signal);
  process.exit(0);
}

await createMcpServer(agent).connect(new StdioServerTransport());
console.error("ombriq MCP server ready (stdio)");
