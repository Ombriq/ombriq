/**
 * "Describe it": turn a plain sentence into an order ticket, locally (nothing is sent anywhere).
 *   "Buy $5k of wNVDAx, reply within 6 hours"
 *   "sell 1,200 MONTRA for HYPE in 15 min"
 *   "bid 25000 usd on 0xabc… paid in kntq, 1 day"
 * Pure function so it can be tested with plain node.
 */

export type Intent = {
  side?: "buy" | "sell";
  /** USD size (buy side) */
  usd?: number;
  /** token amount as typed (sell side) */
  amount?: string;
  /** token symbol as typed, or a contract address */
  token?: string;
  pay?: "HYPE" | "KNTQ";
  /** reply window in seconds, snapped to the desk's choices */
  window?: number;
};

export const WINDOWS = [900, 3600, 21600, 86400] as const;

const mult = (s: string | undefined) => (!s ? 1 : /^k$/i.test(s) ? 1e3 : /^m$/i.test(s) ? 1e6 : 1);
const toNum = (n: string, suffix?: string) => Number(n.replace(/,/g, "")) * mult(suffix);

function snapWindow(sec: number) {
  return WINDOWS.reduce((best, w) => (Math.abs(w - sec) < Math.abs(best - sec) ? w : best), WINDOWS[0] as number);
}

export function parseIntent(text: string, symbols: string[]): Intent {
  const t = ` ${text.trim()} `;
  const out: Intent = {};
  const known = new Set(symbols.map((s) => s.toUpperCase()));

  if (/\b(sell|selling|dump|offload|list|exit)\b/i.test(t)) out.side = "sell";
  else if (/\b(buy|buying|bid|get|accumulate|ape)\b/i.test(t)) out.side = "buy";

  // payment token: "for HYPE", "in kntq", "with hype", "pay(ing) in HYPE", "paid in KNTQ"
  const pay = /\b(?:for|in|with|pay(?:ing)?(?:\s+(?:in|with))?|paid\s+(?:in|with))\s+(hype|kntq)\b/i.exec(t);
  if (pay) out.pay = pay[1].toUpperCase() as "HYPE" | "KNTQ";

  // token: a contract address wins, else the first known symbol that isn't the payment token
  const ca = /\b0x[a-fA-F0-9]{40}\b/.exec(t);
  if (ca) out.token = ca[0];
  else {
    for (const w of t.match(/\$?[A-Za-z][A-Za-z0-9.]{1,11}/g) ?? []) {
      const s = w.replace(/^\$/, "").toUpperCase();
      if (!known.has(s)) continue;
      if ((s === "HYPE" || s === "KNTQ") && (out.pay === s || !out.token)) {
        // "HYPE"/"KNTQ" only count as the traded token if nothing else is named
        if (out.pay === s) continue;
      }
      out.token = s;
      if (s !== "HYPE" && s !== "KNTQ") break;
    }
  }

  // USD size: "$5k", "5k usd", "25,000 dollars"
  // bounded repeats: a long run of digits or spaces can't make these backtrack
  const usd = /\$\s?(\d[\d,]{0,15}(?:\.\d{1,8})?)\s{0,3}([km])?\b/i.exec(t) ?? /\b(\d[\d,]{0,15}(?:\.\d{1,8})?)\s{0,3}([km])?\s{0,3}(?:usd|dollars?|bucks)\b/i.exec(t);
  if (usd) out.usd = toNum(usd[1], usd[2]);

  // token amount: "1,200 MONTRA", "1.5k wNVDAx" (a number right before a symbol)
  if (out.token && !/^0x/.test(out.token)) {
    // not a dollar figure ("$2m wspyx" is a USD size, not 2m wSPYx)
    const re = new RegExp(`(?<![$\\d.,])(\\d[\\d,]*(?:\\.\\d+)?)\\s*([km])?\\s*\\$?${out.token}\\b`, "i");
    const a = re.exec(t);
    if (a) out.amount = String(toNum(a[1], a[2]));
  } else if (out.side === "sell" && !usd) {
    const a = /\b(?:sell|selling|dump|offload|list|exit)\s+(\d[\d,]*(?:\.\d+)?)\s*([km])?\b/i.exec(t);
    if (a) out.amount = String(toNum(a[1], a[2]));
  }

  // reply window: "15 min", "1 hour", "6h", "a day", "24 hours"
  // "m" alone means million ($2m), so minutes need "min"
  const mins = /(?<![$\d.,])(\d+)\s*(?:min|mins|minutes?)\b/i.exec(t);
  const hours = /(?<![$\d.,])(\d+)\s*(?:h|hr|hrs|hours?)\b/i.exec(t);
  const days = /\b(?:(\d+)\s*days?|a\s+day|one\s+day)\b/i.exec(t);
  if (mins) out.window = snapWindow(Number(mins[1]) * 60);
  else if (hours) out.window = snapWindow(Number(hours[1]) * 3600);
  else if (days) out.window = snapWindow(Number(days[1] ?? 1) * 86400);
  else if (/\b(an|one)\s+hour\b/i.test(t)) out.window = 3600;

  return out;
}
