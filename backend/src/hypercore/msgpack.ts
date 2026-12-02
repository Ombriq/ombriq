/**
 * The MessagePack subset Hyperliquid hashes actions with (Python's msgpack.packb, which picks the smallest encoding
 * for every value and keeps a map's keys in insertion order): nil, booleans, integers, strings, arrays and maps.
 * Floats are refused on purpose: every price and size in an action is a decimal string, and a float would hash
 * differently from what the server sees. Pure; checked against the Python SDK's signing vectors.
 */
export type Packable = null | boolean | number | bigint | string | Packable[] | { [k: string]: Packable };

export function packb(v: Packable): Uint8Array {
  const out: number[] = [];
  write(v, out);
  return Uint8Array.from(out);
}

const U8 = (out: number[], ...b: number[]) => out.push(...b);
const be = (n: bigint, bytes: number) => Array.from({ length: bytes }, (_, i) => Number((n >> BigInt(8 * (bytes - 1 - i))) & 0xffn));

function writeInt(n: bigint, out: number[]) {
  if (n >= 0n) {
    if (n <= 0x7fn) U8(out, Number(n));
    else if (n <= 0xffn) U8(out, 0xcc, Number(n));
    else if (n <= 0xffffn) U8(out, 0xcd, ...be(n, 2));
    else if (n <= 0xffffffffn) U8(out, 0xce, ...be(n, 4));
    else if (n <= 0xffffffffffffffffn) U8(out, 0xcf, ...be(n, 8));
    else throw new Error("integer too large for msgpack");
  } else {
    if (n >= -32n) U8(out, Number(n & 0xffn));
    else if (n >= -0x80n) U8(out, 0xd0, Number(n & 0xffn));
    else if (n >= -0x8000n) U8(out, 0xd1, ...be(n & 0xffffn, 2));
    else if (n >= -0x80000000n) U8(out, 0xd2, ...be(n & 0xffffffffn, 4));
    else if (n >= -0x8000000000000000n) U8(out, 0xd3, ...be(n & 0xffffffffffffffffn, 8));
    else throw new Error("integer too small for msgpack");
  }
}

function writeLen(len: number, out: number[], fix: number, fixMax: number, codes: [number, number, number] | [null, number, number]) {
  if (len <= fixMax) U8(out, fix | len);
  else if (codes[0] !== null && len <= 0xff) U8(out, codes[0], len);
  else if (len <= 0xffff) U8(out, codes[1], ...be(BigInt(len), 2));
  else U8(out, codes[2], ...be(BigInt(len), 4));
}

function write(v: Packable, out: number[]) {
  if (v === null) return void U8(out, 0xc0);
  if (v === true) return void U8(out, 0xc3);
  if (v === false) return void U8(out, 0xc2);
  if (typeof v === "bigint") return writeInt(v, out);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error(`msgpack: ${v} is not a safe integer; send prices and sizes as strings`);
    return writeInt(BigInt(v), out);
  }
  if (typeof v === "string") {
    const b = new TextEncoder().encode(v);
    writeLen(b.length, out, 0xa0, 31, [0xd9, 0xda, 0xdb]);
    for (const x of b) out.push(x);
    return;
  }
  if (Array.isArray(v)) {
    writeLen(v.length, out, 0x90, 15, [null, 0xdc, 0xdd]);
    for (const x of v) write(x, out);
    return;
  }
  if (typeof v === "object") {
    const keys = Object.keys(v);
    for (const k of keys) if (v[k] === undefined) throw new Error(`msgpack: ${k} is undefined; leave the key out instead`);
    writeLen(keys.length, out, 0x80, 15, [null, 0xde, 0xdf]);
    for (const k of keys) {
      write(k, out);
      write(v[k], out);
    }
    return;
  }
  throw new Error(`msgpack: can't encode ${typeof v}`);
}
