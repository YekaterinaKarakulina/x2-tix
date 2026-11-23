// Copyright (C) 2026 AlgoX2 Corp
//
// License: Apache
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//
// Target: tslib_x2cli (custom) -- The TypeScript client of X2: the x2cli library, its loop, its tools and its tests
// Source: ts/lib_x2cli/x2cli.ts
//

// The TypeScript x2cli library: the client's protocol logic, a state machine
// that holds no socket, no clock and no timer.
//
// Its inputs are calls.  The app's requests are start(), open(), closeOpen(),
// fetch(), fetchAbort(), publish(), publishAck(), sync(), closeStream(),
// send(), readPause() and leave(); each returns at once, with the Refusal when
// the x2cli library refuses it.  The loop that runs the library reports what
// happened to the connection and the clock with dialed(), lost(), badFrame()
// and tick(), and hands it each gateway frame with frame().
//
// Its outputs are what a call made, in order, and the loop takes them with
// take() after each call: a frame for the gateway, an event for the app (a UA
// message), or an order for the loop, to dial or to hang up.
//
// The behavior is the x2cli contract (txt/x2/x2cli.md), at the revision that
// CONTRACT states, which is taken from lib_x2cli.  The producer owns its
// seqnos and replays them after a reopen from the eof that UAOpenedMsg
// reports, the x2cli library keeps no copy of a record it sent, and a fetch
// carries the reader's position consumed across connections.  Each wire
// action is one method, commented with the lib_x2cli call or hook it stands
// for.
import * as x2 from "../gen/x2_gen";
import * as ams from "../gen/ams_gen";
import * as algo from "../gen/algo_gen";
import * as lib_x2prot from "../gen/lib_x2prot_gen";
import { Appmsg_type_Enum } from "../gen/x2db_gen";
import { ReadTuple } from "./algo_lib";
import { GetOpenacrFirstRow, GetSchemaId, ReadAppmsgType, ReadMsg, SchemaIdText } from "./lib_x2prot";

// The revision of the x2cli contract (txt/x2/x2cli.md) that this x2cli
// library keeps.
export const CONTRACT = 9;

// The first value of the x2cli library's own request ids.  The app keeps its
// ids below.
export const CLI_ID_BASE = 1n << 40n;

// What the x2cli library is made with, in place of lib_x2cli's Init and its
// Cmdline fields (txt/x2/x2cli.md, Starting, connecting and ending).
export interface Config {
  proc_id: number; // the proc id of the library's own request ids, and src of each Seqmsg
  ngw: number; // gateways the loop dials in turn; 0 reads as 1
  hb: boolean; // ask for heartbeats
  hbtimeout: number; // the idle-drop deadline to ask for, in seconds; 0 keeps the gateway's
  pubcredit: boolean; // ask for pubcredit and count publishes against it
  conn_max_retry: number; // passes over the rotation per outage
  conn_backoff: bigint; // the least time between two dials of one gateway, in ns
  conn_timeout: bigint; // the time a dial has to answer, in ns; 0 waits forever
  fsid: Uint8Array; // the 16 bytes of the filesystem the cluster must name; zero takes the first one named
  token: string; // bearer token; empty logs in with no credentials
  env?: string; // the cluster a connect answer must name before the login goes out; empty or absent checks none
}

// Why the x2cli library refused a request, the generated x2.Refusal: WHY, an
// x2.Refusal_why_Enum value, and for a publish SEQ, the first record that did
// not go out; 0 for every other request.
export type Refusal = x2.Refusal;

// The axis that a stream id names, which a fetch of the id reads and whose
// positions it counts.
export type Axis = "part" | "stream" | "lane";

// One output of a call, in the order the x2cli library made them.  A "gw"
// frame goes to the gateway on the current connection, and an "event" is a UA
// message for the app.  "dial" orders the loop to dial the gateway after the
// one it dialed last, and "hangup" to close the connection or the dial it
// holds.
export type Output = { kind: "gw"; frame: Uint8Array } | { kind: "event"; frame: Uint8Array } | { kind: "dial" } | { kind: "hangup" };

// Heartbeat cadence and the silence that drops a connection, in ns.  A tick
// more than TICK_GAP after the one before it restarts the silence count.
const SEC = 1000000000n;
const HB_EVERY = SEC;
const HB_SILENCE = 10n * SEC;
const TICK_GAP = 2n * SEC;

// An absent position: all-ones on every axis.
const SEQ_NONE = 0xffffffffffffffffn;

// The absent partition, stream and lane axes of a stream id.
const ID_NONE = new x2.StreamId();
const PART_NONE = ID_NONE.part;
const STREAM_NONE = ID_NONE.stream;
const LANE_NONE = ID_NONE.lane;

// The gateway messages the x2cli library sends itself, which send() may not
// carry.
const CLI_OWNED = new Set<number>([
  x2.x2_Msgtype.UGConnectMsg,
  x2.x2_Msgtype.UGAuthMsg,
  x2.x2_Msgtype.HbMsg,
  x2.x2_Msgtype.UGOpenStreamMsg,
  x2.x2_Msgtype.UGCloseStreamMsg,
  x2.x2_Msgtype.UGPubMsg,
  x2.x2_Msgtype.Seqmsg,
  x2.x2_Msgtype.UGSyncMsg,
  x2.x2_Msgtype.UGPubcreditMsg,
  x2.x2_Msgtype.UGFetchMsg,
  x2.x2_Msgtype.UGEndRequestMsg,
]);

// The gateway frames that can change a stream's holds, roles or the opens
// out, after which the x2cli library forgets the streams nothing holds (tidy).
// The app's opens, releases, closes and leave, and the loop's reports of the
// connection, tidy too.
const HOLD_FRAMES = new Set<number>([
  x2.x2_Msgtype.GUConnectMsg,
  x2.x2_Msgtype.GUAuthMsg,
  x2.x2_Msgtype.GUOpenStreamResponseMsg,
  x2.x2_Msgtype.GUEndRequestMsg,
  x2.x2_Msgtype.GUErrorMsg,
  x2.x2_Msgtype.GUCloseStreamMsg,
]);

// The x2cli library's phase.  "waiting" has no connection and no dial out: a
// dial waits for its gateway's backoff, or the library has not dialed yet
// after a loss.
type Phase = "init" | "waiting" | "dialing" | "connecting" | "authing" | "live" | "ended";

// One open the app made with open(), under the app's request id.
interface AppOpen {
  id: x2.RequestId;
  key: string; // ReqKey(id)
  mode: number; // x2 Openmode
  replica: string;
  name: string; // path or pattern, as the app gave it
  out: boolean; // sent on the current connection, its end not yet in
  ended: boolean; // the gateway ended it once
  closing: boolean; // the app ended it with closeOpen() before its end
  answered: Set<bigint>; // the keys of the streams the gateway answered it with
  releasedAt: number; // the library's act count when the app released it, 0 before
}

// A held stream: one the gateway answered for an open, kept until nothing
// holds it and nothing out could answer it.  It is the model's writer, or the
// stream a reader fetches, by the stream's id with the lane taken off.  The
// gateway holds a stream once per session, with a read role and a write role,
// so every open that selected the stream holds it.  The stream records which
// roles the x2cli library holds, live or to be reopened at the next login.
// The holders of a role are the opens through it (a read open through read, a
// lane or append open through write) and the owed close, which holds the
// stream through every role the library holds until the gateway answers it.
interface Stream {
  key: bigint; // KeyOf(the id the gateway answered)
  sid: x2.StreamId; // the same id, as events carry it
  name: string; // the stream's resolved name
  holders: AppOpen[]; // the opens that hold it, in the order they were answered
  writeHeld: boolean; // the library holds the write role, live or to be reopened, from a lane or append answer
  readHeld: boolean; // the library holds the read role, live or to be reopened, from a read answer
  wsid: x2.StreamId | null; // the write handle while the write role is open on the connection
  readOn: boolean; // the read role is open on the current connection
  syncOwed: boolean; // a sync() the gateway has not answered
  syncOut: boolean; // that sync is out on the current connection
  closeOwed: boolean; // a closeStream() the gateway has not answered
  closeOut: boolean; // that close is out on the current connection
  closeWrite: boolean; // the owed close holds the stream through the write role
  closeRead: boolean; // the owed close holds the stream through the read role
  gk: boolean; // the gateway holds the stream open on the connection: an answer for it came, and no close of it was answered
  relApp: boolean; // the app acted last on the stream's holds, by a release or its close; else a gateway close or a refused reopen did
  gwAt: number; // the library's act count when a gateway close or a refused reopen last removed a hold, or the app's close went out
  next: bigint; // the write role's next position: the eof of the answer that granted it, past every record published since
  gone: boolean; // the library forgot it
  reopening: [number, number]; // the library's reopens of the read [0] and write [1] role out, refused or not
  ord: number; // the order it was first answered in, among the streams held
}

// A fetch the x2cli library carries for the app, under the app's request id.
interface Fetch {
  id: x2.RequestId;
  key: string; // ReqKey(id)
  sid: x2.StreamId; // the id the app fetched: a stream, a partition or a lane
  axis: Axis; // the axis that sid names
  stream: Stream; // the held stream the fetch is on
  pos: bigint; // the position consumed: the next one wanted
  end: bigint; // the end of the range, exclusive
  flags: x2.FetchFlags;
  out: boolean; // sent on the current connection
  aborting: boolean; // a fetchAbort() is out on the current connection
  abortText: string; // the text of that abort
}

// A request out on the current connection, by the key of its request id.
type Req =
  | { kind: "open"; open: AppOpen }
  | { kind: "reopen"; stream: Stream; write: boolean; refused: boolean; answered: boolean; heard: boolean; reason: x2.Reason; text: Uint8Array }
  | { kind: "fetch"; fetch: Fetch }
  | { kind: "withhold" } // the second end of an abort that crossed its fetch's end
  | { kind: "dead"; own: boolean }; // a fetch the library killed, its own end (own) and the abort's answer still to come

// The pubcredit grant of one partition on the current connection.
interface Grant {
  limit: bigint; // the publish bytes the gateway takes; never falls
  count: bigint; // publish bytes sent
  window: bigint; // the first limit
  asked: bigint; // the limit the count was last reported under; -1 none
}

// A frame from a gateway that the x2cli library must refuse.
class ProtocolError extends Error {}

// The key of request id ID: its proc id and value.
function ReqKey(id: x2.RequestId): string {
  return `${id.proc_id.value}:${id.value}`;
}

// TRUE when ID names no request: proc id 0, which the gateway's default
// request id carries on the refusal of a request that has none.
function NullReqQ(id: x2.RequestId): boolean {
  return id.proc_id.value === 0;
}

// The key of stream id SID.  An id with a stream axis loses its lane, which
// turns a lane writer's handle into the stream's id.  A partition or a lane
// keeps its id, since it has no stream axis to fall back on.
function KeyOf(sid: x2.StreamId): bigint {
  const ret = new x2.StreamId(sid.value);
  if (ret.stream !== STREAM_NONE) {
    ret.lane = LANE_NONE;
  }
  return ret.value;
}

// TRUE when an open in MODE asks for the write role: lane, append or held.
function WriteModeQ(mode: number): boolean {
  return mode !== x2.OpenmodeEnum.read;
}

// The partition of stream id SID: SID with its stream and lane axes absent.
function PartOf(sid: x2.StreamId): x2.StreamId {
  const ret = new x2.StreamId();
  ret.part = sid.part;
  return ret;
}

// The axis that stream id SID names: a lane id, which has a lane, names its
// lane; an id with a partition and no stream names the partition; every other
// id names its stream.
export function AxisOf(sid: x2.StreamId): Axis {
  let ret: Axis = "stream";
  if (sid.lane !== LANE_NONE) {
    ret = "lane";
  } else if (sid.stream === STREAM_NONE && sid.part !== PART_NONE) {
    ret = "part";
  }
  return ret;
}

// The position on axis AXIS of a message whose positions on the partition,
// the stream and the lane are PART_SEQ, STREAM_SEQ and LANE_SEQ.  A fetch
// takes a record by its position on the axis of the id fetched (AxisOf), and
// the Client reports each message's position on that axis.
export function AxisSeq(axis: Axis, part_seq: bigint, stream_seq: bigint, lane_seq: bigint): bigint {
  return axis === "lane" ? lane_seq : axis === "part" ? part_seq : stream_seq;
}

// The null stream id, every axis absent, which an event carries for no
// stream.  Zero is a real id: partition 0, stream 0, lane 0.
function NullSid(): x2.StreamId {
  return new x2.StreamId();
}

// TRUE when ID cannot be an app's request id: proc id 0, which the gateway's
// default id carries, or a value at or above 2^40, which the x2cli library's
// ids take.
function ReservedQ(id: x2.RequestId): boolean {
  return id.proc_id.value === 0 || id.value >= CLI_ID_BASE;
}

// TRUE when A and B hold the same bytes.
function SameBytesQ(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// TRUE when every byte of BYTES is zero: an absent fsid.
function ZeroQ(bytes: Uint8Array): boolean {
  return bytes.every((b) => b === 0);
}

// Encode MSG with ENC into a new buffer of CAP bytes and return the frame.
function Enc<T>(enc: (view: DataView, offset: number, msg: T) => number, msg: T, cap: number): Uint8Array {
  const buf = new Uint8Array(cap);
  const n = enc(new DataView(buf.buffer), 0, msg);
  return buf.subarray(0, n);
}

// The room text of length N needs in an encoded frame: 3 bytes a UTF-16 unit.
function TextCap(text: string): number {
  return 3 * text.length;
}

// The frames of BYTES, back to back, or null when a length runs past the end
// or below the 8-byte header.
function Concat(parts: Uint8Array[]): Uint8Array {
  const ret = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    ret.set(p, at);
    at += p.length;
  }
  return ret;
}

