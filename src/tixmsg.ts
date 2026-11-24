// The messages of x2-tix, which the page and the box office write and read on the streams under
// /public/tix.  The app owns them: x2sdk 0.2.1 carried them as ams.SampTix*, and later SDKs
// do not.  Their wire layout is that of 0.2.1, byte for byte, so the records the streams hold
// read the same: an 8-byte header (the type, then the frame's length, each a little-endian
// u32), the fixed fields little-endian, and the variable-length client name in UTF-8 at the end.
//
//   ReqMsg    type 2041  a buyer asks for a seat, or 0 for the best free seat
//   ReplyMsg  type 2042  the box office answers one request: the seat sold, or ok:N
//   ResetMsg  type 2044  an operator opens a new sale; the box office echoes it among the replies
//   CrashMsg  type 2045  an operator crashes the box office for the demo; it echoes it, then dies
//
// NOTE: the types are numbers ams of x2 assigned; a tool of a later SDK that prints these
// records by type (x2read -format:ssim) may name them after another message.

export const REQ_TYPE = 2041
export const REPLY_TYPE = 2042
export const RESET_TYPE = 2044
export const CRASH_TYPE = 2045 // the app's own; x2sdk 0.2.1 has no such message

const HDR = 8 // type u32, length u32
const REQ_LEN = 20 // header, nonce u64, seat u32
const REPLY_LEN = 25 // header, nonce u64, want u32, seat u32, ok u8
const RESET_LEN = 16 // header, nonce u64
const CRASH_LEN = 16 // header, nonce u64

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export interface ReqMsg {
  nonce: bigint // the number the buyer picks to find its reply
  seat: number // the seat asked for, 1 to the seat count; 0 asks for the best free seat
  client: string // the buyer's name
}

export interface ReplyMsg {
  nonce: bigint // the nonce of the request this reply answers
  want: number // the seat the request asked for; 0 is the best free seat
  seat: number // the seat sold to the buyer; 0 when the request is refused
  ok: boolean // the seat is sold to this buyer
  client: string // the name of the buyer the request came from
}

export interface CrashMsg {
  nonce: bigint // the number the sender picks; the box office echoes it back
  client: string // the name of the sender
}

export interface ResetMsg {
  nonce: bigint // the number the sender picks; the box office echoes it back
  client: string // the name of the sender
}

function View(payload: Uint8Array): DataView {
  return new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
}

// A record of TYPE whose fixed part is LEN bytes, followed by CLIENT; FILL writes the fixed
// fields after the header.
function Frame(type: number, len: number, client: string, fill: (v: DataView) => void): Uint8Array {
  const name = encoder.encode(client)
  const ret = new Uint8Array(len + name.length)
  const v = View(ret)
  v.setUint32(0, type, true)
  v.setUint32(4, ret.length, true)
  fill(v)
  ret.set(name, len)
  return ret
}

// The client name of record PAYLOAD, whose fixed part is LEN bytes, up to the frame's length.
function ClientOf(payload: Uint8Array, len: number): string {
  const end = Math.min(View(payload).getUint32(4, true), payload.length)
  return decoder.decode(payload.subarray(len, Math.max(len, end)))
}

// The message type of record PAYLOAD, or 0 when it is too short to carry a header.
export function TypeOf(payload: Uint8Array): number {
  return payload.length >= HDR ? View(payload).getUint32(0, true) : 0
}

// Whether PAYLOAD is a whole message of TYPE: its header names TYPE and it holds the fixed part.
function Is(payload: Uint8Array, type: number, len: number): boolean {
  return TypeOf(payload) === type && payload.length >= len
}

export function ReqRecord(m: ReqMsg): Uint8Array {
  return Frame(REQ_TYPE, REQ_LEN, m.client, (v) => {
    v.setBigUint64(8, m.nonce, true)
    v.setUint32(16, m.seat, true)
  })
}

export function ReplyRecord(m: ReplyMsg): Uint8Array {
  return Frame(REPLY_TYPE, REPLY_LEN, m.client, (v) => {
    v.setBigUint64(8, m.nonce, true)
    v.setUint32(16, m.want, true)
    v.setUint32(20, m.seat, true)
    v.setUint8(24, m.ok ? 1 : 0)
  })
}

export function ResetRecord(m: ResetMsg): Uint8Array {
  return Frame(RESET_TYPE, RESET_LEN, m.client, (v) => v.setBigUint64(8, m.nonce, true))
}

export function CrashRecord(m: CrashMsg): Uint8Array {
  return Frame(CRASH_TYPE, CRASH_LEN, m.client, (v) => v.setBigUint64(8, m.nonce, true))
}

// The request record PAYLOAD holds, or null when it holds none.
export function ReqOf(payload: Uint8Array): ReqMsg | null {
  if (!Is(payload, REQ_TYPE, REQ_LEN)) return null
  const v = View(payload)
  return { nonce: v.getBigUint64(8, true), seat: v.getUint32(16, true), client: ClientOf(payload, REQ_LEN) }
}

// The reply record PAYLOAD holds, or null when it holds none.
export function ReplyOf(payload: Uint8Array): ReplyMsg | null {
  if (!Is(payload, REPLY_TYPE, REPLY_LEN)) return null
  const v = View(payload)
  return {
    nonce: v.getBigUint64(8, true),
    want: v.getUint32(16, true),
    seat: v.getUint32(20, true),
    ok: v.getUint8(24) !== 0,
    client: ClientOf(payload, REPLY_LEN),
  }
}

// The reset record PAYLOAD holds, or null when it holds none.
export function ResetOf(payload: Uint8Array): ResetMsg | null {
  if (!Is(payload, RESET_TYPE, RESET_LEN)) return null
  return { nonce: View(payload).getBigUint64(8, true), client: ClientOf(payload, RESET_LEN) }
}

// The crash record PAYLOAD holds, or null when it holds none.
export function CrashOf(payload: Uint8Array): CrashMsg | null {
  if (!Is(payload, CRASH_TYPE, CRASH_LEN)) return null
  return { nonce: View(payload).getBigUint64(8, true), client: ClientOf(payload, CRASH_LEN) }
}
