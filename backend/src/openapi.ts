/** OpenAPI 3.1 description of the HTTP API. Served at GET /openapi.json. */

const address = { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" } as const;
const uintString = { type: "string", pattern: "^[0-9]+$", description: "Base-10 integer in base units" } as const;
const bearer = [{ capability: [] }];

const Terms = {
  type: "object",
  description: "Mirrors OtcEscrow.Terms. dealId = keccak256(abi.encode(terms)).",
  required: ["buyer", "seller", "token", "amount", "payToken", "price", "sellerPayout", "deadline", "salt"],
  properties: {
    buyer: address,
    seller: address,
    token: address,
    amount: uintString,
    payToken: { ...address, description: "0x000…0 for native HYPE, the KNTQ address, or the platform token's address once it is live (see /health payTokens)" },
    price: uintString,
    sellerPayout: address,
    referrer: { ...address, description: "Earns half the fee; zero address for none" },
    relayerFee: uintString,
    deadline: { ...uintString, description: "Unix seconds; deposits must land before it" },
    salt: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" },
  },
} as const;

const Rfq = {
  type: "object",
  properties: {
    id: { type: "string" },
    side: { enum: ["buy", "sell"], description: "buy: a buyer posted it and sellers answer. sell: a seller posted it and buyers answer." },
    token: address,
    payToken: address,
    amount: { ...uintString, nullable: true },
    sizeUsd: { type: ["number", "null"] },
    note: { type: ["string", "null"] },
    encPubKey: { type: "string", description: "Poster's base64 NaCl box public key; encrypt answers to this" },
    fillKey: { type: ["string", "null"], description: "Address of the request's one-time fill key, when it takes firm quotes: a maker's desk (MakerDesk) names it in the quote, and only its signature can fill that quote" },
    createdAt: { type: "integer", description: "Unix seconds" },
    expiresAt: { type: "integer", description: "Unix seconds; offers close after this" },
    status: { enum: ["open", "accepted", "cancelled"] },
    quoteCount: { type: "integer" },
  },
} as const;

const SealedQuote = {
  type: "object",
  required: ["sellerEncPubKey", "nonce", "ciphertext"],
  properties: {
    sellerEncPubKey: { type: "string", description: "Base64, 32 bytes (one-off key per offer)" },
    nonce: { type: "string", description: "Base64, 24 bytes" },
    ciphertext: {
      type: "string",
      maxLength: 4096,
      description:
        "nacl.box(JSON answer, nonce, encPubKey, ephemeralSecret). On a buy bid the answer is a seller offer {amount, price, seller, sellerPayout, relayerFee, ghost, message?}; on a sell listing it is a buyer bid {amount, price, buyer, message?}. A firm quote, backed by a MakerDesk contract and filled in one transaction, adds firm: {desk, takerKey, deskSells, token, amount, payToken, price, deadline, nonce, sig} with the desk signer's EIP-712 signature.",
    },
  },
} as const;

const ErrorBody = { type: "object", properties: { error: { type: "string" }, problems: { type: "array", items: { type: "string" } } } };
const err = (d: string) => ({ description: d, content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } });
const ok = (d: string, schema: unknown) => ({ description: d, content: { "application/json": { schema } } });
const body = (schema: unknown) => ({ required: true, content: { "application/json": { schema } } });
const idParam = { name: "id", in: "path", required: true, schema: { type: "string" } };