function SplitFrames(bytes: Uint8Array): Uint8Array[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ret: Uint8Array[] = [];
  let off = 0;
  let ok = true;
  while (ok && off < bytes.length) {
    const len = off + 8 <= bytes.length ? view.getUint32(off + 4, true) : 0;
    ok = len >= 8 && off + len <= bytes.length;
    if (ok) {
      ret.push(bytes.subarray(off, off + len));
      off += len;
    }
  }
  return ok ? ret : null;
}

// Decode a gateway frame of LENGTH bytes in VIEW with DEC, whose fixed part is
// SIZE bytes.  A frame too short for its type, or one the decoder runs off the
// end of, does not decode, which is a protocol error.
function Dec<T>(view: DataView, length: number, size: number, dec: (view: DataView, offset: number) => T): T {
  if (length < size) {
    throw new ProtocolError("message does not decode");
  }
  try {
    return dec(view, 0);
  } catch (e) {
    if (e instanceof RangeError) {
      throw new ProtocolError("message does not decode");
    }
    throw e;
  }
}

// A layout the app registered (lib_x2cli's FAppmsg): its id, the app's own
// type number of its message, and the cluster's number once the office gives
// one, or the refusal that says why it has none.  A layout with neither is
// asked for under ASK, a request id of the library's, while the ask is out.
class AppmsgReg {
  type = 0;
  error = "";
  // the first stderr line of the ask; the refusal when no row answers
  refusal = "";
  ask: x2.RequestId | null = null;
  constructor(
    public id: Uint8Array,
    public local: number,
    public ctype: string,
  ) {}

  // Whether the layout has a number or a refusal.
  settledQ(): boolean {
    return this.type !== 0 || this.error !== "";
  }
}

// The X2 wrappers an app message may ride inside, each carrying one message
// as its last member, with the decoder of its payload.
const WRAPPER: Record<number, (view: DataView, offset: number) => { payload: Uint8Array }> = {
  [x2.x2_Msgtype.KeyedMsg]: x2.KeyedMsg_Decode,
  [x2.x2_Msgtype.EventTimeMsg]: x2.EventTimeMsg_Decode,
  [x2.x2_Msgtype.HeadersMsg]: x2.HeadersMsg_Decode,
};

// The frame at the head of BUF, or null when BUF does not start with one.
function HeadFrame(buf: Uint8Array): Uint8Array | null {
  const n = buf.length >= 8 ? new DataView(buf.buffer, buf.byteOffset).getUint32(4, true) : 0;
  return n >= 8 && n <= buf.length ? buf.subarray(0, n) : null;
}

// The type of the frame at the head of BUF.
function FrameType(buf: Uint8Array): number {
  return new DataView(buf.buffer, buf.byteOffset).getUint32(0, true);
}

// The offset in MSG of the outermost app message it carries: the message
// inside its X2 wrappers (lib_x2cli's UnwrapMsg), or 0 when it wraps nothing.
// The payload is each wrapper's last member, so it ends where the wrapper does.
export function OutermostAt(msg: Uint8Array): number {
  let at = 0;
  for (;;) {
    const frame = HeadFrame(msg.subarray(at));
    const dec = frame ? WRAPPER[FrameType(frame)] : undefined;
    let inner = -1;
    if (frame && dec) {
      try {
        const payload = dec(new DataView(frame.buffer, frame.byteOffset, frame.length), 0).payload;
        inner = HeadFrame(payload) ? frame.length - payload.length : -1;
      } catch {
        inner = -1;
      }
    }
    if (inner < 0) {
      return at;
    }
    at += inner;
  }
}

export class X2cli {
  cfg: Config;
  ngw: number; // gateways in the loop's rotation, at least 1
  fsid: Uint8Array; // the fsid every connect answer must name; zero until the first
  phase: Phase = "init";
  outputs: Output[] = []; // the outputs made since the loop last took them
  refused: Refusal | undefined = undefined; // the refusal of the request under way
  now = 0n; // the last tick's time, ns
  prevTick = 0n; // the tick before it
  clock = false; // a tick came: the clock has started
  nextCliId = CLI_ID_BASE; // the value of the library's next request id

  // The dial rotation and the retry budget (ReconnectOrExit).
  gwLast = -1; // the gateway dialed last
  dialAtGw: (bigint | undefined)[] = []; // when each gateway was dialed last
  dialAt = 0n; // when the dial out was made
  ntried = 0; // gateways tried in the current pass
  nretry = 0; // passes spent in the current outage
  failed = new Set<number>(); // the gateways that failed before the first login
  loggedIn = false; // the library logged in once
  unreachable = false; // the library sent UAUnreachableMsg

  // The connection and its login.
  connect: x2.GUConnectMsg | null = null; // the connect answer
  announced: string | null = null; // the cluster a connect answer named when it was not cfg.env, which ended the library
  hbOn = false; // heartbeats asked for and granted
  lastIn = 0n; // when silence started being counted
  lastHb = 0n; // when the library last sent a heartbeat
  paused = false; // the app holds the input (readPause)

  // What the library holds, each in the order it was made.
  opens = new Map<string, AppOpen>(); // by ReqKey
  streams = new Map<bigint, Stream>(); // by KeyOf, in the order first answered
  fetches = new Map<string, Fetch>(); // by ReqKey
  fetchAt = new Map<bigint, Fetch>(); // the same fetches by the stream id fetched, one per id
  nanswer: [number, number] = [0, 0]; // opens not ended that ask for the read [0] or write [1] role
  nreopen = 0; // the library's reopens out
  nstream = 0; // streams first answered so far, which orders them (Stream.ord)
  dirty = new Set<Stream>(); // streams whose holds, roles or reopens changed since the last tidy
  dirtyAll = false; // every stream's may have: the connection was lost
  unsettled = new Set<Stream>(); // streams whose holds, roles or reopens changed since the last settle
  waiting = new Set<Stream>(); // streams a settle or tidy left waiting only on the app's opens not ended
  check = typeof process !== "undefined" && !!process.env?.X2CLI_CHECK; // tidy checks it skipped no stream due one

  // What the current connection carries.
  reqs = new Map<string, Req>(); // requests out, by ReqKey
  closesOut = new Map<bigint, boolean[]>(); // closes out by stream key, oldest first: whether the app hears each answer
  syncQ: { key: bigint; stray: boolean }[] = []; // syncs out, oldest first; a stray's answer is dropped
  grants = new Map<bigint, Grant>(); // pubcredit, by partition id
  roomMarks: Stream[] = []; // streams refused for room, in the order marked
  nact = 0; // acts on holds so far, which orders the app's against the gateway's (D-8)
  appmsgs: AppmsgReg[] = []; // the layouts the app registered, in the order it registered them

  // Make an x2cli library from CONFIG.  It does nothing until start().
  constructor(config: Config) {
    this.cfg = { ...config, fsid: new Uint8Array(config.fsid) };
    this.ngw = Math.max(1, config.ngw);
    this.fsid = new Uint8Array(config.fsid);
  }

  // Take the outputs that the calls since the last take() made, in order.
  take(): Output[] {
    const ret = this.outputs;
    this.outputs = [];
    return ret;
  }

  // ---------------------------------------------------------------------------
  // The app's requests

  // Start the x2cli library (BeginConnect): it orders the loop to dial
  // gateway 0.  A start on a running library does nothing.
  start(): Refusal | undefined {
    return this.request(true, true, 0n, () => {
      if (this.phase === "init") {
        this.ntried = 0;
        this.nretry = 0;
        this.dialNext();
      }
    });
  }

  // Open every stream that NAME selects, in MODE (an x2.OpenmodeEnum) and
  // REPLICA, under the app's request id ID (OpenStream).  The open goes out at
  // once on a logged-in connection, and at the next login otherwise.  Each
  // stream answers with UAOpenedMsg, and UAOpenEndMsg ends the open.
  open(id: x2.RequestId, mode: number, replica: string, name: string): Refusal | undefined {
    return this.request(false, true, 0n, () => this.onOpen(id, mode, replica, name));
  }

  // End the app's open ID (CloseOpen), which lets go of every stream it
  // holds.
  closeOpen(id: x2.RequestId): Refusal | undefined {
    return this.request(false, true, 0n, () => this.onCloseOpen(id));
  }

  // Read positions [BEG, END) of SID, a held stream, partition or lane, under
  // the app's request id ID, with FLAGS (Fetch).  An END of 2^64-1 reads the
  // live tail.  UARecordsMsg brings the records, and UAFetchEndMsg ends it.
  fetch(id: x2.RequestId, sid: x2.StreamId, beg: bigint, end: bigint, flags: x2.FetchFlags): Refusal | undefined {
    return this.request(false, false, 0n, () => this.onFetch(id, sid, beg, end, flags));
  }

  // End the fetch ID with TEXT (FetchAbort), or send the end of a request the
  // app sent with send(), such as a watch.
  fetchAbort(id: x2.RequestId, text: string): Refusal | undefined {
    return this.request(false, false, 0n, () => this.onFetchAbort(id, text));
  }

  // Publish the records in PAYLOAD, frames back to back, on held writer SID,
  // record k at seqno SEQ + k (PublishSeqmsg per record).  A refusal names the
  // first record that did not go out.
  publish(sid: x2.StreamId, seq: bigint, payload: Uint8Array): Refusal | undefined {
    return this.request(false, false, seq, () => this.onPublish(sid, seq, payload));
  }

  // Publish the messages in PAYLOAD with an ack under the app's request id ID,
  // on held writer SID (PubWrite of a UGPubMsg).  UAAckedMsg or
  // UARejectedMsg answers it.
  publishAck(id: x2.RequestId, sid: x2.StreamId, payload: Uint8Array): Refusal | undefined {
    return this.request(false, false, 0n, () => this.onPublishAck(id, sid, payload));
  }

  // Ask where held writer SID's stream ends once every publish sent before is
  // sequenced (Sync).  UASyncEndMsg ends every sync the library takes.
  sync(sid: x2.StreamId): Refusal | undefined {
    return this.request(false, false, 0n, () => this.onSyncReq(sid));
  }

  // Close held stream SID (CloseStream).  UAClosedMsg userreq answers it once
  // the stream's publishes are sequenced.
  closeStream(sid: x2.StreamId): Refusal | undefined {
    return this.request(false, true, 0n, () => this.onCloseStreamReq(sid));
  }

  // Send MSG, one x2 message, to the gateway as it is: a query, a command, a
  // watch, or anything else the library does not format itself.
  send(msg: Uint8Array): Refusal | undefined {
    return this.request(false, false, 0n, () => this.onSend(msg));
  }

  // Hold the gateway's input while PAUSED, and release it after (ReadPause).
  // The loop stops reading the connection, and the library stops counting
  // silence.  The library takes it before start() as well.
  // Register TEXT, the canonical text of an openacr layout of one of the app's
  // messages (AppmsgRegister), and return at once.  The library asks the
  // office for the layout's number once the connection is logged in, and the
  // app hears UAAppmsgMsg when the layout gets its number or a refusal.  The
  // layout must already be on /sys/schema.  Registering a layout again asks
  // nothing more, unless the office refused it: a refusal can be transient,
  // such as a timeout, or end once an operator stores the layout or grants the
  // capability, so the app asks again by registering the layout again, and
  // hears UAAppmsgMsg a second time.  A layout of a type number outside the
  // app's numbers, and a second layout of a type number the app registered
  // already, are refused at once and for good, through UAAppmsgMsg.  The call
  // is refused why 1 before start() and after the end, and why 3 when TEXT
  // starts with no gendb.msg row.  A publish of a registered layout's message
  // is refused why 9 until the layout has its number.
  appmsgRegister(text: string): Refusal | undefined {
    return this.request(false, false, 0n, () => this.onAppmsgRegister(text));
  }

  // The cluster's type number of the outermost app message in MSG
  // (AppmsgClusterType): its own type when that is a number of the cluster's
  // range, the number the office gave it when the app registered its layout,
  // or 0 when it is neither.
  appmsgClusterType(msg: Uint8Array): number {
    const leaf = HeadFrame(msg.subarray(OutermostAt(msg)));
    const typ = leaf ? FrameType(leaf) : 0;
    if (typ >= Appmsg_type_Enum.first) {
      return typ;
    }
    return this.appmsgLocal(typ)?.type ?? 0;
  }

  readPause(paused: boolean): Refusal | undefined {
    return this.request(true, false, 0n, () => {
      this.paused = paused;
    });
  }

  // End the x2cli library on purpose (Leave): it hangs up, and UAEndedMsg
  // says Success.
  leave(): Refusal | undefined {
    return this.request(false, true, 0n, () => this.end(x2.ReasonEnum.Success));
  }

  // Run the app's request BODY and return its refusal, or undefined when the
  // library carried it.  Every request is refused not_running after the
  // library ended, and before start() unless EARLY says the library takes it
  // then.
  // SEQ is the seq that a refusal for not running names, a publish's first
  // record.  HOLD says the request can change what holds a stream, after which
  // the library forgets the streams nothing holds (tidy).
  request(early: boolean, hold: boolean, seq: bigint, body: () => void): Refusal | undefined {
    this.refused = undefined;
    if (this.endedQ() || (this.phase === "init" && !early)) {
      this.refuse(x2.Refusal_why_Enum.not_running, seq);
    } else {
      body();
      if (hold && !this.endedQ()) {
        this.tidy();
      }
    }
    const ret = this.refused;
    this.refused = undefined;
    return ret;
  }

  // ---------------------------------------------------------------------------
  // The loop's reports

  // The dial that the library ordered finished, connected when OK is set
  // (Connect).
  dialed(ok: boolean) {
    this.report(() => this.onDialed(ok));
  }

