---
title: Ombriq OTC
emoji: 🔒
colorFrom: green
colorTo: gray
sdk: gradio
sdk_version: 6.31.0
app_file: app.py
pinned: false
license: mit
short_description: The dark pool for Hyperliquid, as MCP tools
tags:
  - mcp-server
  - mcp
  - agents
  - defi
  - otc
  - elysium
  - hyperliquid
---

# Ombriq OTC · MCP server

Read-only MCP tools for Ombriq, a private OTC desk on Elysium (Hyperliquid): encrypted quotes and listings for crypto (KNTQ, MONTRA, Montra launches), tokenized stocks (wNVDAx, EQTSLA, wSPYx…) and any ERC-20, settled in one transaction through an escrow with no admin key.

| Tool | What it does |
|---|---|
| `list_open_blocks` | Live buy and sell requests (prices encrypted): side, size, pay token, answers, time left, link to answer |
| `market_check` | A token's DEX price and liquidity, and what a market order of your size would cost |
| `slippage_table` | That cost for every listed market at once |
| `desk_stats` | Deals, volume, fees, $OMBRIQ burned, savings vs DEX |
| `who_controls_what` | Escrow (no owner), fee vault owner and keeper, Safe signers, timelock queue, read live from the chain |
| `how_to_trade` | How to run the trading MCP server locally |


MCP endpoint: `https://<this-space>.hf.space/gradio_api/mcp/`

Source: `packages/hf-space` in the Ombriq repository. MIT.
