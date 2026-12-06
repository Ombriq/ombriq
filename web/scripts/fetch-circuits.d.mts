/** The shielded pool's proving files, fetched at build time (fetch-circuits.mjs). */
export declare const FILES: { name: string; path: string; sha256: string }[];
export declare function fetchCircuits(dir: string): Promise<void>;
