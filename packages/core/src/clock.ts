import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function encode(value: bigint, length: number): string {
  const chars = Array<string>(length).fill("0");
  for (let index = length - 1; index >= 0; index -= 1) {
    chars[index] = ALPHABET[Number(value % 32n)];
    value /= 32n;
  }
  return chars.join("");
}

/** Small monotonic ULID generator; randomness is only used for event IDs, never compilation. */
export class UlidFactory {
  private lastMs = -1;
  private random = 0n;

  next(iso: string): string {
    const ms = new Date(iso).getTime();
    if (!Number.isFinite(ms) || ms < 0) throw new Error(`Invalid event timestamp: ${iso}`);
    if (ms === this.lastMs) this.random = (this.random + 1n) & ((1n << 80n) - 1n);
    else this.random = BigInt(`0x${randomBytes(10).toString("hex")}`);
    this.lastMs = ms;
    return encode(BigInt(ms), 10) + encode(this.random, 16);
  }
}

export function newUlid(now = new Date()): string {
  return new UlidFactory().next(now.toISOString());
}
