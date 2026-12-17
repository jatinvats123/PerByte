// Binary data frames carrying stream payload over the tunnel:
//
//   0       1               5
//   ┌───────┬───────────────┬──────────────────────────┐
//   │ kind  │ streamId u32  │ payload (≤ MAX_PAYLOAD)   │
//   └───────┴───────────────┴──────────────────────────┘
//
// kind 0x01 = DATA. Only payload bytes count toward metering on either side.

export const FRAME_DATA = 0x01;
export const FRAME_HEADER = 5;
export const MAX_PAYLOAD = 64 * 1024;

export interface DataFrame {
  streamId: number;
  payload: Uint8Array;
}

export function encodeData(streamId: number, payload: Uint8Array): Uint8Array {
  if (!Number.isInteger(streamId) || streamId < 1 || streamId > 0xffff_ffff) throw new RangeError(`bad streamId ${streamId}`);
  if (payload.length > MAX_PAYLOAD) throw new RangeError(`payload ${payload.length} > ${MAX_PAYLOAD}; split it with chunk()`);
  const out = new Uint8Array(FRAME_HEADER + payload.length);
  out[0] = FRAME_DATA;
  new DataView(out.buffer).setUint32(1, streamId, false);
  out.set(payload, FRAME_HEADER);
  return out;
}

/** Returns null for frames that are too short or of an unknown kind (callers drop the connection). */
export function decodeData(frame: Uint8Array): DataFrame | null {
  if (frame.length < FRAME_HEADER || frame[0] !== FRAME_DATA) return null;
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const streamId = view.getUint32(1, false);
  if (streamId === 0) return null;
  return { streamId, payload: frame.subarray(FRAME_HEADER) };
}

/** Splits a buffer into ≤ MAX_PAYLOAD views (no copies). */
export function* chunk(buf: Uint8Array, size = MAX_PAYLOAD): Generator<Uint8Array> {
  for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, Math.min(buf.length, i + size));
}
