/** snarkjs ships no types: the part the shielded pool uses (Groth16 proving and checking). */
declare module "snarkjs" {
  type Input = Record<string, string | string[]>;
  type Artifact = string | Uint8Array;
  export const groth16: {
    fullProve(input: Input, wasm: Artifact, zkey: Artifact): Promise<{ proof: { pi_a: string[]; pi_b: string[][]; pi_c: string[] }; publicSignals: string[] }>;
    verify(vkey: unknown, publicSignals: string[], proof: unknown): Promise<boolean>;
  };
}
