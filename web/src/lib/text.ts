/**
 * Small text helpers that walk the string instead of using an anchored regular expression such as /x+$/, which
 * can backtrack over long input (one pass from every start position).
 */

/** `s` without any run of `ch` at its end: trimEnd("https://x.com//", "/") is "https://x.com". */
export function trimEnd(s: string, ch: string): string {
  let e = s.length;
  while (e > 0 && s[e - 1] === ch) e--;
  return s.slice(0, e);
}

/** `s` without any run of the given characters at either end: trimChars(`"0xab"`, `"'`) is "0xab". */
export function trimChars(s: string, chars: string): string {
  let a = 0;
  let e = s.length;
  while (a < e && chars.includes(s[a])) a++;
  while (e > a && chars.includes(s[e - 1])) e--;
  return s.slice(a, e);
}

/** A decimal string without trailing zeros after its point, and without the point when nothing follows it:
 *  "1.500" is "1.5", "2.00" is "2", and "100" stays "100" (zeros before a point are never touched). */
export function dropZeros(s: string): string {
  if (!s.includes(".")) return s;
  const t = trimEnd(s, "0");
  return t.endsWith(".") ? t.slice(0, -1) : t;
}
