import { randomBytes, randomInt } from 'node:crypto';

/** The last ID's millisecond and counter, so IDs made in the same millisecond still increase. */
let last = { ms: 0, counter: 0 };

/**
 * Within one millisecond a 12-bit counter keeps IDs increasing (RFC 9562, method 1);
 * each new millisecond starts it at a random value in the lower half, leaving room.
 */
function nextStamp(now: number): { ms: number; counter: number } {
  const stamp = now > last.ms ? { ms: now, counter: randomInt(0, 0x800) } : { ms: last.ms, counter: last.counter + 1 };
  last = stamp.counter > 0xfff ? { ms: stamp.ms + 1, counter: 0 } : stamp;
  return last;
}

/**
 * UUIDv7: a 48-bit millisecond timestamp, a 12-bit counter, and random bits, so
 * IDs sort by creation time, even several in the same millisecond. DSQL has no
 * sequences, so the application generates every ID. Given a time (in tests), the
 * counter is random.
 */
export function uuidv7(at?: number): string {
  const bytes = randomBytes(16);
  const { ms, counter } = at === undefined ? nextStamp(Date.now()) : { ms: at, counter: randomInt(0, 0x1000) };
  bytes.writeUIntBE(ms, 0, 6);
  bytes[6] = 0x70 | (counter >> 8); // version 7, then the counter's high bits
  bytes[7] = counter & 0xff;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