  // The connection that came up ended: its end of file.
  lost() {
    this.report(() => this.onLost());
  }

  // The loop could not frame the connection's bytes (in_ScanMsg refuses a
  // length), which the library takes as a lost connection.
  badFrame() {
    this.report(() => this.onLost());
  }

  // The clock reads NOW, in ns.
  tick(now: bigint) {
    if (!this.endedQ()) {
      this.onTick(now);
    }
  }

  // Run the loop's report BODY, which can change what holds a stream, unless
  // the library ended, which takes no report.
  report(body: () => void) {
    if (!this.endedQ()) {
      body();
      if (!this.endedQ()) {
        this.tidy();
      }
    }
  }

  // Take one gateway frame FRAME, which the loop cut from the connection
  // (cd_conn_read_Step).  A frame that a gateway should not have sent ends the
  // library with a protocol error.  The library takes a frame only while it
  // has a connection that came up.
  frame(frame: Uint8Array) {
    if (this.connQ() && frame.length >= 8) {
      const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      const type = view.getUint32(0, true);
      try {
        this.onGw(view, type, frame);
        // only the frames that open, release, close or lose something can
        // change what holds a stream; records, gaps, acks, grants, syncs and
        // heartbeats cannot, and they are the bulk of the traffic
        if (HOLD_FRAMES.has(type) && !this.endedQ()) {
          this.tidy();
        }
      } catch (e) {
        if (e instanceof ProtocolError) {
          this.end(x2.ReasonEnum.Protocol_error);
        } else {
          throw e;
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Output

  // Queue FRAME as the next frame for the gateway.
  out(frame: Uint8Array) {
    this.outputs.push({ kind: "gw", frame });
  }

  // Queue the UA message FRAME as the next event for the app.
  tell(frame: Uint8Array) {
    this.outputs.push({ kind: "event", frame });
  }

  // Order the loop to dial the next gateway.
  orderDial() {
    this.outputs.push({ kind: "dial" });
  }

  // Order the loop to hang up the connection or the dial it holds.
  orderHangup() {
    this.outputs.push({ kind: "hangup" });
  }

  // A fresh request id of the library's own: the config's proc id, from 2^40
  // up (NextLibRequestId).
  cliId(): x2.RequestId {
    const ret = new x2.RequestId(new ams.ProcId(this.cfg.proc_id), this.nextCliId);
    this.nextCliId++;
    return ret;
  }

  // Refuse the request under way for reason WHY, naming SEQ, the first record
  // of a publish that did not go out.
  refuse(why: x2.Refusal_why_Enum, seq = 0n) {
    this.refused = { why, seq };
  }

  // TRUE once the library ended, after UAEndedMsg.
  endedQ(): boolean {
    return this.phase === "ended";
  }

  // TRUE while the library has a connection that came up.
  connQ(): boolean {
    return this.phase === "connecting" || this.phase === "authing" || this.phase === "live";
  }

  // End the library for REASON, the x2.Reason that UAEndedMsg carries to the
  // app.  The library hangs up the connection or the dial it holds, tells the
  // app the connection is gone when one was up, and sends UAEndedMsg.  It takes
  // no input after this.
  end(reason: x2.ReasonEnum) {
    if (this.connQ() || this.phase === "dialing") {
      this.orderHangup();
    }
    if (this.connQ()) {
      this.tell(Enc(x2.UADisconnectedMsg_Encode, new x2.UADisconnectedMsg(), 16));
    }
    this.phase = "ended";
    for (const s of this.streams.values()) {
      this.syncEnd(s, x2.UASyncEndMsg_why_Enum.x2cli_ended);
    }
    this.tell(Enc(x2.UAEndedMsg_Encode, new x2.UAEndedMsg(new x2.Reason(reason)), 16));
  }

  // ---------------------------------------------------------------------------
  // The dial rotation and the retry budget

  // Dial the gateway after the one dialed last, wrapping at ngw, as soon as
  // its backoff allows.  Until then the library waits, and a tick dials it.
  dialNext() {
    const gw = (this.gwLast + 1) % this.ngw;
    const last = this.dialAtGw[gw];
    if (last === undefined || this.now - last >= this.cfg.conn_backoff) {
      this.gwLast = gw;
      this.dialAtGw[gw] = this.now;
      this.dialAt = this.now;
      this.phase = "dialing";
      this.orderDial();
    } else {
      this.phase = "waiting";
    }
  }

  // A dial failed, or a connection ended, for reason WHY:
  // spend from the retry budget (ReconnectOrExit).  A pass ends after ngw
  // gateways, and each pass spends one of conn_max_retry.  With none left the
  // library ends.  Before the first login, the failure that leaves no gateway
  // of the rotation untried tells the app with UAUnreachableMsg, once; the
  // library goes on dialing.
  retry(why: x2.UAUnreachableMsg_why_Enum) {
    if (!this.loggedIn) {
      this.failed.add(this.gwLast);
      if (!this.unreachable && this.failed.size >= this.ngw) {
        this.unreachable = true;
        this.tell(Enc(x2.UAUnreachableMsg_Encode, new x2.UAUnreachableMsg(why), 16));
      }
    }
    this.ntried++;
    if (this.ntried >= this.ngw && this.nretry >= this.cfg.conn_max_retry) {
      this.phase = "waiting";
      this.end(x2.ReasonEnum.Gateway_unreachable);
    } else {
      if (this.ntried >= this.ngw) {
        this.nretry++;
        this.ntried = 0;
      }
      this.dialNext();
    }
  }

  // ---------------------------------------------------------------------------
  // The requests at work

  // The request id ID is the app's to use for a new open or fetch: refuse the
  // request when the id is reserved (ReservedQ), or names an open or fetch the
  // library holds.
  idFreeQ(id: x2.RequestId): boolean {
    const key = ReqKey(id);
    const req = this.reqs.get(key);
    let ret = false;
    if (ReservedQ(id)) {
      this.refuse(x2.Refusal_why_Enum.reserved);
    } else if (this.opens.has(key) || this.fetches.has(key) || (req !== undefined && (req.kind === "withhold" || req.kind === "dead"))) {
      this.refuse(x2.Refusal_why_Enum.in_use);
    } else {
      ret = true;
    }
    return ret;
  }

  // The held stream that SID names, or null.
  streamOf(sid: x2.StreamId): Stream | null {
    return this.streams.get(KeyOf(sid)) ?? null;
  }

  // TRUE when the library holds no write role on stream S.
  readOnlyQ(s: Stream): boolean {
    return !s.writeHeld;
  }

  // TRUE when the gateway holds stream S open on the current connection, so a
  // fetch or a close of it goes out now.  Any answer opens it there, whichever
  // role it is for, since the gateway grants the read role on every open.
  onConnQ(s: Stream): boolean {
    return this.phase === "live" && s.gk;
  }

  // TRUE while the app's owed sync of stream S waits to go out: it is out on no
  // connection, and the library still holds the write role that it waits for.
  // The app made the sync before any close it owes on S, since sync() refuses a
  // sync while a close is owed, so that close goes out behind it (followups,
  // closeStream()).
  syncWaitQ(s: Stream): boolean {
    return s.syncOwed && !s.syncOut && s.writeHeld;
  }

  // The id a close or fetch of stream S names on the wire: the write handle
  // while there is one, else the stream's id.
  handleOf(s: Stream): x2.StreamId {
    return s.wsid ?? s.sid;
  }

  // The first open that holds stream S in the write role when WRITE is set,
  // else in the read role, or null.
  holderFor(s: Stream, write: boolean): AppOpen | null {
    return s.holders.find((o) => WriteModeQ(o.mode) === write) ?? null;
  }

  // open(): open every stream NAME selects (OpenStream), under the app's
  // request id ID.  It goes out at once on a logged-in connection, and at the
  // next login otherwise.
  onOpen(id: x2.RequestId, mode: number, replica: string, name: string) {
    if (this.idFreeQ(id)) {
      const open: AppOpen = {
        id,
        key: ReqKey(id),
        mode,
        replica: replica !== "" ? replica : "A",
        name,
        out: false,
        ended: false,
        closing: false,
        answered: new Set<bigint>(),
        releasedAt: 0,
      };
      this.opens.set(open.key, open);
      this.nanswer[WriteModeQ(open.mode) ? 1 : 0]++;
      if (this.phase === "live") {
        this.openSend(open);
      }
    }
  }

  // Send OPEN under the app's id (OpenSendDrain).
  openSend(open: AppOpen) {
    open.out = true;
    this.reqs.set(open.key, { kind: "open", open });
    const msg = new x2.UGOpenStreamMsg(open.id, new x2.Openmode(open.mode), open.replica, open.name);
    this.out(Enc(x2.UGOpenStreamMsg_Encode, msg, 64 + TextCap(open.name)));
  }

  // Send the literal open of held stream S, by its resolved name, under an id
  // of the library's (SendReopen).  With WRITE set it restores the write role,
  // in the mode and replica of the first open that holds the stream for
  // writing, or in append when only the owed close holds the role; otherwise
  // it restores the read role with a read open.
  reopenSend(s: Stream, write: boolean) {
    const id = this.cliId();
    const holder = this.holderFor(s, write);
    const mode = !write ? x2.OpenmodeEnum.read : holder ? holder.mode : x2.OpenmodeEnum.append;
    const replica = holder ? holder.replica : "A";
    this.reqs.set(ReqKey(id), { kind: "reopen", stream: s, write, refused: false, answered: false, heard: false, reason: new x2.Reason(), text: new Uint8Array(0) });
    s.reopening[write ? 1 : 0]++;
    this.nreopen++;
    const msg = new x2.UGOpenStreamMsg(id, new x2.Openmode(mode), replica, s.name);
    this.out(Enc(x2.UGOpenStreamMsg_Encode, msg, 64 + TextCap(s.name)));
  }

  // fetch(): read positions [BEG, END) of a held stream, partition or lane SID
  // under the app's id ID (Fetch).  The library carries one fetch per stream
  // id.  It sends the fetch when the stream is open on the connection, and
  // holds it until the stream opens again otherwise.
  onFetch(id: x2.RequestId, sid: x2.StreamId, beg: bigint, end: bigint, flags: x2.FetchFlags) {
    const s = this.streamOf(sid);
    if (!this.idFreeQ(id)) {
      // refused
    } else if (this.fetchAt.has(KeyOf(sid))) {
      // in use comes before unknown: the fetch on a stream the library forgot
      // goes on
      this.refuse(x2.Refusal_why_Enum.in_use);
    } else if (!s) {
      this.refuse(x2.Refusal_why_Enum.unknown);
    } else {
      const f: Fetch = {
        id,
        key: ReqKey(id),
        sid: new x2.StreamId(s.key),
        axis: AxisOf(new x2.StreamId(s.key)),
        stream: s,
        pos: beg,
        end,
        flags,
        out: false,
        aborting: false,
        abortText: "",
      };
      this.fetches.set(f.key, f);
      this.fetchAt.set(f.sid.value, f);
      if (this.onConnQ(s)) {
        this.fetchSend(f);
      }
    }
  }

  // The fetch the library carries on held stream S, or null.
  fetchOn(s: Stream): Fetch | null {
    const f = this.fetchAt.get(s.key);
    return f && f.stream === s ? f : null;
  }

  // Forget fetch F.
  fetchDrop(f: Fetch) {
    this.fetches.delete(f.key);
    if (this.fetchAt.get(f.sid.value) === f) {
      this.fetchAt.delete(f.sid.value);
    }
  }

  // Send fetch F from its position consumed to its end (StreamReread on a
  // reopen).
  fetchSend(f: Fetch) {
    f.out = true;
    this.reqs.set(f.key, { kind: "fetch", fetch: f });
    const msg = new x2.UGFetchMsg(f.id, f.sid, f.pos, f.end, new ams.ProcId(), f.flags);
    this.out(Enc(x2.UGFetchMsg_Encode, msg, 64));
  }

  // End fetch F for the app with retcode 1 now, because a refused read reopen
  // left its stream no reader.  A fetch out is aborted on the gateway, unless
  // the app's abort is out already, and what still arrives for it is dropped:
  // records and gaps find no fetch, and its ends are withheld (onEndRequest).
  fetchKill(f: Fetch) {
    const out = f.out && this.phase === "live";
    if (out && !f.aborting) {
      this.endRequestSend(f.id, "");
    }
    this.fetchEnd(f, 1, "");
    if (out) {
      this.reqs.set(f.key, { kind: "dead", own: false });
    }
  }

  // End fetch F for the app with RETCODE and TEXT, and forget it.
  fetchEnd(f: Fetch, retcode: number, text: string) {
    this.fetchDrop(f);
    this.reqs.delete(f.key);
    this.tell(Enc(x2.UAFetchEndMsg_Encode, new x2.UAFetchEndMsg(f.id, retcode, text), 64 + TextCap(text)));
  }

  // fetchAbort(): end the carried fetch ID (FetchAbort) with UGEndRequestMsg
  // and TEXT.  A fetch that is not out ends at once.  An id the library
  // carries no fetch under goes to the gateway as it is, which ends a watch or
  // a subscription the app sent with send().
  onFetchAbort(id: x2.RequestId, text: string) {
    const key = ReqKey(id);
    const f = this.fetches.get(key);
    const req = this.reqs.get(key);
    if (ReservedQ(id)) {
      this.refuse(x2.Refusal_why_Enum.reserved);
    } else if (this.opens.has(key) || (req !== undefined && (req.kind === "withhold" || req.kind === "dead")) || (f && f.aborting)) {
      this.refuse(x2.Refusal_why_Enum.in_use);
    } else if (f && f.out && !f.aborting) {
      f.aborting = true;
      f.abortText = text;
      this.endRequestSend(id, text);
    } else if (f && !f.out) {
      this.fetchEnd(f, 1, text);
    } else if (this.phase !== "live") {
      this.refuse(x2.Refusal_why_Enum.not_open);
    } else {
      this.endRequestSend(id, text);
    }
  }

  // Send UGEndRequestMsg for request ID with TEXT.
  endRequestSend(id: x2.RequestId, text: string) {
    this.out(Enc(x2.UGEndRequestMsg_Encode, new x2.UGEndRequestMsg(id, text), 64 + TextCap(text)));
  }

  // The held writer that SID names, or null after refusing the request: a
  // stream the library does not hold, one opened read, one not open on a
  // logged-in connection, or one whose close is owed.  SEQ is the first record
  // of a publish, which a refusal names since none of its records went out.
  writerOf(sid: x2.StreamId, seq = 0n): Stream | null {
    const s = this.streamOf(sid);
    let ret: Stream | null = null;
    if (!s) {
      this.refuse(x2.Refusal_why_Enum.unknown, seq);
    } else if (this.readOnlyQ(s)) {
      this.refuse(x2.Refusal_why_Enum.read_only, seq);
    } else if (this.phase !== "live" || !s.wsid || s.closeOwed || this.closesOut.has(s.key)) {
      // a close out on the connection, the app's or the library's own, takes
      // the write role the publish needs (C5)
      this.refuse(x2.Refusal_why_Enum.not_open, seq);
    } else {
      ret = s;
    }
    return ret;
  }

  // publish(): publish the records of PAYLOAD on held writer SID, record k at
  // seqno SEQ+k (PublishSeqmsg).  The producer numbers them.  Each goes out as
  // one Seqmsg on the current write handle while pubcredit has room; the first
  // that does not fit stops the publish, and the refusal, no_room, names it.
  onPublish(sid: x2.StreamId, seq: bigint, payload: Uint8Array) {
    const recs = SplitFrames(payload);
    // a payload that does not split is unknown (3), which the order checks
    // ahead of read only (7) and not open (2)
    const s = recs ? this.writerOf(sid, seq) : null;
    if (!recs) {
      this.refuse(x2.Refusal_why_Enum.unknown, seq);
    } else if (s && seq > s.next) {
      // past the next position: a gap behind a reopen the producer has not
      // replayed from
      this.refuse(x2.Refusal_why_Enum.past_next, seq);
    } else if (s && !this.appmsgOutQ(recs)) {
      this.refuse(x2.Refusal_why_Enum.unsettled, seq);
    } else if (s) {
      // the app's messages leave with the cluster's type numbers
      // in place, one record at a time, so a publish of any record count
      // passes no argument per record
      for (let k = 0; k < recs.length; k++) {
        recs[k] = this.appmsgOut(recs[k]);
      }
      let stop = false;
      for (let k = 0; !stop && k < recs.length; k++) {
        const at = seq + BigInt(k);
        const m = new x2.Seqmsg(s.wsid!, at, new ams.ProcId(this.cfg.proc_id), new algo.UnTime(this.now), recs[k]);
        const frame = Enc(x2.Seqmsg_Encode, m, 64 + recs[k].length);
        if (this.roomQ(s, frame)) {
          this.pubWrite(s, frame);
          s.next = at + 1n > s.next ? at + 1n : s.next;
        } else {
          this.pubStall(s);
          this.refuse(x2.Refusal_why_Enum.no_room, at);
          stop = true;
        }
      }
    }
  }

  // publishAck(): publish the messages of PAYLOAD as one UGPubMsg under the
  // app's id ID on the current write handle of SID (PubWrite), counted against
  // pubcredit as a whole.  The gateway answers it with one GUAckMsg.
  onPublishAck(id: x2.RequestId, sid: x2.StreamId, payload: Uint8Array) {
    if (this.idFreeQ(id)) {
      const s = this.writerOf(sid);
      const recs = SplitFrames(payload) ?? [];
      if (s && !this.appmsgOutQ(recs)) {
        this.refuse(x2.Refusal_why_Enum.unsettled);
      } else if (s) {
        // the app's messages leave with the cluster's type numbers
        if (recs.length > 0) {
          payload = Concat(recs.map((r) => this.appmsgOut(r)));
        }
        const m = new x2.UGPubMsg(new ams.ProcId(), id, s.wsid!, new algo.UnTime(this.now), payload);
        const frame = Enc(x2.UGPubMsg_Encode, m, 64 + payload.length);
        if (this.roomQ(s, frame)) {
          this.pubWrite(s, frame);
        } else {
          this.pubStall(s);
          this.refuse(x2.Refusal_why_Enum.no_room);
        }
      }
    }
  }

  // sync(): ask where held writer SID's stream ends once every publish sent
  // before it is sequenced (Sync).  It goes out when the stream is open on the
  // connection, and waits for the stream to open again otherwise.
  onSyncReq(sid: x2.StreamId) {
    const s = this.streamOf(sid);
    if (s && s.syncOwed) {
      this.refuse(x2.Refusal_why_Enum.in_use);
    } else if (!s) {
      this.refuse(x2.Refusal_why_Enum.unknown);
    } else if (this.readOnlyQ(s)) {
      this.refuse(x2.Refusal_why_Enum.read_only);
    } else if (s.closeOwed || this.closesOut.has(s.key)) {
      this.refuse(x2.Refusal_why_Enum.not_open);
    } else {
      s.syncOwed = true;
      if (this.phase === "live" && s.wsid) {
        this.syncSend(s);
      }
    }
  }

  // Send held stream S's owed sync on its write handle.
  syncSend(s: Stream) {
    s.syncOut = true;
    this.syncQ.push({ key: s.key, stray: false });
    this.out(Enc(x2.UGSyncMsg_Encode, new x2.UGSyncMsg(s.wsid!), 16));
  }

  // closeStream(): close held stream SID (CloseStream).  The close is owed
  // until the gateway answers it userreq, and until then it holds the stream
  // through every role the library holds, so a lost connection reopens those
  // roles and the close goes out with the stream's first answer.  It goes out
  // at once when the gateway holds the stream open on the connection, and
  // behind the app's sync of the stream while that sync waits to go out
  // (syncWaitQ), so the gateway reads the two in the order the app made them.
  // The close then goes out with the write answer that sends the sync, or at
  // the end of a refused write reopen, which drops the sync (followups).
  onCloseStreamReq(sid: x2.StreamId) {
    const s = this.streamOf(sid);
    if (!s) {
      this.refuse(x2.Refusal_why_Enum.unknown);
    } else if (s.closeOwed) {
      this.refuse(x2.Refusal_why_Enum.in_use);
    } else {
      s.closeOwed = true;
      s.closeWrite = s.writeHeld;
      s.closeRead = s.readHeld;
      s.relApp = true;
      if (this.onConnQ(s) && !this.syncWaitQ(s)) {
        this.appCloseSend(s);
      }
    }
  }

  // Send the app's owed close of held stream S.
  appCloseSend(s: Stream) {
    s.closeOut = true;
    this.closeSend(s.key, this.handleOf(s));
    // the app's close answers its acts on the stream so far, so a close the
    // library sends after it, of the stream a late answer opened again, is
    // quiet
    s.relApp = false;
    s.gwAt = ++this.nact;
  }

  // Send a close of the stream of key KEY on write handle WSID, under an id of
  // the library's.  The gateway answers it userreq, with no request id, and
  // the app hears that answer when TELL is set.
  closeSend(key: bigint, wsid: x2.StreamId, tell = true) {
    this.closesOut.set(key, [...(this.closesOut.get(key) ?? []), tell]);
    this.out(Enc(x2.UGCloseStreamMsg_Encode, new x2.UGCloseStreamMsg(this.cliId(), wsid), 32));
  }

  // closeOpen(): end the app's open request ID (CloseOpen).  The app owns the
  // open's id until this request, whatever became of its streams, so the
  // library keeps an ended open until then and forgets it here (R5).  The open
  // lets go of every stream it holds, and changes no role and sends no reopen:
  // only login and the end of an open or reopen work the roles out again
  // (settleTouched).  An open the gateway has not ended stays out until its
  // end, and an answer to it tells the app nothing.  A stream that nothing
  // holds any more is closed or dropped (unheld).
  onCloseOpen(id: x2.RequestId) {
    const open = this.opens.get(ReqKey(id));
    if (ReservedQ(id)) {
      this.refuse(x2.Refusal_why_Enum.reserved);
    } else if (!open || open.closing) {
      this.refuse(x2.Refusal_why_Enum.unknown);
    } else {
      open.releasedAt = ++this.nact;
      if (open.out && !open.ended) {
        open.closing = true;
      } else {
        this.openDrop(open);
      }
      // the app acts last on every stream the open held or was answered with
      // (D-8)
      const answered = [...open.answered].map((k) => this.streams.get(k)).filter((x) => x !== undefined);
      for (const s of answered.sort((a, b) => a.ord - b.ord)) {
        const held = s.holders.includes(open);
        s.holders = s.holders.filter((o) => o !== open);
        this.touch(s);
        if (held || open.answered.has(s.key)) {
          s.relApp = true;
        }
        if (held) {
          this.unheld(s);
        }
      }
    }
  }

  // TRUE when an open or reopen could still answer stream S in the write role
  // when WRITE is set, else in the read role: an app open of that role that
  // the gateway has not ended, released or not, which may select it, or the
  // library's reopen of it.  An open not yet sent on a connection counts, since
  // login sends it.
  couldAnswerQ(s: Stream, write: boolean): boolean {
    return this.nanswer[write ? 1 : 0] > 0 || s.reopening[write ? 1 : 0] > 0;
  }

  // Mark the app's open OPEN ended: its answer can open no role any more.  The
  // end of the last open that could answer leaves every stream's tidy to
  // decide again (couldAnswerQ).
  openEnded(open: AppOpen) {
    open.ended = true;
    const role = WriteModeQ(open.mode) ? 1 : 0;
    this.nanswer[role]--;
    if (this.nanswer[role] === 0) {
      for (const s of this.waiting) {
        this.touch(s);
      }
      this.waiting.clear();
    }
  }

  // List held stream S for the next tidy and the next settle: its holds, its
  // roles or what could answer it changed.
  touch(s: Stream) {
    this.dirty.add(s);
    this.unsettled.add(s);
  }

  // Settle every held stream listed since the last settle (touch), in the
  // order the streams were first answered, as a settle of every stream would:
  // no other stream's holds, roles or answerers changed, so a settle of it
  // would do nothing.  Opens ending one after another would otherwise cost
  // the square of the streams held.
  settleTouched() {
    const todo = [...this.unsettled].sort((a, b) => a.ord - b.ord);
    this.unsettled.clear();
    for (const s of todo) {
      if (!s.gone) {
        this.settleStream(s);
      }
    }
    if (this.check) {
      for (const s of this.streams.values()) {
        if (this.settleDueQ(s, true) || this.settleDueQ(s, false)) {
          throw new Error("x2cli library: a settle skipped a stream that was due one");
        }
      }
    }
  }

  // TRUE when settleRole would act on the write role of held stream S when
  // WRITE is set, else the read role.
  settleDueQ(s: Stream, write: boolean): boolean {
    const live = write ? s.wsid !== null : s.readOn;
    const held = write ? s.writeHeld : s.readHeld;
    const needed = this.neededQ(s, write);
    const idle = !live && !this.couldAnswerQ(s, write);
    return idle && ((!needed && held) || (needed && this.phase === "live"));
  }

  // TRUE when only an open of the app that has not ended could answer stream
  // S in the write role when WRITE is set, else the read role.
  waitsOnOpenQ(s: Stream, write: boolean): boolean {
    return this.nanswer[write ? 1 : 0] > 0 && s.reopening[write ? 1 : 0] === 0;
  }

  // Forget the app's open OPEN, so its id is free again.
  openDrop(open: AppOpen) {
    if (!open.ended) {
      this.openEnded(open);
    }
    this.opens.delete(open.key);
  }

  // TRUE when something holds stream S through the write role when WRITE is
  // set, else through the read role: an open of that role, or the owed close.
  neededQ(s: Stream, write: boolean): boolean {
    const close = s.closeOwed && (write ? s.closeWrite : s.closeRead);
    return this.holderFor(s, write) !== null || close;
  }

  // A stream that no open holds, with no close owed and nothing out that could
  // answer it, lets go of its roles.  It is closed when the gateway holds it
  // open on the connection, whatever roles the library held, one close at a
  // time, and dropped without a close otherwise; tidy then forgets it.  The
  // app hears the close's answer only when the app removed the last hold, by
  // a release or its close; after a gateway close or a refused reopen the
  // close is quiet (D-8).
  unheld(s: Stream) {
    const any = s.writeHeld || s.readHeld || s.gk;
    const idle = !this.couldAnswerQ(s, true) && !this.couldAnswerQ(s, false);
    if (s.holders.length === 0 && any && !s.closeOwed && !idle && (this.waitsOnOpenQ(s, true) || this.waitsOnOpenQ(s, false))) {
      this.waiting.add(s);
    }
    if (s.holders.length === 0 && any && !s.closeOwed && idle) {
      const handle = this.handleOf(s);
      this.loseWrite(s);
      this.loseRead(s);
      if (this.onConnQ(s) && !this.closesOut.has(s.key)) {
        this.closeSend(s.key, handle, s.relApp);
      }
    }
  }

  // Work the roles of held stream S out again from its holders, at the end of
  // an open or reopen: a role shut on the connection lapses when nothing holds
  // it and nothing out could answer it, and is reopened when something holds
  // it and nothing out could answer it.  A stream nothing holds is then
  // closed or dropped (unheld).
  settleStream(s: Stream) {
    this.settleRole(s, true);
    this.settleRole(s, false);
    this.unheld(s);
  }

  // Settle the write role of held stream S when WRITE is set, else the read
  // role (settleStream).
  settleRole(s: Stream, write: boolean) {
    const live = write ? s.wsid !== null : s.readOn;
    const held = write ? s.writeHeld : s.readHeld;
    const needed = this.neededQ(s, write);
    const could = this.couldAnswerQ(s, write);
    if (!live && (needed || held) && this.waitsOnOpenQ(s, write)) {
      // only an open of the app could answer the role: the end of the last
      // such open settles it
      this.waiting.add(s);
    }
    if (live) {
      // open on the connection
    } else if (!needed && !could && held) {
      this.dropRole(s, write);
    } else if (needed && !could && this.phase === "live") {
      this.reopenSend(s, write);
    }
  }

  // Forget every stream that holds no role, that nothing holds and that
  // nothing out could answer.  Its fetch ends now when it is not out, and goes
  // on while the connection lasts when it is (forget).  Only the streams whose
  // holds, roles or reopens changed since the last tidy are looked at, or every
  // stream when what they all depend on changed (dirtyAll): a tidy of every
  // stream at each frame would cost a reconnect the square of the streams held.
  tidy() {
    const todo = this.dirtyAll ? [...this.streams.values()] : [...this.dirty];
    this.dirty.clear();
    this.dirtyAll = false;
    for (const s of todo) {
      const idle = !this.couldAnswerQ(s, true) && !this.couldAnswerQ(s, false);
      const needed = this.neededQ(s, true) || this.neededQ(s, false);
      if (!s.gone && !s.writeHeld && !s.readHeld && !needed && !idle && s.reopening[0] + s.reopening[1] === 0) {
        // only an open of the app keeps it: the end of the last open of a
        // role tidies it again
        this.waiting.add(s);
      }
      if (!s.gone && this.tidyDueQ(s)) {
        this.forget(s);
      }
    }
    // forget changes only the stream it forgets
    this.dirty.clear();
    if (this.check) {
      for (const s of this.streams.values()) {
        if (this.tidyDueQ(s)) {
          throw new Error("x2cli library: tidy skipped a stream that was due one");
        }
      }
    }
  }

  // TRUE when tidy forgets held stream S: it holds no role, nothing holds it,
  // and nothing out could answer it.
  tidyDueQ(s: Stream): boolean {
    const idle = !this.couldAnswerQ(s, true) && !this.couldAnswerQ(s, false);
    const needed = this.neededQ(s, true) || this.neededQ(s, false);
    return !s.writeHeld && !s.readHeld && idle && !needed;
  }


  // send(): send MSG, one x2 message, as it is: a query, a command, a watch,
  // or anything else the library does not format itself.
  onSend(msg: Uint8Array) {
    const view = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
    const type = msg.length >= 8 ? view.getUint32(0, true) : 0;
    const frames = SplitFrames(msg);
    if (!frames || frames.length !== 1) {
      this.refuse(x2.Refusal_why_Enum.unknown);
    } else if (CLI_OWNED.has(type)) {
      this.refuse(x2.Refusal_why_Enum.reserved);
    } else if (this.phase !== "live") {
      this.refuse(x2.Refusal_why_Enum.not_open);
    } else {
      this.out(frames[0].slice());
    }
  }

  // dialed(): a dial finished, connected when OK is set.  A connection starts
  // the handshake with UGConnectMsg (SendConnectMsg); a failed dial spends
  // from the retry budget.
  onDialed(ok: boolean) {
    if (this.phase === "dialing" && ok) {
      this.phase = "connecting";
      this.lastIn = this.now;
      this.lastHb = this.now;
      const connect = new x2.UGConnectMsg(
        this.cfg.hb ? 1 : 0,
        this.cfg.hbtimeout,
        new algo.Signature(lib_x2prot.Client_Signature),
        new x2.Protover(x2.Nsversion_major, x2.Nsversion_minor),
        new algo.Uuid(this.fsid),
        this.cfg.pubcredit ? 1 : 0,
      );
      this.out(Enc(x2.UGConnectMsg_Encode, connect, 128));
    } else if (this.phase === "dialing") {
      this.retry(x2.UAUnreachableMsg_why_Enum.dial);
    }
  }

  // lost() and badFrame(): the connection that came up is gone, and the
  // library dials again as the retry budget allows.
  onLost() {
    if (this.connQ()) {
      this.lose();
      this.retry(x2.UAUnreachableMsg_why_Enum.lost);
    }
  }

  // tick(): the clock reads NOW.  The first tick starts the clock: every time
  // the library noted before it, such as a dial made on start(), counts from
  // that tick.  A dial past conn_timeout is a failed dial, and a dial that
  // waited out its backoff goes out.  On a connection with heartbeats the
  // library sends a heartbeat once a second and hangs up after 10 seconds of
  // silence that it watched.
  onTick(now: bigint) {
    if (!this.clock) {
      this.clock = true;
      this.now = now;
      this.dialAt = now;
      this.lastIn = now;
      this.lastHb = now;
      this.dialAtGw = this.dialAtGw.map((t) => (t === undefined ? undefined : now));
    }
    this.prevTick = this.now;
    this.now = now;
    if (this.connQ() && (this.now - this.prevTick > TICK_GAP || this.paused)) {
      this.lastIn = this.now;
    }
    if (this.phase === "waiting") {
      this.dialNext();
    } else if (this.phase === "dialing" && this.cfg.conn_timeout > 0n && this.now - this.dialAt >= this.cfg.conn_timeout) {
      this.orderHangup();
      this.phase = "waiting";
      this.retry(x2.UAUnreachableMsg_why_Enum.timeout);
    } else if (this.connQ() && this.hbOn && this.now - this.lastIn >= HB_SILENCE) {
      this.orderHangup();
      this.lose();
      this.retry(x2.UAUnreachableMsg_why_Enum.lost);
    } else if (this.connQ() && this.hbOn && this.now - this.lastHb >= HB_EVERY) {
      this.lastHb = this.now;
      this.out(Enc(x2.HbMsg_Encode, new x2.HbMsg(), 16));
    }
  }

  // ---------------------------------------------------------------------------
  // Gateway frames

  // Take the gateway frame FRAME of TYPE in VIEW.  The library consumes the
  // messages of the session and hands every other one to the app as UAGwMsg
  // (h_msg).
  onGw(view: DataView, type: number, frame: Uint8Array) {
    const T = x2.x2_Msgtype;
    const len = frame.length;
    this.lastIn = this.now;
    switch (type) {
      case T.GUConnectMsg:
        this.onConnect(Dec(view, len, x2.GUConnectMsg.size(), x2.GUConnectMsg_Decode));
        break;
      case T.GUAuthMsg:
        this.onAuth(Dec(view, len, x2.GUAuthMsg.size(), x2.GUAuthMsg_Decode));
        break;
      case T.HbMsg:
        break;
      case T.GUOpenStreamResponseMsg:
        this.onOpenResponse(Dec(view, len, x2.GUOpenStreamResponseMsg.size(), x2.GUOpenStreamResponseMsg_Decode));
        break;
      case T.GUEndRequestMsg:
        this.onEndRequest(Dec(view, len, x2.GUEndRequestMsg.size(), x2.GUEndRequestMsg_Decode), frame);
        break;
      case T.GUErrorMsg:
        this.onError(Dec(view, len, x2.GUErrorMsg.size(), x2.GUErrorMsg_Decode), frame.subarray(x2.GUErrorMsg.size()));
        break;
      case T.GUSyncMsg:
        this.onSync(Dec(view, len, x2.GUSyncMsg.size(), x2.GUSyncMsg_Decode));
        break;
      case T.GUCloseStreamMsg:
        this.onCloseStream(Dec(view, len, x2.GUCloseStreamMsg.size(), x2.GUCloseStreamMsg_Decode));
        break;
      case T.GUPubcreditMsg:
        this.onPubcredit(Dec(view, len, x2.GUPubcreditMsg.size(), x2.GUPubcreditMsg_Decode));
        break;
      case T.GUAckMsg:
        this.onAck(Dec(view, len, x2.GUAckMsg.size(), x2.GUAckMsg_Decode));
        break;
      case T.GapMsg:
        this.onGap(Dec(view, len, x2.GapMsg.size(), x2.GapMsg_Decode));
        break;
      case T.Txnmsg: {
        // a record reaches the app with the app's own type numbers
        const own = this.appmsgInTxn(frame);
        this.onTxn(Dec(new DataView(own.buffer, own.byteOffset, own.length), len, x2.Txnmsg.size(), x2.Txnmsg_Decode), own);
        break;
      }
      case T.GUCmdOutputMsg: {
        // the output of an appmsg ask is the library's; any other command's is
        // the app's, one that does not decode included
        let msg: x2.GUCmdOutputMsg | null = null;
        try {
          msg = x2.GUCmdOutputMsg_Decode(view, 0);
        } catch {
          msg = null;
        }
        if (!msg || !this.appmsgOutput(msg)) {
          this.gwMsg(frame);
        }
        break;
      }
      case T.GUQueryRecMsg:
        // an answer to a query reaches the app with the app's numbers
        this.gwMsg(this.appmsgInQuery(frame));
        break;
      default:
        this.gwMsg(frame);
        break;
    }
  }

  // Hand gateway frame FRAME to the app as it came (h_msg).
  gwMsg(frame: Uint8Array) {
    this.tell(Enc(x2.UAGwMsg_Encode, new x2.UAGwMsg(frame), 16 + frame.length));
  }

  // The connect answer, judged as lib_x2cli judges it (In_GUConnectMsg).  The
  // first answer's fsid becomes the one expected when the config names none
  // (LockFsid), and another one ends the library.  The gateway judged this
  // client's protocol version before it answered, so the answer is the
  // acceptance.  An answer that names a cluster other than the config's env,
  // the cluster the operator meant, ends the library (reason Unauthorized)
  // before any login goes out, so the token stays here (cluster_mismatch in
  // lib_x2cli's In_GUConnectMsg); announced keeps the name it gave.  Otherwise
  // the login goes out: a bearer token under OAUTHBEARER when the config has
  // one, else an empty mechanism and data.
  onConnect(msg: x2.GUConnectMsg) {
    if (this.phase !== "connecting") {
      throw new ProtocolError("connect answer outside the handshake");
    }
    if (ZeroQ(this.fsid)) {
      this.fsid = new Uint8Array(msg.fsid.value);
    }
    const env = this.cfg.env ?? "";
    if (!SameBytesQ(msg.fsid.value, this.fsid)) {
      this.end(x2.ReasonEnum.Bad_filesystem);
    } else if (env !== "" && msg.clustername !== env) {
      this.announced = msg.clustername;
      this.end(x2.ReasonEnum.Unauthorized);
    } else {
      this.connect = msg;
      this.hbOn = this.cfg.hb && msg.heartbeat !== 0;
      this.phase = "authing";
      const token = this.cfg.token;
      const ok = new x2.AuthStatus(x2.AuthStatusEnum.success);
      const auth = token !== "" ? new x2.UGAuthMsg(ok, "OAUTHBEARER", "n,,\x01auth=Bearer " + token + "\x01\x01") : new x2.UGAuthMsg(ok, "", "");
      this.out(Enc(x2.UGAuthMsg_Encode, auth, 128 + TextCap(token)));
    }
  }

  // The login answer (In_GUAuthMsg).  A refused login ends the library.  An
  // accepted one clears the retry budget, tells the app with UAAuthOkMsg
  // (h_auth_ok), and restates what the library holds on the new session (login).
  onAuth(msg: x2.GUAuthMsg) {
    if (this.phase !== "authing") {
      throw new ProtocolError("login answer outside the handshake");
    }
    if (msg.status.value !== x2.AuthStatusEnum.success) {
      this.end(x2.ReasonEnum.Unauthorized);
    } else {
      const c = this.connect!;
      this.phase = "live";
      this.loggedIn = true;
      this.ntried = 0;
      this.nretry = 0;
      const ok = new x2.UAAuthOkMsg(c.acklevel, c.hbtimeout, msg.username, c.clustername);
      this.tell(Enc(x2.UAAuthOkMsg_Encode, ok, 64 + TextCap(msg.username) + TextCap(c.clustername)));
      this.login();
    }
  }

  // Restate what the library holds on the session of a new login, as lib_x2cli
  // does.  First every open the gateway has not ended goes out under the app's
  // id, in the order the app made them (OpenSendDrain).  Then each held stream
  // reopens, under an id of the library's and in the order the streams were first
  // answered, every role that something holds and that no resent open of the
  // role will answer: the write role first, then the read role (SendReopen).  A
  // role that nothing holds lapses here.
  login() {
    const resent = new Set<AppOpen>();
    for (const open of this.opens.values()) {
      if (!open.ended && !open.closing) {
        this.openSend(open);
        resent.add(open);
      }
    }
    const resentRole = [false, false];
    for (const o of resent) {
      resentRole[WriteModeQ(o.mode) ? 1 : 0] = true;
    }
    for (const s of this.streams.values()) {
      for (const write of [true, false]) {
        // a resent open of the role may answer the stream, and its end
        // reopens the role when it does not (settleTouched)
        const covered = resentRole[write ? 1 : 0];
        const held = write ? s.writeHeld : s.readHeld;
        if (!this.neededQ(s, write)) {
          if (held) {
            this.dropRole(s, write);
          }
        } else if (!covered) {
          this.reopenSend(s, write);
        } else {
          // a resent open's end settles the role (waiting)
          this.waiting.add(s);
        }
      }
    }
    // the layouts the app registered are asked for now, again when an ask
    // went with a lost connection
    this.appmsgLogin();
  }

  // An open answered one stream (GUOpenStreamResponseMsg), and the gateway
  // now holds it open on the connection.  The app's open holds the stream from
  // here on, beside any open that held it before, and the session holds the
  // role the open asked for, open on the connection: a write answer sets the
  // write handle and opens the read role too, a read answer opens the read
  // role.  The app hears UAOpenedMsg.
  // An open the app released takes no hold and tells nothing; it opens its
  // role when the role has not lapsed.  The app never heard of a stream that
  // only such an answer opened, so the library's close of it is quiet.  A
  // reopen's answer opens its role and goes to the first open that holds the
  // stream through it; when only the owed close holds the role it tells the
  // app nothing, and when nothing holds it the answer grants nothing.  Either
  // way an owed close takes the role.  What waits for the stream then goes out
  // (followups).
  onOpenResponse(msg: x2.GUOpenStreamResponseMsg) {
    const req = this.reqs.get(ReqKey(msg.request_id));
    const key = KeyOf(msg.stream_id);
    let s: Stream | null = null;
    let tell: AppOpen | null = null;
    let grant = false;
    let write = false;
    let reopen = false;
    if (!req || (req.kind !== "open" && req.kind !== "reopen")) {
      throw new ProtocolError("open answer names no open out");
    } else if (req.kind === "reopen" && req.stream.gone) {
      req.answered = true;
      this.closeSend(key, msg.stream_id);
    } else if (req.kind === "reopen") {
      req.answered = true;
      s = req.stream;
      write = req.write;
      tell = this.holderFor(s, write);
      grant = this.neededQ(s, write);
      reopen = true;
    } else {
      const open = req.open;
      write = WriteModeQ(open.mode);
      s = this.streams.get(key) ?? null;
      const fresh = s === null;
      if (!s) {
        s = {
          key,
          sid: new x2.StreamId(key),
          name: msg.name,
          holders: [],
          writeHeld: false,
          readHeld: false,
          wsid: null,
          readOn: false,
          syncOwed: false,
          syncOut: false,
          closeOwed: false,
          closeOut: false,
          closeWrite: false,
          closeRead: false,
          gk: false,
          relApp: true,
          gwAt: 0,
          next: 0n,
          gone: false,
          reopening: [0, 0],
          ord: this.nstream++,
        };
        this.streams.set(key, s);
        this.touch(s);
      }
      open.answered.add(key);
      if (!open.closing) {
        // an open that held the stream before is answered again after a lost
        // connection: the app hears a reopen
        reopen = s.holders.includes(open);
        if (!reopen) {
          s.holders.push(open);
        }
        tell = open;
        grant = true;
      } else if (fresh) {
        // the answer of an open the app released opened a stream the app
        // never heard of, so the gateway's answer is the last act on its
        // holds (D-8)
        s.relApp = false;
        s.gwAt = ++this.nact;
      } else {
        // the answer of an open the app released: the release acts on this
        // stream too, as of when it was made, so a gateway act since then
        // still came last (D-8)
        s.relApp = s.relApp || open.releasedAt > s.gwAt;
        grant = write ? s.writeHeld : s.readHeld;
      }
    }
    if (s) {
      s.gk = true;
      // a lane or append answer opens the read role too, since the gateway
      // grants the session the read role with every open, so a read holder it
      // serves needs no read reopen (G1)
      if (grant && write) {
        // an answer for a write role already open on the connection may come
        // from an eof query that misses records sent since, so only the
        // answer that grants the role sets the next position
        if (s.wsid === null) {
          s.next = BigInt.asUintN(64, msg.end_seq);
        }
        s.writeHeld = true;
        s.wsid = msg.stream_id;
        s.closeWrite = s.closeWrite || s.closeOwed;
      }
      if (grant) {
        s.readHeld = true;
        s.readOn = true;
        s.closeRead = s.closeRead || s.closeOwed;
      }
      this.followups(s);
      if (tell) {
        const opened = new x2.UAOpenedMsg(tell.id, s.sid, msg.end_seq, msg.beg_seq, msg.part_beg_seq, msg.single, reopen, write, msg.name);
        this.tell(Enc(x2.UAOpenedMsg_Encode, opened, 96 + TextCap(msg.name)));
      }
    }
  }

  // Held stream S opened on the connection: send what waits for it there
  // (StreamReread, and lib_x2cli's resend of Sync and CloseStream).  Its fetch
  // goes from the position consumed with the stream's first answer, whichever
  // role it is for, once no reopen of the read role is out: the end of that
  // reopen sends it, or ends it with retcode 1 when refused; a fetch whose
  // range a lost connection delivered has ended already.  Its owed sync goes once the write role is open.  Its owed close
  // goes last, with the first answer too, unless the sync still waits.
  //
  // The sync goes first, since a sync behind the close would find the write
  // role gone.  Take an app that syncs a stream it appends to, closes it, and
  // loses the connection before either is answered.  The login reopens the
  // stream's read role and its write role under two ids, and the gateway may
  // answer either one first.  When the read answer comes first, the write role
  // is not open yet, so the sync waits for the write answer.  A close sent at
  // the read answer would reach the gateway ahead of the sync.  The gateway
  // would refuse the sync or answer it after the close, and the close's answer
  // ends the sync, so the app would hear neither.  So the close waits behind a
  // sync that waits (syncWaitQ).  Two events end the wait.  The write answer
  // calls this, which sends the sync and then the close.  The end of a refused
  // write reopen (onEndRequest) drops the sync and calls this, which sends the
  // close.
  followups(s: Stream) {
    const f = this.fetchOn(s);
    if (f && !f.out && this.onConnQ(s) && s.reopening[0] === 0) {
      this.fetchSend(f);
    }
    if (s.syncOwed && !s.syncOut && s.wsid) {
      this.syncSend(s);
    }
    if (s.closeOwed && !s.closeOut && this.onConnQ(s) && !this.syncWaitQ(s)) {
      this.appCloseSend(s);
    }
  }

  // A request ended (GUEndRequestMsg).  The end of the app's open completes it
  // with UAOpenEndMsg, unless the app released the open first.  The end of a
  // reopen is withheld, and removes the role when the gateway refused it
  // (refusal).  Either end then works the roles out again (settleTouched).  A
  // refused write reopen drops the sync the app owes, and the app's close that
  // waited behind that sync goes out at the end (followups).  The end
  // of a fetch ends it for the app.  The ends of a fetch the library killed are
  // dropped: the fetch's own end comes first, then the abort's answer, and an
  // end with retcode 1 is the abort's answer ending a live fetch.  Any other
  // end is the app's, as UAGwMsg.
  onEndRequest(msg: x2.GUEndRequestMsg, frame: Uint8Array) {
    const key = ReqKey(msg.request_id);
    const req = this.reqs.get(key);
    if (this.appmsgEnd(msg)) {
      // the end of an appmsg ask is the library's
    } else if (req && req.kind === "open") {
      this.reqs.delete(key);
      const open = req.open;
      open.out = false;
      this.openEnded(open);
      if (open.closing) {
        this.openDrop(open);
      } else {
        const end = new x2.UAOpenEndMsg(open.id, msg.retcode, msg.text);
        this.tell(Enc(x2.UAOpenEndMsg_Encode, end, 64 + TextCap(msg.text)));
      }
      for (const key of open.answered) {
        const s = this.streams.get(key);
        if (s) {
          this.touch(s);
        }
      }
      this.settleTouched();
    } else if (req && req.kind === "reopen") {
      this.reqs.delete(key);
      const st = req.stream;
      st.reopening[req.write ? 1 : 0]--;
      this.nreopen--;
      this.touch(st);
      if (req.refused && !st.gone) {
        this.refusal(st, req.write, req.reason, req.text);
      } else if (!st.gone && !req.answered && !req.heard) {
        // an end with no answer and no error refuses the role too, or the
        // library would reopen it for as long as the gateway answers with nothing
        const why = new x2.Reason(x2.ReasonEnum.Bad_stream_name);
        const text = new TextEncoder().encode(msg.text);
        this.errHolders(st, req.write, why, text);
        this.refusal(st, req.write, why, text);
      }
      // the end settles its own stream, and every other one whose holds
      // changed since the last settle
      this.settleTouched();
      // the fetch waits for the read reopen's end; a refused write reopen drops
      // the owed sync, so the close behind it goes out now (followups)
      if (!st.gone) {
        this.followups(st);
      }
    } else if (req && req.kind === "fetch") {
      const f = req.fetch;
      const crossed = f.aborting && msg.retcode === 0;
      this.fetchEnd(f, msg.retcode, msg.text);
      if (crossed) {
        this.reqs.set(key, { kind: "withhold" });
      }
    } else if (req && req.kind === "withhold") {
      this.reqs.delete(key);
    } else if (req && req.kind === "dead" && (msg.retcode === 1 || req.own)) {
      this.reqs.delete(key);
    } else if (req && req.kind === "dead") {
      req.own = true;
    } else {
      this.gwMsg(frame);
    }
  }

  // The library forgets held stream S: it is not opened again, and a publish,
  // sync or close of it is refused.  A fetch on it goes on while the connection
  // lasts; one that is not out ends now, since nothing will send it.
  forget(s: Stream) {
    this.syncEnd(s, x2.UASyncEndMsg_why_Enum.role_ended);
    s.gone = true;
    this.streams.delete(s.key);
    this.roomMarks = this.roomMarks.filter((x) => x !== s);
    const f = this.fetchOn(s);
    if (f && !f.out) {
      this.fetchEnd(f, 1, "");
    }
  }

  // A reopen of held stream S for the write role when WRITE is set, else for
  // the read role, was refused, and its end has come (FOpenstream.refused).
  // Every holder of that role loses its hold, the owed close among them, and
  // the role lapses (dropRole).  An owed close that held nothing else is
  // complete (closeDone).  A refused write role ends the owed sync with the
  // refusal's REASON and TEXT.  A refused read role takes the stream's fetch
  // with it (fetchKill), since the fetch belongs to the readers.
  refusal(s: Stream, write: boolean, reason: x2.Reason, text: Uint8Array) {
    this.holdsRemoved(s);
    s.holders = s.holders.filter((o) => WriteModeQ(o.mode) !== write);
    this.touch(s);
    if (write) {
      this.loseWrite(s, reason, text);
    } else {
      this.loseRead(s);
    }
    this.closeDone(s);
    const f = write ? null : this.fetchOn(s);
    if (f) {
      this.fetchKill(f);
    }
  }

  // A gateway close or a refused reopen acts on the holds of stream S.  It is
  // the last to act until the app releases or closes, so the library's close
  // that may follow is quiet (D-8).
  holdsRemoved(s: Stream) {
    s.relApp = false;
    s.gwAt = ++this.nact;
  }

  // Held stream S no longer has the write role when WRITE is set, else the
  // read role (loseWrite, loseRead).
  dropRole(s: Stream, write: boolean) {
    if (write) {
      this.loseWrite(s);
    } else {
      this.loseRead(s);
    }
  }

  // An owed close of held stream S that no open shares and that holds no role
  // any more is complete: a gateway close or a refusal ended the last hold.
  // When the close is out, its userreq answer still comes and is told.
  closeDone(s: Stream) {
    if (s.holders.length === 0 && s.closeOwed && !s.closeWrite && !s.closeRead) {
      s.closeOwed = false;
      s.closeOut = false;
      this.touch(s);
    }
  }

  // Held stream S no longer has the write role: no write handle, no mark for
  // pubcredit room, and the owed close no longer holds the role.  The owed sync
  // ends, UASyncEndMsg role_ended, with the REASON and TEXT of a refused
  // reopen.  A sync that is out stays counted as a stray, so its answer is
  // dropped and never credited to a later sync.
  loseWrite(s: Stream, reason?: x2.Reason, text?: Uint8Array) {
    const out = s.syncOut ? this.syncQ.find((e) => e.key === s.key && !e.stray) : undefined;
    if (out) {
      out.stray = true;
    }
    s.writeHeld = false;
    s.wsid = null;
    this.touch(s);
    this.syncEnd(s, x2.UASyncEndMsg_why_Enum.role_ended, 0n, reason, text);
    s.closeWrite = false;
    this.roomMarks = this.roomMarks.filter((x) => x !== s);
  }

  // End the owed sync of held stream S, when it has one: the app hears
  // UASyncEndMsg for WHY, with EOF when answered and the gateway's REASON and
  // TEXT when it gave one.
  syncEnd(s: Stream, why: x2.UASyncEndMsg_why_Enum, eof = 0n, reason?: x2.Reason, text?: Uint8Array) {
    if (s.syncOwed) {
      s.syncOwed = false;
      s.syncOut = false;
      const head = Enc(x2.UASyncEndMsg_Encode, new x2.UASyncEndMsg(s.sid, eof, why, reason ?? new x2.Reason(), ""), 48);
      this.tellText(head, text ?? new Uint8Array(0));
    }
  }

  // Tell each open that holds held stream S through the write role that the
  // role ended: UAWriteEndMsg for WHY, with the gateway's CLOSEREASON, or its
  // REASON and TEXT, in the order the opens were answered.
  writeEnd(s: Stream, why: x2.UAWriteEndMsg_why_Enum, closereason: x2.Closereason, reason: x2.Reason, text: Uint8Array) {
    for (const o of s.holders.filter((h) => WriteModeQ(h.mode))) {
      const head = Enc(x2.UAWriteEndMsg_Encode, new x2.UAWriteEndMsg(o.id, s.sid, why, closereason, reason, ""), 64);
      this.tellText(head, text);
    }
  }

  // Tell the app the event HEAD, whose varlen text is empty, with TEXT
  // appended as its text byte for byte, so text that is not UTF-8 reaches the
  // app as the gateway sent it.
  tellText(head: Uint8Array, text: Uint8Array) {
    const ev = new Uint8Array(head.length + text.length);
    ev.set(head, 0);
    ev.set(text, head.length);
    new DataView(ev.buffer).setUint32(4, ev.length, true);
    this.tell(ev);
  }

  // Held stream S no longer has the read role, and the owed close no longer
  // holds it.
  loseRead(s: Stream) {
    this.touch(s);
    s.readHeld = false;
    s.readOn = false;
    s.closeRead = false;
  }

  // An error from the gateway.  A refusal of a reopen reaches every holder of
  // the reopen's role (errHolders): each write open as UAWriteEndMsg, each read
  // open as UAGwErrorMsg naming the stream under its id, and the owed close
  // under the default id.  The role goes at the reopen's
  // end (refusal).  A reopen that timed out is not refused: the app hears
  // nothing, and its end reopens the role.  A refusal of a fetch ends it, and the abort's answer that
  // may follow is withheld; a killed fetch's error is its own end.  A refusal
  // under the default id is spent on the oldest stray, whose refusal is
  // dropped, and with no stray out on the oldest owed sync, which it answers
  // and ends: the app hears UASyncEndMsg refused, and may sync again.  A refused connect ends the library.
  // Any other error reaches the app as UAGwErrorMsg.
  // TEXT is the error's text as the gateway sent it, which UAGwErrorMsg carries
  // byte for byte.
  onError(msg: x2.GUErrorMsg, text: Uint8Array) {
    const key = ReqKey(msg.request_id);
    const req = this.reqs.get(key);
    // a refusal under the default id is spent on the oldest stray first, and
    // on the oldest owed sync only when no stray is out
    const stray = this.syncQ.findIndex((e) => e.stray);
    const at = stray >= 0 ? stray : 0;
    const sync = NullReqQ(msg.request_id) && this.syncQ.length > 0 ? this.syncQ.splice(at, 1)[0] : null;
    let rids = [msg.request_id];
    let sid = NullSid();
    if (req && req.kind === "reopen" && msg.reason.value === x2.ReasonEnum.Request_timeout) {
      // the reopen timed out, as one does while a restarted cluster's
      // partitions are still opening: the role stays, the app hears nothing,
      // and the reopen's end reopens the role again
      req.heard = true;
      rids = [];
    } else if (req && req.kind === "reopen") {
      req.heard = true;
      req.refused = true;
      req.reason = msg.reason;
      req.text = text.slice();
      this.errHolders(req.stream, req.write, msg.reason, text);
      rids = [];
    } else if (req && req.kind === "open" && req.open.closing) {
      rids = []; // the app released the open: its id is gone
    } else if (req && req.kind === "dead") {
      req.own = true;
      rids = [];
    } else if (req && req.kind === "withhold") {
      rids = [];
    } else if (sync && sync.stray) {
      rids = [];
    } else if (sync) {
      // the refusal answers the owed sync and ends it, UASyncEndMsg refused, and
      // the app may sync again (S3)
      const s = this.streams.get(sync.key);
      if (s) {
        this.syncEnd(s, x2.UASyncEndMsg_why_Enum.refused, 0n, msg.reason, text);
      }
      rids = [];
    } else if (msg.request_id.proc_id.value === this.cfg.proc_id && msg.request_id.value >= CLI_ID_BASE) {
      rids = [new x2.RequestId()]; // an id of the library's that it does not track: none of its ids reaches the app
    }
    for (const rid of rids) {
      this.tellText(Enc(x2.UAGwErrorMsg_Encode, new x2.UAGwErrorMsg(rid, sid, msg.reason, ""), 64), text);
    }
    if (req && req.kind === "fetch") {
      this.fetchDrop(req.fetch);
      this.reqs.delete(key);
      if (req.fetch.aborting) {
        this.reqs.set(key, { kind: "withhold" });
      }
    }
    const reason = msg.reason.value;
    if (this.phase === "connecting" && reason === x2.ReasonEnum.Bad_signature) {
      this.end(x2.ReasonEnum.Bad_signature);
    } else if (this.phase === "connecting" && reason === x2.ReasonEnum.Bad_filesystem) {
      this.end(x2.ReasonEnum.Bad_filesystem);
    }
  }

  // Tell every holder of stream S's write role when WRITE is set, else of its
  // read role, that the reopen of that role was refused, with REASON and the
  // gateway's TEXT: each write open as UAWriteEndMsg refused, each read open
  // as UAGwErrorMsg under its id naming the stream, and the owed close as
  // UAGwErrorMsg under the default id.
  errHolders(s: Stream, write: boolean, reason: x2.Reason, text: Uint8Array) {
    const rids = write ? [] : s.holders.filter((o) => !WriteModeQ(o.mode)).map((o) => o.id);
    if (write) {
      this.writeEnd(s, x2.UAWriteEndMsg_why_Enum.refused, new x2.Closereason(), reason, text);
    }
    if (s.closeOwed && (write ? s.closeWrite : s.closeRead)) {
      rids.push(new x2.RequestId());
    }
    for (const rid of rids) {
      this.tellText(Enc(x2.UAGwErrorMsg_Encode, new x2.UAGwErrorMsg(rid, s.sid, reason, ""), 64), text);
    }
  }

  // A sync answered, naming the real stream.  The gateway answers syncs in the
  // order it got them, so the answer spends the oldest sync out on the stream
  // (S1).  A stray's answer is dropped (loseWrite); the owed sync's takes the
  // eof, and the app hears UASyncEndMsg answered.  An answer to no sync out is a protocol
  // error.
  onSync(msg: x2.GUSyncMsg) {
    const key = KeyOf(msg.stream_id);
    const i = this.syncQ.findIndex((e) => e.key === key);
    if (i < 0) {
      throw new ProtocolError("sync answer names no sync out");
    }
    const [e] = this.syncQ.splice(i, 1);
    const s = this.streams.get(key);
    if (!e.stray && s && s.syncOut) {
      this.syncEnd(s, x2.UASyncEndMsg_why_Enum.answered, BigInt.asUintN(64, msg.eof));
    }
  }

  // A stream closed, named by its real id, with no request id.  A userreq
  // close answers a close the library sent, which a userreq close with no close
  // out breaks as a protocol error; it ends every hold and both roles, the
  // gateway holds the stream open no more, and the app hears UAClosedMsg unless
  // the close was a quiet one (unheld).  It completes the app's close when that close was out.  Preempted
  // ends every hold and both roles too, and reaches the app when the library
  // holds a role.  Revoked, deleted and partclose end the write role and the
  // write holds, readers keep reading, and the app hears it when the library
  // holds the write role.  A close that ends the write role tells each write
  // open with UAWriteEndMsg closed, and only userreq and preempted reach the
  // app as UAClosedMsg.  A gateway close that ends the last hold completes
  // the app's owed close (closeDone), and the app then hears both the
  // gateway's reason and, when the close was out, its userreq answer.
  onCloseStream(msg: x2.GUCloseStreamMsg) {
    const key = KeyOf(msg.stream_id);
    const s = this.streams.get(key) ?? null;
    const r = msg.reason.value;
    const writeOnly = r === x2.ClosereasonEnum.revoked || r === x2.ClosereasonEnum.deleted || r === x2.ClosereasonEnum.partclose;
    let tell = false;
    let wend = false;
    if (r === x2.ClosereasonEnum.userreq) {
      const out = this.closesOut.get(key) ?? [];
      if (out.length === 0) {
        throw new ProtocolError("close answer names no close out");
      }
      tell = out.shift()!;
      if (out.length === 0) {
        this.closesOut.delete(key);
      }
      if (s) {
        s.holders = [];
        this.touch(s);
        s.gk = false;
        this.loseWrite(s);
        this.loseRead(s);
        if (s.closeOut) {
          s.closeOwed = false;
          s.closeOut = false;
        }
      }
    } else if (s && writeOnly && s.writeHeld) {
      wend = true;
      this.writeEnd(s, x2.UAWriteEndMsg_why_Enum.closed, msg.reason, new x2.Reason(), new Uint8Array(0));
      this.holdsRemoved(s);
      s.holders = s.holders.filter((o) => !WriteModeQ(o.mode));
      this.touch(s);
      this.loseWrite(s);
      this.closeDone(s);
    } else if (s && !writeOnly && (s.writeHeld || s.readHeld)) {
      tell = true;
      if (s.writeHeld) {
        this.writeEnd(s, x2.UAWriteEndMsg_why_Enum.closed, msg.reason, new x2.Reason(), new Uint8Array(0));
      }
      this.holdsRemoved(s);
      s.holders = [];
      this.touch(s);
      s.gk = false;
      this.loseWrite(s);
      this.loseRead(s);
      this.closeDone(s);
    } else if (s && !writeOnly) {
      // the gateway dropped the stream, held or not, so the library has nothing
      // open there to close
      s.gk = false;
    }
    if (tell) {
      this.tell(Enc(x2.UAClosedMsg_Encode, new x2.UAClosedMsg(new x2.StreamId(key), msg.reason), 32));
    }
    if (s && writeOnly && wend) {
      this.unheld(s);
    }
  }

  // ---------------------------------------------------------------------------
  // Pubcredit

  // The gateway grants pubcredit on a partition (In_GUPubcreditMsg).  The
  // first grant starts the count at zero with its limit as the window; a later
  // one only raises the limit.  A raise tells each stream on the partition that
  // was refused for room, in the order they were refused, with UAPubRoomMsg.
  onPubcredit(msg: x2.GUPubcreditMsg) {
    const part = PartOf(msg.stream_id).value;
    const g = this.grants.get(part);
    if (!this.cfg.pubcredit) {
      // the library asked for none, and counts nothing
    } else if (!g) {
      this.grants.set(part, { limit: msg.maxbyte, count: 0n, window: msg.maxbyte, asked: -1n });
    } else if (msg.maxbyte > g.limit) {
      g.limit = msg.maxbyte;
      const woken = this.roomMarks.filter((s) => s.wsid !== null && PartOf(s.wsid).value === part);
      this.roomMarks = this.roomMarks.filter((s) => !woken.includes(s));
      for (const s of woken) {
        this.tell(Enc(x2.UAPubRoomMsg_Encode, new x2.UAPubRoomMsg(s.sid), 16));
      }
    }
  }

  // TRUE when publish FRAME on held stream S fits its partition's pubcredit
  // (PubRoomQ): the connection holds no grant there, the count stays within the
  // limit, or the frame is larger than the window, which no limit would admit.
  roomQ(s: Stream, frame: Uint8Array): boolean {
    const g = this.grants.get(PartOf(s.wsid!).value);
    const n = BigInt(frame.length);
    return !g || g.count + n <= g.limit || n > g.window;
  }

  // Send publish FRAME on held stream S, counted against its partition's
  // grant (PubWrite).  When another publish of its size would pass the limit,
  // the count goes to the gateway ahead of it, once per limit.
  pubWrite(s: Stream, frame: Uint8Array) {
    const part = PartOf(s.wsid!);
    const g = this.grants.get(part.value);
    const n = BigInt(frame.length);
    if (g) {
      g.count += n;
      if (g.count + n > g.limit && g.asked !== g.limit) {
        g.asked = g.limit;
        this.out(Enc(x2.UGPubcreditMsg_Encode, new x2.UGPubcreditMsg(part, g.count), 32));
      }
    }
    this.out(frame);
  }

  // A publish on held stream S did not fit (PubStall): report the count once
  // per limit, and mark the stream for UAPubRoomMsg.
  pubStall(s: Stream) {
    const part = PartOf(s.wsid!);
    const g = this.grants.get(part.value)!;
    if (g.asked !== g.limit) {
      g.asked = g.limit;
      this.out(Enc(x2.UGPubcreditMsg_Encode, new x2.UGPubcreditMsg(part, g.count), 32));
    }
    if (!this.roomMarks.includes(s)) {
      this.roomMarks.push(s);
    }
  }

  // A publish answer (In_GUAckMsg).  Under the default request id it is the
  // refusal of a Seqmsg, and the app hears UARejectedMsg with the seqno.  Under
  // the app's id it answers a publishAck(): UAAckedMsg with the positions on
  // Success, UARejectedMsg otherwise.
  onAck(msg: x2.GUAckMsg) {
    const sid = new x2.StreamId(KeyOf(msg.stream_id));
    const reason = msg.reason.value;
    const beg = BigInt.asUintN(64, msg.beg_seq);
    const end = BigInt.asUintN(64, msg.end_seq);
    if (NullReqQ(msg.request_id) && reason !== x2.ReasonEnum.Success) {
      // the gateway's eof stays below the refused record, so the write role's
      // next position falls back to it
      const s = this.streams.get(sid.value);
      if (s && beg < s.next) {
        s.next = beg;
      }
      const rej = new x2.UARejectedMsg(msg.request_id, sid, beg, msg.reason);
      this.tell(Enc(x2.UARejectedMsg_Encode, rej, 64));
    } else if (NullReqQ(msg.request_id)) {
      // an accepted Seqmsg has no answer
    } else if (reason === x2.ReasonEnum.Success) {
      // a publish with an ack leaves the write role's next position alone:
      // the gateway's counter of sequenced publishes, which the position
      // follows, moves only on an accepted Seqmsg
      this.tell(Enc(x2.UAAckedMsg_Encode, new x2.UAAckedMsg(msg.request_id, sid, beg, end), 64));
    } else {
      const rej = new x2.UARejectedMsg(msg.request_id, sid, 0n, msg.reason);
      this.tell(Enc(x2.UARejectedMsg_Encode, rej, 64));
    }
  }

  // ---------------------------------------------------------------------------
  // App type numbers (lib_x2cli's appmsg.cpp)

  // The layout that translates the app's number TYP: the first registered of
  // it, since a second layout of the number comes after it.
  appmsgLocal(typ: number): AppmsgReg | undefined {
    // a layout outside the app's numbers translates none
    return typ !== 0 && typ < Appmsg_type_Enum.first ? this.appmsgs.find((a) => a.local === typ) : undefined;
  }

  // Tell the app that layout A settled (h_appmsg), once each.
  appmsgTell(a: AppmsgReg) {
    const m = new x2.UAAppmsgMsg(new x2.SchemaId(new algo.Uuid(a.id)), a.local, a.type, a.error);
    this.tell(Enc(x2.UAAppmsgMsg_Encode, m, 64 + TextCap(a.error)));
  }

  // AppmsgRegister of TEXT.
  onAppmsgRegister(text: string) {
    const msg = ReadMsg(GetOpenacrFirstRow(text));
    if (msg === null) {
      this.refuse(x2.Refusal_why_Enum.unknown);
      return;
    }
    const id = GetSchemaId(x2.SchemakindEnum.openacr, msg.ctype, text);
    const key = SchemaIdText(id);
    const found = this.appmsgs.find((a) => SchemaIdText(a.id) === key);
    // a refusal of the office's is of a layout that translates its number,
    // which the library's own refusals never do
    if (found && found.type === 0 && found.error !== "" && this.appmsgLocal(found.local) === found) {
      found.error = "";
      found.refusal = "";
    }
    if (!found) {
      const a = new AppmsgReg(id, msg.type >>> 0, msg.ctype);
      const same = this.appmsgLocal(a.local);
      if (a.local === 0 || a.local >= Appmsg_type_Enum.first) {
        // a number of the cluster's range reads back as the cluster's own, and
        // 0 marks no type, so the app's numbers lie below the range
        a.error = `${a.ctype} has type ${a.local}, outside the app's numbers 1 to ${Appmsg_type_Enum.first - 1}`;
      } else if (same) {
        // the library maps each of the app's numbers to one cluster number,
        // so a second layout of the number is refused, and the first one keeps
        // translating
        a.error = `${same.ctype} registered type ${a.local} already, under layout ${SchemaIdText(same.id)}`;
      }
      this.appmsgs.push(a);
      if (a.error !== "") {
        this.appmsgTell(a);
      }
    }
    this.appmsgAskDrain();
  }

  // AppmsgAskDrain: ask the office, on the connection once it has logged in,
  // for the number of each registered layout that has neither a number nor a
  // refusal and is not asked for yet, with the command appmsg <id> -create
  // under a request id of the library's.
  appmsgAskDrain() {
    if (this.phase !== "live") {
      return;
    }
    for (const a of this.appmsgs) {
      if (!a.settledQ() && a.ask === null) {
        a.ask = this.cliId();
        const line = `appmsg ${SchemaIdText(a.id)} -create`;
        this.out(Enc(x2.UGCmdMsg_Encode, new x2.UGCmdMsg(a.ask, new ams.ProcId(), line), 64 + TextCap(line)));
      }
    }
  }

  // AppmsgLogin: ask again, on the connection that just logged in, for every
  // layout with neither a number nor a refusal.  An answer to an ask out on the
  // lost connection names a request id the library no longer holds, and
  // reaches the app as UAGwMsg.
  appmsgLogin() {
    for (const a of this.appmsgs) {
      a.ask = null;
      a.refusal = "";
    }
    this.appmsgAskDrain();
  }

  // The layout whose ask is out under ID.
  appmsgAsked(id: x2.RequestId): AppmsgReg | undefined {
    const key = ReqKey(id);
    return this.appmsgs.find((a) => a.ask !== null && ReqKey(a.ask) === key);
  }

  // In_GUCmdOutputMsg: take MSG, one output message of a command, and return
  // whether it answers an appmsg ask of the library's.  The command runs on the
  // office of every node, and only the writer's office answers with the
  // x2db.appmsg row of the layout's id, so the row gives the layout its number
  // as it arrives, and the app hears UAAppmsgMsg.  A stderr line may come from
  // any office, or from the gateway, ahead of the writer's row, so it settles
  // nothing: the first one is kept, and the end of the command makes it the
  // refusal when no row came (appmsgEnd).
  appmsgOutput(msg: x2.GUCmdOutputMsg): boolean {
    const a = this.appmsgAsked(msg.request_id);
    if (a) {
      const stderr = msg.logcat === "stderr";
      for (const raw of msg.text.split("\n")) {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        const tup = ReadTuple(line);
        if (stderr && line !== "" && a.refusal === "") {
          a.refusal = line;
        } else if (!stderr && tup.head === "x2db.appmsg" && a.type === 0 && tup.get("appmsg") === SchemaIdText(a.id)) {
          a.type = ReadAppmsgType(tup.get("type"));
          if (a.type !== 0) {
            this.appmsgTell(a);
          }
        }
      }
    }
    return a !== undefined;
  }

  // AppmsgEnd: take MSG, the end of a request, and return whether it ends an
  // appmsg ask; a layout that got no number by then is refused, with the first
  // stderr line of the command.
  appmsgEnd(msg: x2.GUEndRequestMsg): boolean {
    const a = this.appmsgAsked(msg.request_id);
    if (a) {
      a.ask = null;
      if (!a.settledQ()) {
        a.error = a.refusal !== "" ? a.refusal : "the office gave the layout no type number";
        this.appmsgTell(a);
      }
    }
    return a !== undefined;
  }

  // AppmsgOut with apply false: whether every app message among the frames
  // RECS has its number.  A message sent under the app's own number would stay
  // on the stream under a number another app may use.
  appmsgOutQ(recs: Uint8Array[]): boolean {
    return recs.every((rec) => {
      const leaf = HeadFrame(rec.subarray(OutermostAt(rec)));
      const a = leaf ? this.appmsgLocal(FrameType(leaf)) : undefined;
      return !a || a.type !== 0;
    });
  }

  // AppmsgOut with apply true: REC, one frame of a publish, with the cluster's
  // number in its outermost app message.  The app's bytes keep its own numbers.
  appmsgOut(rec: Uint8Array): Uint8Array {
    const at = OutermostAt(rec);
    const leaf = HeadFrame(rec.subarray(at));
    const a = leaf ? this.appmsgLocal(FrameType(leaf)) : undefined;
    if (!a || a.type === 0) {
      return rec;
    }
    const ret = rec.slice();
    new DataView(ret.buffer).setUint32(at, a.type, true);
    return ret;
  }

  // AppmsgInOne over each message of BUF from AT to END, the messages of a
  // record back to back: each outermost app message whose type is the number
  // the office gave a registered layout takes the app's number back, in place.
  appmsgInPayload(buf: Uint8Array, at: number, end: number) {
    const view = new DataView(buf.buffer, buf.byteOffset);
    for (;;) {
      const frame = HeadFrame(buf.subarray(at, end));
      if (!frame) {
        break;
      }
      const leaf = at + OutermostAt(frame);
      const typ = view.getUint32(leaf, true);
      const a = typ >= Appmsg_type_Enum.first ? this.appmsgs.find((r) => r.type === typ) : undefined;
      if (a) {
        view.setUint32(leaf, a.local, true);
      }
      at += frame.length;
    }
  }

  // AppmsgIn: FRAME, a Txnmsg, with the app's own numbers.
  appmsgInTxn(frame: Uint8Array): Uint8Array {
    if (this.appmsgs.length === 0 || frame.length < x2.Txnmsg.size()) {
      return frame;
    }
    const buf = frame.slice();
    this.appmsgInPayload(buf, x2.Txnmsg.size(), HeadFrame(buf)?.length ?? 0);
    return buf;
  }

  // AppmsgIn: FRAME, a GUQueryRecMsg, with the app's own numbers in each Txnmsg
  // among its records.
  appmsgInQuery(frame: Uint8Array): Uint8Array {
    if (this.appmsgs.length === 0) {
      return frame;
    }
    let rec: Uint8Array;
    try {
      rec = x2.GUQueryRecMsg_Decode(new DataView(frame.buffer, frame.byteOffset, frame.length), 0).rec;
    } catch {
      return frame;
    }
    const buf = frame.slice();
    let at = frame.length - rec.length;
    for (;;) {
      const r = HeadFrame(buf.subarray(at));
      if (!r) {
        break;
      }
      if (FrameType(r) === x2.x2_Msgtype.Txnmsg && r.length >= x2.Txnmsg.size()) {
        this.appmsgInPayload(buf, at + x2.Txnmsg.size(), at + r.length);
      }
      at += r.length;
    }
    return buf;
  }

  // ---------------------------------------------------------------------------
  // The reader: records and gaps

  // A record (In_Txnmsg).  It names itself on three axes, the partition, the
  // stream and the lane.  Every fetch out whose stream id is one of the three,
  // and whose position consumed the record covers on that axis, takes it: the
  // app hears one UARecordsMsg with the whole Txnmsg under that fetch's id, and
  // the fetch's position moves past the record's messages.  The record can
  // begin below the position, after a refetch from the middle of it, and
  // UARecordsMsg.skip counts the messages the fetch already delivered.  A fetch
  // at its end takes no more.  A record no fetch takes is a copy, dropped.
  onTxn(msg: x2.Txnmsg, frame: Uint8Array) {
    const id = msg.stream_id;
    const n = BigInt(Math.max(1, msg.nmsg));
    // the record's id on each axis, null on an axis it has no position on
    const lane = new x2.StreamId(PartOf(id).value);
    lane.lane = id.lane;
    const at: Record<Axis, bigint | null> = {
      part: PartOf(id).value,
      stream: id.stream !== STREAM_NONE ? KeyOf(id) : null,
      lane: id.lane !== LANE_NONE ? lane.value : null,
    };
    const part_seq = BigInt.asUintN(64, msg.part_seq);
    const stream_seq = BigInt.asUintN(64, msg.stream_seq);
    const lane_seq = BigInt.asUintN(64, msg.lane_seq);
    for (const f of this.fetches.values()) {
      const seq = AxisSeq(f.axis, part_seq, stream_seq, lane_seq);
      if (f.out && at[f.axis] === f.sid.value && seq !== SEQ_NONE && seq <= f.pos && f.pos < seq + n && f.pos < f.end) {
        const skip = Number(f.pos - seq);
        f.pos = seq + n;
        this.tell(Enc(x2.UARecordsMsg_Encode, new x2.UARecordsMsg(f.id, skip, frame), 32 + frame.length));
      }
    }
  }

  // Positions [beg, end) of a fetch's stream hold no record for its reader, since
  // retention freed them or the reader may not read their keys (In_GapMsg).  The
  // app hears UAGapMsg, and a position consumed inside the gap moves to its end.
  // A gap under no fetch out is a protocol error.
  onGap(msg: x2.GapMsg) {
    const req = this.reqs.get(ReqKey(msg.request_id));
    if (!req || (req.kind !== "fetch" && req.kind !== "dead")) {
      throw new ProtocolError("gap names no fetch out");
    }
    // a gap of a fetch the library killed is dropped
    const f = req.kind === "fetch" ? req.fetch : null;
    const beg = BigInt.asUintN(64, msg.beg);
    const end = BigInt.asUintN(64, msg.end);
    if (f) {
      this.tell(Enc(x2.UAGapMsg_Encode, new x2.UAGapMsg(f.id, f.sid, beg, end), 64));
    }
    if (f && beg <= f.pos && f.pos < end) {
      f.pos = end;
    }
  }

  // ---------------------------------------------------------------------------
  // Connection loss

  // Lose: the connection is gone, with every answer it owed.  The app hears
  // UADisconnectedMsg.  Requests out, write handles, pubcredit grants and room
  // marks go with the connection, and so do the opens the app released, the
  // gateway's hold of each stream, and the answers to syncs and closes out.  A
  // refused reopen whose end never came is settled now (refusal).  An open not
  // yet ended goes out again at the next login, and so do the roles that
  // something holds, their owed syncs and closes, and their fetches from the
  // position consumed.  A fetch whose abort was out, or whose range is
  // delivered, ends now; one on a stream the library forgets ends with tidy,
  // which runs here since a tick's silence also loses the connection.
  lose() {
    const refused = [...this.reqs.values()].filter((q) => q.kind === "reopen" && q.refused && !q.stream.gone);
    this.phase = "waiting";
    this.hbOn = false;
    this.connect = null;
    this.reqs.clear();
    this.nreopen = 0;
    this.dirtyAll = true;
    this.closesOut.clear();
    this.syncQ = [];
    this.grants.clear();
    this.roomMarks = [];
    for (const open of [...this.opens.values()]) {
      open.out = false;
      if (open.closing) {
        this.openDrop(open);
      }
    }
    // the roles stay until the next login works them out from the holders
    for (const s of this.streams.values()) {
      s.wsid = null;
      s.readOn = false;
      s.syncOut = false;
      s.closeOut = false;
      s.gk = false;
      s.reopening = [0, 0];
    }
    this.tell(Enc(x2.UADisconnectedMsg_Encode, new x2.UADisconnectedMsg(), 16));
    // a refused reopen of the write role settles before one of the read role
    for (const q of [...refused].sort((a, b) => Number(b.kind === "reopen" && b.write) - Number(a.kind === "reopen" && a.write))) {
      if (q.kind === "reopen") {
        this.refusal(q.stream, q.write, q.reason, q.text);
      }
    }
    for (const f of [...this.fetches.values()]) {
      const wasOut = f.out;
      f.out = false;
      if (f.stream.gone || f.aborting) {
        this.fetchEnd(f, 1, f.abortText);
      } else if (wasOut && f.pos >= f.end) {
        this.fetchEnd(f, 0, "");
      }
    }
    this.tidy();
  }
}