export const openapi = {
  openapi: "3.1.0",
  info: {
    title: "Ombriq API",
    version: "0.1.0",
    description:
      "Private OTC block trades on Elysium (chain id 99901, Hyperliquid's rollup on HyperEVM, gas in HYPE). No accounts: creating a bid or offer returns a capability token; send it as `Authorization: Bearer <token>` to manage that bid or offer. Offers are sealed client-side; the server stores ciphertext only. Settlement happens on-chain in the OtcEscrow contract. Wallets can use /rpc as their Elysium RPC: signed transactions for the desk are posted into Elysium's inbox on HyperEVM.",
  },
  components: {
    securitySchemes: { capability: { type: "http", scheme: "bearer", description: "manageToken (bids) or quoteToken (offers)" } },
    schemas: { Terms, Rfq, SealedQuote, Error: ErrorBody },
  },
  paths: {
    "/health": {
      get: {
        summary: "Server config: chain and network (RPC, explorer, inbox), escrow, KNTQ, pay tokens, relayer",
        responses: { 200: ok("Config", { type: "object" }) },
      },
    },
    "/rfqs": {
      get: {
        summary: "Open bids and sell listings, newest first",
        parameters: [
          { name: "token", in: "query", schema: address },
          { name: "side", in: "query", schema: { enum: ["buy", "sell"] } },
        ],
        responses: { 200: ok("Open bids", { type: "array", items: { $ref: "#/components/schemas/Rfq" } }) },
      },
      post: {
        summary: "Post a bid (side=buy) or a sell listing (side=sell)",
        requestBody: body({
          type: "object",
          required: ["token", "payToken", "replySeconds", "encPubKey"],
          properties: {
            side: { enum: ["buy", "sell"], default: "buy" },
            token: address,
            payToken: { description: "On Elysium: HYPE, KNTQ or PLATFORM (the platform token, only when /health lists it in payTokens). On HyperEVM: HYPE, USDC or KNTQ. Or the token address", type: "string" },
            amount: uintString,
            sizeUsd: { type: "number" },
            replySeconds: { type: "integer", minimum: 900, maximum: 86400 },
            encPubKey: { type: "string" },
            fillKey: { ...address, description: "Optional. Address of a one-time key you keep: makers with a desk can then answer with firm quotes, which you fill in one transaction signed with it" },
            note: { type: "string", maxLength: 280 },
            chainId: { type: "integer", description: "The desk's chain to trade on (/health → desks): Elysium (99901, default) for crypto, HyperEVM (999) for tokenized stocks. Deals settle on that chain's escrow" },
            allowPartial: { type: "boolean", description: "Let several quotes fill a fixed amount, each fill its own deal. Not with lock: a locked sale is taken whole" },
            private: { type: "boolean", description: "Post in the private room: only makers holding enough of the platform token (/health → room) see it" },
            lock: {
              type: "object",
              description: "A locked sale (side=sell with a fixed amount, Elysium only, when /health names lockedOtc): the buyer takes the tokens on this schedule, counted from the deal. Nothing before the cliff, then evenly until the end; what accrued since the start comes free at the cliff",
              required: ["cliffSeconds", "endSeconds"],
              properties: { cliffSeconds: { type: "integer", minimum: 0 }, endSeconds: { type: "integer", minimum: 86400, maximum: 315360000 } },
            },
          },
        }),
        responses: {
          201: ok("Created. manageToken is shown once.", {
            type: "object",
            properties: { id: { type: "string" }, manageToken: { type: "string" }, shareUrl: { type: "string" }, expiresAt: { type: "integer" } },
          }),
          400: err("Invalid input"),
        },
      },
    },
    "/rfqs/{id}": {
      get: { summary: "One bid (public view). status is the poster's state (open, accepted, cancelled); quotes are taken only until expiresAt, so an open request past expiresAt takes no more quotes", parameters: [idParam], responses: { 200: ok("Bid", { $ref: "#/components/schemas/Rfq" }), 404: err("Not found") } },
    },
    "/rfqs/{id}/cancel": {
      post: { summary: "Cancel your bid", security: bearer, parameters: [idParam], responses: { 200: ok("Cancelled", { type: "object" }), 401: err("Wrong token"), 409: err("Not open") } },
    },
    "/rfqs/{id}/quotes": {
      get: {
        summary: "Encrypted quotes on your bid (still encrypted)",
        security: bearer,
        parameters: [idParam],
        responses: { 200: ok("Offers", { type: "array", items: { $ref: "#/components/schemas/SealedQuote" } }), 401: err("Wrong token") },
      },
      post: {
        summary: "Send an encrypted quote",
        parameters: [idParam],
        requestBody: body({ allOf: [{ $ref: "#/components/schemas/SealedQuote" }, { type: "object", properties: { firm: { type: "boolean", description: "A firm quote, backed by a MakerDesk: it can be refreshed and is filled, never accepted" } } }] }),
        responses: {
          201: ok("Created. quoteToken is shown once.", { type: "object", properties: { quoteId: { type: "string" }, quoteToken: { type: "string" } } }),
          409: err("Bid closed or full"),
        },
      },
    },
    "/rfqs/{id}/accept": {
      post: {
        summary: "Accept one offer and fix the deal terms",
        security: bearer,
        parameters: [idParam],
        requestBody: body({
          type: "object",
          required: ["quoteId", "terms"],
          properties: {
            quoteId: { type: "string" },
            terms: { $ref: "#/components/schemas/Terms" },
            lock: {
              type: "object",
              description: "Required on a locked sale, refused otherwise. terms.buyer must be LockedOtc.boxAddress(beneficiary, lock, nonce) and terms.salt LockedOtc.lockSalt(beneficiary, lock, nonce); start within 10 minutes of now, cliff and end as the request's schedule; the beneficiary is the buyer's own wallet. The buyer then pays with LockedOtc.pay(terms, lock, nonce)",
              required: ["beneficiary", "start", "cliff", "end", "nonce"],
              properties: { beneficiary: address, start: { type: "integer" }, cliff: { type: "integer" }, end: { type: "integer" }, nonce: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" } },
            },
          },
        }),
        responses: {
          200: ok("Deal", { type: "object", properties: { dealId: { type: "string" }, terms: { $ref: "#/components/schemas/Terms" }, escrow: address, chainId: { type: "integer" } } }),
          400: err("Terms don't match the bid"),
          401: err("Wrong token"),
          409: err("Bid no longer open"),
        },
      },
    },
    "/rfqs/{id}/deal": {
      get: { summary: "The accepted deal (buyer)", security: bearer, parameters: [idParam], responses: { 200: ok("Deal", { type: "object" }), 404: err("No deal yet") } },
    },
    "/quotes/{id}": {
      get: {
        summary: "Your offer's status; includes terms once accepted (seller)",
        security: bearer,
        parameters: [idParam],
        responses: { 200: ok("Offer status", { type: "object" }), 401: err("Wrong token") },
      },
    },
    "/quotes/{id}/refresh": {
      post: {
        summary: "Put a newer price in the place of your own pending firm quote (posted with firm: true), while the request is open. An ordinary quote never changes",
        security: bearer,
        parameters: [idParam],
        requestBody: body({ $ref: "#/components/schemas/SealedQuote" }),
        responses: { 200: ok("Replaced", { type: "object" }), 401: err("Wrong token"), 404: err("Not found"), 409: err("Request closed, the quote is no longer pending, or it isn't firm") },
      },
    },
    "/rfqs/{id}/filled": {
      post: {
        summary: "Report the transaction that filled a firm quote. Send the request's manageToken or that quote's quoteToken. Verified on-chain (a real MakerDesk, this request's fill key, the same pair and side) before it's recorded; reporting it twice is harmless",
        security: bearer,
        parameters: [idParam],
        requestBody: body({ type: "object", required: ["quoteId", "txHash"], properties: { quoteId: { type: "string" }, txHash: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" }, sig: { type: "string", description: "Required with a quoteToken: personal_sign of `Ombriq fill\nRequest: {id}\nQuote: {quoteId}\nTransaction: {txHash, lower case}` by the key that signed the filled quote" } } }),
        responses: {
          200: ok("Recorded", { type: "object", properties: { ok: { type: "boolean" }, dealId: { type: "string" }, txHash: { type: "string" }, quoteId: { type: "string" } } }),
          400: err("Not a fill of this request"),
          401: err("Wrong token"),
          403: err("Not signed by the maker whose quote was filled"),
          404: err("Not found"),
          409: err("That quote already has another deal"),
        },
      },
    },
    "/relay": {
      get: { summary: "Relayer address and minimum fees", responses: { 200: ok("Relayer", { type: "object" }) } },
    },
    "/relay/{chainId}": {
      get: {
        summary: "The relayer of one of the desk's chains (/health → desks): address, minimum fee per fee token, how it sends",
        parameters: [{ name: "chainId", in: "path", required: true, schema: { type: "integer" } }],
        responses: { 200: ok("Relayer", { type: "object" }), 404: err("No relayer on that chain") },
      },
    },
    "/relay/deposit": {
      post: {
        summary: "Veil delivery: relay a seller deposit signed by a one-time wallet",
        description:
          "The seller signs EIP-712 Deposit(bytes32 dealId, address relayer) for domain {name: 'Ombriq', version: '1', chainId, verifyingContract: escrow}, plus an optional EIP-2612 permit. Only relayed once the buyer has funded the deal.",
        requestBody: body({
          type: "object",
          required: ["terms", "sellerSig"],
          properties: {
            terms: { $ref: "#/components/schemas/Terms" },
            sellerSig: { type: "string", pattern: "^0x[0-9a-fA-F]{130}$" },
            permit: { type: "object", properties: { deadline: uintString, v: { type: "integer" }, r: { type: "string" }, s: { type: "string" } } },
            escrow: { ...address, description: "The escrow the deal is on (the deal's `escrow` field). Defaults to the current one." },
          },
        }),
        responses: { 202: ok("Submitted", { type: "object", properties: { txHash: { type: "string" }, dealId: { type: "string" } } }), 400: err("Rejected"), 409: err("Deal not ready") },
      },
    },
    "/token/{address}": {
      get: {
        summary: "ERC-20 facts read on-chain: code present, name, symbol, decimals, supply, EIP-2612 permit",
        parameters: [{ name: "address", in: "path", required: true, schema: address }],
        responses: { 200: ok("Token info", { type: "object" }), 400: err("Bad address"), 502: err("Read failed") },
      },
    },
    "/rfqs/{id}/deals": {
      get: {
        summary: "Every deal on a posting, one per accepted answer (partial fills). Needs the manage token",
        security: [{ bearer: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: { 200: ok("Deals", { type: "object" }), 401: err("Wrong or missing manage token"), 404: err("Not found") },
      },
    },
    "/makers": {
      get: {
        summary: "Listed makers (wallets that answer blocks and chose to be listed) with their track record: deals accepted, settled, open, and past their deadline without settling, each checked on-chain",
        responses: { 200: ok("Makers", { type: "array" }) },
      },
      post: {
        summary: "List or unlist your wallet as a maker with a signed message: personal_sign of `Ombriq maker\nAction: {list|unlist}\nName: {name}\nWallet: {checksummed address}\nIssued: {unix seconds}`, issued within the last 10 minutes and newer than your last one",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["action", "address", "name", "issuedAt", "signature"], properties: { action: { type: "string", enum: ["list", "unlist"] }, address, name: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9 ._-]{1,23}$" }, issuedAt: { type: "integer" }, signature: { type: "string" } } } } } },
        responses: { 200: ok("Listed or unlisted", { type: "object" }), 400: err("Bad, expired, reused or mismatched signature, or the name is taken") },
      },
    },
    "/activity": {
      get: {
        summary: "Live desk activity (a block posted, an encrypted quote sent, a deal accepted, a deal settled), public facts only: side, token, size, settlement tx. Never prices or addresses. Without `after`, returns only the current cursor",
        parameters: [{ name: "after", in: "query", required: false, schema: { type: "integer", minimum: 0 }, description: "The cursor from the previous call" }],
        responses: { 200: ok("{ cursor, events }", { type: "object" }) },
      },
    },
    "/locks": {
      get: {
        summary: "A wallet's locked-token positions on this desk (deals where it is the beneficiary), each read from its lock contract on-chain: box, token, amount, schedule (start, cliff, end), claimed, claimable, settled, reclaimed. Listed only once the deal is paid in",
        parameters: [{ name: "beneficiary", in: "query", required: true, schema: address }],
        responses: { 200: ok("{ lockedOtc, positions }", { type: "object" }), 400: err("Not an address") },
      },
    },
    "/shielded": {
      get: {
        summary: "The shielded pool (Privacy Pools, HYPE): whether it is open here, its contracts and scope, the least and most one deposit may be, the relayer's terms (fee bps, least fee) and the association set root now on-chain with when each deposit joins it",
        responses: { 200: ok("Pool info, or { open: false, problem } when it isn't open on this desk", { type: "object" }) },
      },
    },
    "/shielded/events": {
      get: {
        summary: "The pool's public history (deposits, withdrawals, take-backs, tree leaves) as indexed by the server, with the block it is synced to and the association set: what a browser needs to find its own notes and build its proofs. Every item can be checked against the chain",
        responses: { 200: ok("{ syncedBlock, asp, deposits, withdrawals, ragequits, leaves }", { type: "object" }), 404: err("The pool isn't open on this desk") },
      },
    },
    "/shielded/asp": {
      get: {
        summary: "The association set document behind the on-chain root: the exact bytes its CID (CIDv1, raw, sha256) names, listing the approved deposit labels in order",
        responses: { 200: ok("Association set document", { type: "object" }), 404: err("No association set posted yet") },
      },
    },
    "/shielded/relay": {
      post: {
        summary: "Relay a withdrawal from the shielded pool: the relayer checks the proof's terms (scope, recipient, its fee, the association set root) and simulates it, then pays the gas and takes its fee from the amount. Make the proof again when it answers 409 for a changed association set",
        requestBody: body({
          type: "object",
          required: ["withdrawal", "proof", "scope"],
          properties: {
            withdrawal: { type: "object", required: ["processooor", "data"], properties: { processooor: address, data: { type: "string", pattern: "^0x[0-9a-fA-F]*$" } } },
            proof: {
              type: "object",
              required: ["pA", "pB", "pC", "pubSignals"],
              properties: {
                pA: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 2 },
                pB: { type: "array", items: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 2 }, minItems: 2, maxItems: 2 },
                pC: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 2 },
                pubSignals: { type: "array", items: { type: "string" }, minItems: 8, maxItems: 8 },
              },
            },
            scope: { type: "string", description: "The pool's scope, as a decimal string" },
          },
        }),
        responses: {
          200: ok("{ txHash }", { type: "object" }),
          400: err("Bad body, wrong terms, or the pool refuses this withdrawal"),
          404: err("The pool isn't open on this desk"),
          409: err("The note is already spent or being relayed, or the association set changed: make the proof again"),
        },
      },
    },
    "/deals/{dealId}/state": {
      get: {
        summary: "A deal's state on the escrow, read on-chain by the server: status (0 none, 1 open, 2 settled, 3 refunded) and which sides have deposited",
        parameters: [
          { name: "dealId", in: "path", required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" } },
          { name: "escrow", in: "query", required: false, schema: address, description: "The deal's escrow (the current one or the legacy one); defaults to the current one" },
        ],
        responses: { 200: ok("Deal state", { type: "object" }), 400: err("Bad id or unknown escrow"), 502: err("Chain read failed") },
      },
    },
    "/receipts/{tx}": {
      get: {
        summary: "Public receipt of a settled deal, rebuilt from its settlement transaction: terms, fee split, block and time, plus vsDex (the block against a DEX market order of the same size at settlement, when known)",
        parameters: [{ name: "tx", in: "path", required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" } }],
        responses: { 200: ok("Receipt", { type: "object" }), 400: err("Bad hash"), 404: err("Not a settlement on this desk's escrow") },
      },
    },
    "/rfqs/{id}/card.png": {
      get: {
        summary: "Share card for an open block (1200x630 PNG): side, size, token, pay token, number of encrypted quotes, time left. Never a price",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: { 200: { description: "PNG image", content: { "image/png": { schema: { type: "string", format: "binary" } } } }, 404: err("No such block") },
      },
    },
    "/receipts/{tx}/card.png": {
      get: {
        summary: "Share card for a settled deal (1200x630 PNG): size, price, the comparison with a DEX market order, and the fee. Public data only",
        parameters: [{ name: "tx", in: "path", required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" } }],
        responses: { 200: { description: "PNG image", content: { "image/png": { schema: { type: "string", format: "binary" } } } }, 400: err("Bad hash"), 404: err("Not a settlement on this desk's escrow") },
      },
    },
    "/control": {
      get: {
        summary: "Who controls what, read live from the chain: the escrow (no owner), the fee vault's owner and keeper (Safe or timelock), the Safe's signers and threshold, the timelock's delay and every queued change, the burn route and what the vault holds",
        responses: { 200: ok("Control report", { type: "object" }), 502: err("Chain read failed"), 503: err("Not configured") },
      },
    },
    "/stats": {
      get: {
        summary: "Desk totals: accepted, settled and refunded deals, settled volume and fees (HYPE, KNTQ and platform-token base units, plus USD), postings, and the fee vault's buy-and-burn",
        responses: { 200: ok("Stats", { type: "object" }), 502: err("Chain read failed") },
      },
    },
    "/referrals/{address}": {
      get: {
        summary: "Deals this wallet referred and what it earned: half the protocol fee, paid by the escrow at settlement",
        parameters: [{ name: "address", in: "path", required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" } }],
        responses: { 200: ok("Referral summary", { type: "object" }), 400: err("Bad address"), 502: err("Chain read failed") },
      },
    },
    "/deals/{dealId}/receipt": {
      get: {
        summary: "Settlement transaction of a deal, once a party has reported it",
        parameters: [{ name: "dealId", in: "path", required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" } }],
        responses: { 200: ok("Transaction hash", { type: "object" }), 400: err("Bad id"), 404: err("No receipt yet") },
      },
    },
    "/rfqs/{id}/settled": {
      post: {
        summary: "Report the transaction that settled this posting's deal. Verified on-chain before it's recorded; no token needed",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["txHash"], properties: { txHash: { type: "string" } } } } } },
        responses: { 200: ok("Recorded", { type: "object" }), 400: err("Not this deal's settlement"), 404: err("Not found"), 409: err("No accepted deal") },
      },
    },
    "/room/pass": {
      post: {
        summary: "Enter the private room: trade a signed message for a pass that shows and quotes private-room requests",
        description:
          "Sign the text `Ombriq private room\\nWallet: <checksummed address>\\nIssued: <unix seconds>` with the wallet (personal_sign) and send it within 10 minutes. The wallet must hold at least /health `privateRoom.minHolding` of the platform token on Elysium. Send the pass back in the `x-room-pass` header; it lasts 6 hours.",
        requestBody: body({
          type: "object",
          required: ["address", "issuedAt", "signature"],
          properties: { address, issuedAt: { type: "integer" }, signature: { type: "string", pattern: "^0x[0-9a-fA-F]+$" } },
        }),
        responses: {
          200: ok("Pass", { type: "object", properties: { pass: { type: "string" }, address, expiresAt: { type: "integer" } } }),
          400: err("Bad request, or the room is off"),
          403: err("Not this wallet's signature, or it holds too little"),
        },
      },
    },
    "/token/{address}/market": {
      get: {
        summary:
          "DEX market snapshot (reference only, deals settle at the sealed price): USD price, market cap, liquidity, 24h change and logo from the deepest Elysium pool, plus HYPE/USD and KNTQ/USD (from Hyperliquid, via Montra)",
        parameters: [{ name: "address", in: "path", required: true, schema: address }],
        responses: { 200: ok("Market snapshot", { type: "object" }), 400: err("Bad address"), 502: err("Market data unavailable") },
      },
    },
    "/bridge/withdrawals/{tx}": {
      get: {
        summary: "Withdrawals to HyperEVM that an Elysium transaction started: waiting (challenge period), claimable (with the Outbox.executeTransaction call to send on HyperEVM, from any wallet), or claimed",
        parameters: [{ name: "tx", in: "path", required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" } }],
        responses: { 200: ok("Withdrawals", { type: "object" }), 400: err("Bad hash"), 404: err("Not found on Elysium"), 502: err("Chain read failed"), 503: err("Not configured") },
      },
    },
    "/explore": {
      get: {
        summary: "Montra's launches for the Explore board, by tab, with the live requests open on this desk for each: price, market cap, 24h and 1h volume, change, holders, traders, fee, graduation progress",
        parameters: [
          { name: "tab", in: "query", required: false, schema: { type: "string", enum: ["trending", "new", "graduating", "graduated"], default: "trending" } },
          { name: "page", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 50, default: 1 } },
        ],
        responses: { 200: ok("Rows", { type: "object" }), 400: err("Bad tab or page"), 502: err("Montra unreachable") },
      },
    },
    "/logo/{address}": {
      get: {
        summary: "A Montra token's logo, served from this origin: fetched once by the server (https, public hosts only, at most 2 MB, PNG/JPEG/GIF/WebP/AVIF only) and cached for a day. Explore and market rows point imageUrl here.",
        parameters: [{ name: "address", in: "path", required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" } }],
        responses: { 200: { description: "The image", content: { "image/*": { schema: { type: "string", format: "binary" } } } }, 400: err("Not an address"), 404: err("No logo known for this token") },
      },
    },
    "/hypercore/pairs": {
      get: {
        summary: "The listed stocks (and KNTQ) on Hyperliquid's own order book (HyperCore): spot pair and asset id, the token on HyperCore and its linked ERC-20 on HyperEVM, the system address that moves it between them, the $10 minimum and base-tier fees",
        responses: { 200: ok("Pairs", { type: "object" }), 502: err("Hyperliquid unreachable") },
      },
    },
    "/hypercore/account/{address}": {
      get: {
        summary: "An address on HyperCore: whether its account exists yet (a new one pays a one-time activation fee of about $1 from its first deposit) and its spot balances",
        parameters: [{ name: "address", in: "path", required: true, schema: address }],
        responses: { 200: ok("Account", { type: "object" }), 400: err("Bad address"), 502: err("Hyperliquid unreachable") },
      },
    },
    "/hypercore/quote": {
      get: {
        summary: "What an order really gets on a stock's HyperCore book, walked level by level through the live book, with the taker fee and the IOC order (unsigned) that trades it within slippageBps. Sign it with an approved agent key and send it to Hyperliquid yourself; this server never sees it",
        parameters: [
          { name: "symbol", in: "query", required: false, schema: { type: "string" } },
          { name: "pair", in: "query", required: false, schema: { type: "string", example: "@702" } },
          { name: "side", in: "query", required: false, schema: { type: "string", enum: ["buy", "sell"] } },
          { name: "usd", in: "query", required: false, schema: { type: "number" } },
          { name: "size", in: "query", required: false, schema: { type: "number" } },
          { name: "slippageBps", in: "query", required: false, schema: { type: "integer", minimum: 0, maximum: 1000, default: 100 } },
          { name: "user", in: "query", required: false, schema: address },
        ],
        responses: { 200: ok("Quote", { type: "object" }), 400: err("Bad side, size or slippage"), 404: err("Not a listed HyperCore market"), 502: err("Hyperliquid unreachable") },
      },
    },
    "/token/{address}/pool": {
      get: {
        summary: "The pool a ghost swap of this token trades in (LaunchRouter.swapExactIn): a Montra launch's own pool, or the plain HYPE pool a listed market pins (wNVDAx, EQTSLA). PoolKey, pool id, direction for each side, fee now",
        parameters: [{ name: "address", in: "path", required: true, schema: address }],
        responses: { 200: ok("Pool", { type: "object" }), 400: err("Bad address"), 404: err("No pool the desk uses for this token"), 502: err("Read failed"), 503: err("Not configured") },
      },
    },
    "/token/{address}/impact": {
      get: {
        summary: "What a market order of `usd` dollars really costs in the token's pool (a Montra launch's, or a market's pinned HYPE pool), from Montra's own quote (LaunchRouter.quoteExactIn): total cost vs the pool price now, the fee in it, and the price move",
        parameters: [
          { name: "address", in: "path", required: true, schema: address },
          { name: "side", in: "query", required: false, schema: { type: "string", enum: ["buy", "sell"] } },
          { name: "usd", in: "query", required: false, schema: { type: "number", minimum: 1, maximum: 10000000 } },
        ],
        responses: { 200: ok("Impact", { type: "object" }), 400: err("Bad address, side or size"), 404: err("No pool the desk uses for this token"), 422: err("More than the pool can fill in one trade (tooLarge: true)"), 502: err("Quote failed"), 503: err("Not configured") },
      },
    },
    "/price/{token}": {
      get: {
        summary: "On-chain spot price",
        parameters: [
          { name: "token", in: "path", required: true, schema: address },
          { name: "source", in: "query", required: true, schema: { type: "string", pattern: "^montra:0x[0-9a-fA-F]{40}$" } },
        ],
        responses: { 200: ok("Price", { type: "object" }), 400: err("Bad source"), 502: err("Read failed") },
      },
    },
    "/markets": {
      get: {
        summary:
          "Featured markets: verified token address, live reference price from the token's own Hyperliquid (HyperCore) spot market with 24h change and volume and a 5-day sparkline (null when unavailable), and blocks open on this desk",
        responses: { 200: ok("Markets", { type: "array", items: { type: "object" } }) },
      },
    },
    "/markets/{symbol}/chart": {
      get: {
        summary: "OHLC candles of a market's HyperCore spot market (live, around the clock)",
        parameters: [
          { name: "symbol", in: "path", required: true, schema: { type: "string", example: "EQTSLA" } },
          { name: "range", in: "query", required: false, schema: { type: "string", enum: ["1d", "5d", "1mo", "6mo", "1y"], default: "1d" } },
        ],
        responses: { 200: ok("Candles", { type: "object" }), 400: err("Bad range"), 404: err("Unknown market or no HyperCore market"), 502: err("Hyperliquid unreachable") },
      },
    },
    "/rpc": {
      post: {
        summary: "Elysium JSON-RPC for wallets: reads pass through; eth_sendRawTransaction of a desk transaction is checked and posted into Elysium's inbox on HyperEVM. Carried: escrow and fee vault calls, swapExactIn on Montra's router, approvals to the escrow, the router or LockedOtc, token transfers (funding and emptying a one-time wallet), LockedOtc.pay and a deal's own LockBox calls, approveHash and execTransaction on the desk's Safe, execute on the timelock, ArbSys withdrawEth, and plain HYPE transfers. Anything else is refused",
        requestBody: { content: { "application/json": { schema: { type: "object" } } } },
        responses: { 200: ok("JSON-RPC response", { type: "object" }), 429: err("Rate limited") },
      },
    },
    "/openapi.json": { get: { summary: "This document", responses: { 200: ok("OpenAPI", { type: "object" }) } } },
    "/sdk/ombriq.mjs": { get: { summary: "Bundled JavaScript SDK (ES module)", responses: { 200: { description: "JavaScript" }, 404: err("Not built") } } },
  },
} as const;
