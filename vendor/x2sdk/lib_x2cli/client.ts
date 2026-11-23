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
// Source: ts/lib_x2cli/client.ts
//

// The TypeScript client of X2: the x2cli library (x2cli.ts), at x2cli contract
// revision 8 (txt/x2/x2cli.md), run on the JavaScript event loop beside the
// app.  txt/rule/sdk.md says which work the x2cli library owns and which the
// loop owns.
//
// The JavaScript event loop is a standard event loop: one thread waits for the
// next input and handles it to completion before it takes the next one.  An
// input is bytes from the gateway, a timer, or an input the app registered,
// such as a line of its standard input.  The Client handles the inputs it owns
// by calling the x2cli library: each gateway frame, the outcome of each dial,
// the end of the connection, and the clock's tick.  After each call it carries
// out what the call made, in the order the library made it.  It writes each
// gateway frame to the connection, dials or hangs up when the library orders
// it, and hands each event to the listeners.  So every event reaches the
// listeners before the loop takes another input, and a request that a listener
// makes reaches the library after the event that the listener heard.
//
// The app makes its requests by calling the Client, from a listener or from
// the handler of any input of its own.  Each request calls the x2cli library
// and returns at once, with the refusal when the library refuses it.  Every
// answer arrives later as an event.  A listener runs to completion and never
// waits, since the loop takes no other input while it runs: a listener that
// waits holds back the heartbeat and every other input.  Events are delivered
// from inside the socket or timer callback that caused them, or from inside
// the request that caused them.  The outputs of a request made from a listener
// follow those of the input still being delivered.
//
// The Client keeps no protocol state, by txt/rule/sdk.md: its fields are the
// transport, the clock, event delivery and request ids, all of them private.
// A fetch's position, which messages of a record are new, and when no gateway
// is reachable are the x2cli library's, and reach the app as the library says
// them.  The app keeps its own state, such as a producer's next seqno, in
// plain fields that its listeners change.  The Writer (writer.ts) and the
// Reader (reader.ts) keep such state for the app, inside the loop as a
// listener does.
//
// Send buffer: a request writes its frames to the transport at once, and the
// transport holds what the link has not taken yet.  queued() says how many
// bytes that is, and waitUnsent() settles once it falls to a bound, which is
// how a producer bounds its buffer.  Nothing else waits on it: a publish wakes
// no event listener, and taking an event wakes no writer.
//
// Transports: a WebSocket on the gateway's HTTP port (ws:// or wss://, the
// transport the rest of lib_x2cli speaks), and a plain TCP connection to the
// gateway's native port (tcp://host:port).  Both carry the same frames, which
// the Client cuts out of the byte stream with processFrames and hands to the
// x2cli library one at a time.
//
// Request ids: the app names each open, fetch and acked publish by an
// x2.RequestId.  The Client takes them from index.ts's requestIdGen, so they
// never meet the ids of a query, a command or a watch that the WsSend*
// encoders send through sink.  The ids are returned and reported as their
// bigint value.  Streams are named by the bigint value of the x2.StreamId that
// "opened" reports.
//
// Transport facts: the Client adds what it knows of the transport to its own
// events, outside the x2cli contract.  "authok" carries the gateway it dialed,
// "disconnected" that gateway and the socket's error, "unreachable" the error
// of the last failure, and "ended" the gateway and the error of the last dial
// or connection that ended, and whether it was a dial.
//
// The producer owns its seqnos.  publish() takes the seqno of its first record.
// After a reconnect the app hears "opened" again, with reopen set and the
// stream's eof.  An append writer's eof is its own, so its producer publishes
// again what it holds past the eof.  A lane eof counts every writer of the
// stream, so a lane producer publishes on from the eof.  The Client keeps no
// copy of what it sent, and neither does the x2cli library.
import * as x2 from "../gen/x2_gen";
import { AxisOf, AxisSeq, X2cli, type Output, type Refusal } from "./x2cli";
import { processFrames, requestIdGen, ReadStreamRecord, RecordMessages, type FrameState, type X2SendSink } from "./index";

// ============================================================================
// Options and events
// ============================================================================

// How a Client connects and what its x2cli library is told.  Times are
// milliseconds.
export interface ClientOptions {
  // The gateways, dialed in turn from a random one: ws://, wss:// or
  // tcp://host:port, or host:port for a WebSocket at /.well-known/x2.
  gw: string | string[];
  // Bearer token `<id>.<secret>`; none logs in with no credentials.
  token?: string;
  // The cluster a gateway must announce in its connect answer before the
  // token goes out; a gateway that announces another ends the Client
  // (Unauthorized, with the "ended" event's mismatch).  Empty checks none.
  env?: string;
  // Ask for heartbeats; the x2cli library sends one a second and drops a
  // connection silent for 10.  hbtimeout is the gateway's idle drop to ask
  // for, in seconds; 0 keeps the gateway's.
  hb?: boolean;
  hbtimeout?: number;
  // Passes over the gateways per outage before the x2cli library ends; 0
  // dials each once.  The default never gives up.
  maxRetry?: number;
  // The least time between two dials of one gateway, and the time a dial has
  // to answer (0 waits for ever).
  backoff?: number;
  timeout?: number;
  // Ask for pubcredit; the x2cli library then refuses a publish that does not
  // fit.
  pubcredit?: boolean;
  // The filesystem id the cluster must name: 32 hex digits or the dashed
  // uuid form.  Empty takes the first one a gateway names.
  fsid?: string;
  // The clock's tick.
  tick?: number;
  // The WebSocket class to dial with: a browser's, the `ws` package's, or by
  // default the global one, which Node has from version 22.
  WebSocket?: WebSocketCtor;
}

// A WebSocket class with the browser surface the Client uses.
export type WebSocketCtor = new (url: string) => WebSocketLike;

// The browser WebSocket surface the Client uses; `ws` satisfies it too.
export interface WebSocketLike {
  binaryType: string;
  bufferedAmount?: number;
  send(data: Uint8Array): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  // stop and resume reading the socket: the `ws` package has both, and a
  // browser's WebSocket has neither
  pause?(): void;
  resume?(): void;
}

// The revision of the x2cli contract the library keeps, and the refusal every
// request returns.  Why a request was refused (Refusal.why), how a sync or a
// write role ended (the "syncend" and "writeend" events) and how the last
// gateway failed (the "unreachable" event) are the generated enums of the x2
// codec: x2.Refusal_why_Enum, x2.UASyncEndMsg_why_Enum,
// x2.UAWriteEndMsg_why_Enum and x2.UAUnreachableMsg_why_Enum.  The library
// ends for an x2.Reason, which the "ended" event carries.
export { CONTRACT, type Refusal } from "./x2cli";

// The largest position, which a read takes as "follow the live tail".
export const TAIL = 0xffffffffffffffffn;

// What a delivered record's carrier says about one of its messages: its
// position on each axis (absent is all ones), the stream it sits in with the
// lane taken off, the producer's and the sequencer's times in ns, and the txn
// and sequencing epoch that emitted it.
export interface Carrier {
  stream: bigint;
  part_seq: bigint;
  stream_seq: bigint;
  lane_seq: bigint;
  event_time_ns: bigint;
  seq_time_ns: bigint;
  src: number;
  epoch: number;
}

// An event from the x2cli library, one per UA message it made.  RID is the
// value of the request id the event answers, null when it answers no request;
// SID is the value of a stream id, null when it names no stream.
export type ClientEvent =
  // a login; ADDR is the gateway the Client dialed, as the options named it
  | { kind: "authok"; user: string; clustername: string; acklevel: number; hbtimeout: number; addr: string }
  // REOPEN says the open held the stream before: the answer of a reopen;
  // WRITE says the answer is of the write role, an answer to a lane or
  // append open
  | { kind: "opened"; rid: bigint; sid: bigint; eof: bigint; beg: bigint; partBeg: bigint; single: boolean; reopen: boolean; write: boolean; name: string }
  | { kind: "openend"; rid: bigint; retcode: number; text: string }
  // the messages of one record that fetch RID had not had: the x2cli library
  // says the first SKIP messages of the record were delivered before, and RECORDS and
  // CARRIERS hold the rest, each message's payload frame and its carrier,
  // which names its position on every axis; TXN is the whole Txnmsg as the
  // gateway sent it
  | { kind: "records"; rid: bigint; skip: number; records: Uint8Array[]; carriers: Carrier[]; txn: Uint8Array }
  | { kind: "fetchend"; rid: bigint; retcode: number; text: string }
  | { kind: "gap"; rid: bigint; sid: bigint; beg: bigint; end: bigint }
  // the sync of SID ended, once per sync the client accepted: WHY, an
  // x2.UASyncEndMsg_why_Enum value, is answered with the eof, or refused,
  // role_ended or x2cli_ended, with the gateway's REASON and TEXT when it gave
  // one
  | { kind: "syncend"; sid: bigint; eof: bigint; why: number; reason: number; text: string }
  // the write role of open RID on SID ended without the app asking: WHY, an
  // x2.UAWriteEndMsg_why_Enum value, is closed, the gateway closed it for
  // CLOSEREASON, or refused, the gateway refused the write reopen for REASON
  // with TEXT
  | { kind: "writeend"; rid: bigint; sid: bigint; why: number; closereason: number; reason: number; text: string }
  // userreq answers the app's close; preempted is the gateway taking the stream
  | { kind: "closed"; sid: bigint; reason: number }
  | { kind: "acked"; rid: bigint; sid: bigint; beg: bigint; end: bigint }
  // BEG is the refused seqno of a publish, 0 for a publishAck
  | { kind: "rejected"; rid: bigint | null; sid: bigint; beg: bigint; reason: number }
  | { kind: "pubroom"; sid: bigint }
  | { kind: "appmsg"; sid: Uint8Array; localType: number; clusterType: number; error: string }
  | { kind: "gwerror"; rid: bigint | null; sid: bigint | null; reason: number; text: string }
  | { kind: "gwmsg"; msg: Uint8Array }
  // a connection that was up ended: ADDR is its gateway, and ERROR the
  // socket's error, empty when the gateway closed the connection or the
  // Client hung up
  | { kind: "disconnected"; addr: string; error: string }
  // before the first login, every gateway of the list failed once; WHY, an
  // x2.UAUnreachableMsg_why_Enum value, says how the last one failed (dial,
  // timeout or lost), and ERROR is the transport's error, when it gave one.
  // The x2cli library goes on dialing.  It sends the event at most once, and
  // never after a login.
  | { kind: "unreachable"; why: number; error: string }
  // the x2cli library ended for good, for REASON, an x2.Reason value: Success
  // when the app left, Unauthorized for a refused login, Bad_signature,
  // Bad_filesystem, Gateway_unreachable when the retry budget is spent, or
  // Protocol_error.  ADDR and ERROR are the gateway and the error of the last
  // dial or connection that ended, empty before any did, and DIAL says it was
  // a dial that never came up.  MISMATCH, present only when a gateway's
  // connect answer named a cluster other than the options' env, names the
  // intended cluster and the announced one.
  | { kind: "ended"; reason: number; addr: string; error: string; dial: boolean; mismatch?: { intended: string; announced: string } };

export type ClientListener = (ev: ClientEvent) => void;

// The largest frame the Client accepts from a gateway.  A longer length word
// is a framing desync, which processFrames reports by throwing.
const FRAME_MAX = 64 * 1024 * 1024;

// The null stream id, all ones, which names no stream.
const SID_NONE = new x2.StreamId().value;

// ============================================================================
// Frames
// ============================================================================

// Encode MSG with ENC into a frame of at most CAP bytes.
function Enc<T>(enc: (view: DataView, offset: number, msg: T) => number, msg: T, cap: number): Uint8Array {
  const buf = new Uint8Array(cap);
  const n = enc(new DataView(buf.buffer), 0, msg);
  return buf.subarray(0, n);
}

// The frames of BYTES, back to back; a length that runs past the end stops the
// walk.
export function SplitRecords(bytes: Uint8Array): Uint8Array[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ret: Uint8Array[] = [];
  let off = 0;
  while (off + 8 <= bytes.length) {
    const len = view.getUint32(off + 4, true);
    if (len < 8 || off + len > bytes.length) {
      break;
    }
    ret.push(bytes.subarray(off, off + len));
    off += len;
  }
  return ret;
}

// RECORDS, each one whole frame, back to back in one buffer.
function JoinRecords(records: Uint8Array[]): Uint8Array {
  const ret = new Uint8Array(records.reduce((n, r) => n + r.length, 0));
  let off = 0;
  for (const r of records) {
    ret.set(r, off);
    off += r.length;
  }
  return ret;
}

// The value of request id ID, or null for an id of proc 0, which names no
// request.
function RidOf(id: x2.RequestId): bigint | null {
  return id.proc_id.value === 0 ? null : id.value;
}

// The value of stream id SID, or null for the null id.
function SidOf(sid: x2.StreamId): bigint | null {
  return sid.value === SID_NONE ? null : sid.value;
}

// One message of a "records" event: its payload frame, its carrier, and its
// position on the axis of the stream id a fetch reads.
export interface Message {
  payload: Uint8Array;
  carrier: Carrier;
  pos: bigint;
}

// The messages of "records" event EV, the x2cli library's skip left out, with
// each one's position on the axis that SID, the stream, partition or lane id
// the fetch reads, names: the axis on which the library took the record for
// the fetch (AxisOf).
export function MessagesOf(ev: Extract<ClientEvent, { kind: "records" }>, sid: bigint): Message[] {
  const axis = AxisOf(new x2.StreamId(sid));
  return ev.records.map((payload, i) => {
    const carrier = ev.carriers[i];
    return { payload, carrier, pos: AxisSeq(axis, carrier.part_seq, carrier.stream_seq, carrier.lane_seq) };
  });
}

// The data of an x2 RawMsg record frame RECORD read as UTF-8 text, or null.
export function RawText(record: Uint8Array): string | null {
  const view = new DataView(record.buffer, record.byteOffset, record.byteLength);
  return record.length >= 8 && view.getUint32(0, true) === x2.x2_Msgtype.RawMsg ? rawdec.decode(x2.RawMsg_Decode(view, 0).data) : null;
}

// The record frame of an x2 RawMsg whose data is DATA: bytes as they are, or
// text as UTF-8.
export function RawRecord(data: string | Uint8Array): Uint8Array {
  const bytes = typeof data === "string" ? rawenc.encode(data) : data;
  return Enc(x2.RawMsg_Encode, new x2.RawMsg(bytes), 16 + bytes.length);
}
const rawenc = new TextEncoder();
const rawdec = new TextDecoder();

// The bytes of a filesystem id given as 32 hex digits, dashed or not; zero
// for an empty or malformed one.
function FsidBytes(text: string): Uint8Array {
  const hex = text.replace(/-/g, "");
  const ret = new Uint8Array(16);
  if (/^[0-9a-fA-F]{32}$/.test(hex)) {
    for (let i = 0; i < 16; i++) {
      ret[i] = parseInt(hex.substr(2 * i, 2), 16);
    }
  }
  return ret;
}

// ============================================================================
// Transports
// ============================================================================

// What a transport tells the Client about its one connection.
export interface ConnSink {
  up(): void; // the connection is open
  data(bytes: Uint8Array): void; // bytes arrived
  down(why?: string): void; // the dial failed, or the open connection closed, with the error WHY; empty or none for a close without one
}

// One connection to one gateway.  A transport reports each of up and down at
// most once, and never after close().
export interface Conn {
  send(frame: Uint8Array): void;
  close(): void;
  pause?(paused: boolean): void; // stop or resume reading, where the transport can
  queued?(): number; // bytes sent that the link has not taken yet
}

// A dialer makes one connection to URL and reports to SINK.  The test suite
// passes its own; the default picks a WebSocket or TCP by the URL's scheme.
export type Dialer = (url: string, sink: ConnSink) => Conn;

// Dial URL over a WebSocket made with CTOR.
function WsDial(ctor: WebSocketCtor, url: string, sink: ConnSink): Conn {
  const ws = new ctor(url);
  let state: "dialing" | "up" | "down" = "dialing";
  // `ws` ignores a pause before the socket opens, so the open applies it
  let wantPause = false;
  const down = (why: string) => {
    if (state !== "down") {
      state = "down";
      sink.down(why);
    }
  };
  ws.binaryType = "arraybuffer";
  ws.onopen = () => {
    if (state === "dialing") {
      state = "up";
      if (wantPause) {
        ws.pause?.();
      }
      sink.up();
    }
  };
  ws.onmessage = (ev) => {
    if (state === "up") {
      const d = ev.data;
      sink.data(d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d as ArrayBufferLike));
    }
  };
  ws.onerror = (ev) => down((ev as { message?: string }).message || "the WebSocket failed");
  ws.onclose = () => down("");
  return {
    send(frame) {
      ws.send(frame);
    },
    queued() {
      return ws.bufferedAmount ?? 0;
    },
    pause(paused) {
      wantPause = paused;
      if (paused) {
        ws.pause?.();
      } else {
        ws.resume?.();
      }
    },
    close() {
      state = "down";
      ws.close();
    },
  };
}

// The text of the socket error E as lib_x2cli prints it: the errno's text,
// with UTIL's spelling and a capital first letter, as strerror spells it; the
// error's message when it carries no errno.
function ErrText(e: Error & { errno?: number }, util: typeof import("node:util")): string {
  const text = typeof e.errno === "number" ? util.getSystemErrorMessage(e.errno) : e.message;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Dial URL, tcp://host:port, over a plain TCP connection.  node:net is loaded
// on first use, so a page that never dials TCP can still load this module.
function TcpDial(url: string, sink: ConnSink): Conn {
  const u = new URL(url);
  let state: "dialing" | "up" | "down" = "dialing";
  let sock: import("node:net").Socket | null = null;
  const queue: Uint8Array[] = [];
  let wantPause = false;
  const down = (why: string) => {
    if (state !== "down") {
      state = "down";
      sink.down(why);
    }
  };
  Promise.all([import("node:net"), import("node:util")]).then(
    ([net, util]) => {
      if (state !== "down") {
        // IPv4 alone, as lib_x2cli resolves a gateway address: a loopback name reaches 127.0.0.1,
        // the address the instance judge took for the instance's gateway, never an [::1] socket
        const s = net.connect({ host: u.hostname, port: Number(u.port), family: 4 });
        sock = s;
        s.setNoDelay(true);
        s.on("connect", () => {
          if (state === "dialing") {
            state = "up";
            sink.up();
          }
        });
        s.on("data", (b: Uint8Array) => {
          if (state === "up") {
            sink.data(b);
          }
        });
        s.on("error", (e: Error) => down(ErrText(e, util)));
        // a close with no error before it is the gateway's own
        s.on("close", () => down(""));
        for (const f of queue.splice(0)) {
          s.write(f);
        }
        if (wantPause) {
          s.pause();
        }
      }
    },
    (e) => down(String(e)),
  );
  return {
    queued() {
      return sock ? sock.writableLength : queue.reduce((n, f) => n + f.length, 0);
    },
    send(frame) {
      // the x2cli library encodes each frame into a buffer of its own, which
      // nobody writes again, so the socket may hold it until the write drains
      if (sock) {
        sock.write(frame);
      } else {
        queue.push(frame);
      }
    },
    close() {
      state = "down";
      sock?.destroy();
    },
    pause(paused) {
      wantPause = paused;
      if (paused) {
        sock?.pause();
      } else {
        sock?.resume();
      }
    },
  };
}


// The URL of gateway NAME as an option gives it: a bare host:port is a
// WebSocket at /.well-known/x2.  An empty host dials this host, as the empty
// ip of a local instance does in lib_x2cli.
function GwUrl(name: string): string {
  const scheme = /^(wss?|tcp):\/\//.exec(name)?.[0] ?? "";
  const hostport = name.slice(scheme.length);
  const addr = hostport.startsWith(":") ? "127.0.0.1" + hostport : hostport;
  return scheme !== "" ? scheme + addr : "ws://" + addr + "/.well-known/x2";
}

// ============================================================================
// The client
// ============================================================================

// A caller of waitUnsent(): the bound it waits for, and its promise's resolve.
interface UnsentWait {
  below: number;
  resolve: (ok: boolean) => void;
}

// An X2 client: the x2cli library, the connection and the clock, on the
// JavaScript event loop.
export class Client {
  #cli: X2cli;
  #gwlist: { name: string; url: string }[]; // the gateways, as the options named them and as URLs, in the library's rotation order
  #gwidx = 0; // the gateway the next dial takes
  #dialer: Dialer;
  #proc: number; // the proc id value of every request id this client makes
  #conn: Conn | null = null; // the connection, while one is dialed or up
  #connToken: object | null = null; // names the connection its callbacks may report for
  #connUp = false; // the connection is open
  #connAddr = ""; // the gateway of the connection, as the options named it
  #lastAddr = ""; // the gateway of the last dial or connection that ended
  #lastError = ""; // the transport's error for it, empty for none
  #lastDial = false; // it was a dial that never came up
  #leaving = false; // the app left (leave)
  #bufToken: object | null = null; // the connection whose bytes the receive buffer holds
  #paused = false; // the gateway's input is held: the app paused it, or a read is full
  #appPaused = false; // the app holds the gateway's input (pause)
  #holders = new Set<object>(); // the reads that hold it while full (holdInput)
  #nwait = 0; // the calls of a Writer or openWriter waiting for an answer (beginWait), which lift the reads' hold
  #held: Array<[object, Uint8Array]> = []; // bytes that arrived while paused
  #stepping = 0; // depth of #onBytes calling the library with frames: bytes a lifted hold releases wait until it is 0
  #draining = false; // #drainHeld is taking the held bytes
  // the listeners of helpers such as the Writer and the Reader, which hear
  // each event first, and the app's; on() and its stop replace each array
  // whole, so a delivery walks the arrays it started with
  #helpers: ClientListener[] = [];
  #listeners: ClientListener[] = [];
  #outq: Output[] = []; // the library's outputs to carry out, in order
  #routing = false; // outq is being carried out
  #waits: UnsentWait[] = []; // callers of waitUnsent()
  #waitTimer: ReturnType<typeof setTimeout> | null = null; // polls the transport for them
  #started = false;
  #tickMs: number;
  #ticker: ReturnType<typeof setInterval> | null = null;
  // the receive buffer processFrames cuts frames from
  #rx: FrameState = { in_buf: new Uint8Array(64 * 1024), in_max: FRAME_MAX, in_start: 0, in_end: 0 };

  // A client for OPTS.  DIALER replaces the transports, for a test.
  constructor(opts: ClientOptions, dialer?: Dialer) {
    const gw = typeof opts.gw === "string" ? opts.gw.split(",") : opts.gw;
    const gws = gw
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .map((name) => ({ name, url: GwUrl(name) }));
    if (gws.length === 0) {
      throw new Error("x2 client: no gateway named");
    }
    // the rotation starts at a random gateway, so clients given one list
    // spread over it
    const start = Math.floor(Math.random() * gws.length);
    this.#gwlist = [...gws.slice(start), ...gws.slice(0, start)];
    const ctor = opts.WebSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
    this.#dialer =
      dialer ??
      ((url, sink) => {
        let ret: Conn;
        if (url.startsWith("tcp://")) {
          ret = TcpDial(url, sink);
        } else if (ctor) {
          ret = WsDial(ctor, url, sink);
        } else {
          throw new Error("x2 client: no WebSocket class; pass options.WebSocket");
        }
        return ret;
      });
    this.#tickMs = opts.tick ?? 100;
    this.#proc = requestIdGen.next_request_id.proc_id.value;
    const ns = (ms: number) => BigInt(Math.round(ms * 1e6));
    this.#cli = new X2cli({
      proc_id: this.#proc,
      ngw: this.#gwlist.length,
      hb: opts.hb ?? true,
      hbtimeout: opts.hbtimeout ?? 0,
      pubcredit: opts.pubcredit ?? false,
      conn_max_retry: opts.maxRetry ?? 0xffffffff,
      conn_backoff: ns(opts.backoff ?? 1000),
      conn_timeout: ns(opts.timeout ?? 10000),
      fsid: FsidBytes(opts.fsid ?? ""),
      token: opts.token ?? "",
      env: opts.env ?? "",
    });
  }

  // ---------------------------------------------------------------------------
  // The app's requests

  // Call LISTENER with every event from here on, in the order the x2cli
  // library made them.  Returns the call that stops it.  The listeners of a
  // HELPER, such as a Writer (writer.ts) or a Reader (reader.ts), hear each
  // event before every listener of the app, so a helper's state is current
  // when the app calls it from its own listener.  Within each group the
  // listeners hear an event in the order they were added, and a listener
  // added during an event hears the events after it.
  on(listener: ClientListener, helper = false): () => void {
    if (helper) {
      this.#helpers = [...this.#helpers, listener];
    } else {
      this.#listeners = [...this.#listeners, listener];
    }
    return () => {
      this.#helpers = this.#helpers.filter((l) => l !== listener);
      this.#listeners = this.#listeners.filter((l) => l !== listener);
    };
  }

  // The next event that PRED accepts, or a rejection after TIMEOUT ms; a
  // timeout of 0 waits for ever.
  next(pred: (ev: ClientEvent) => boolean, timeout = 0): Promise<ClientEvent> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const off = this.on((ev) => {
        if (pred(ev)) {
          off();
          if (timer) {
            clearTimeout(timer);
          }
          resolve(ev);
        }
      });
      if (timeout > 0) {
        timer = setTimeout(() => {
          off();
          reject(new Error("x2 client: no matching event in " + timeout + " ms"));
        }, timeout);
      }
    });
  }

  // Start the clock and the x2cli library, which orders the first dial.
  start() {
    if (!this.#started) {
      this.#started = true;
      this.#ticker = setInterval(() => this.#tick(), this.#tickMs);
      this.#tick();
      this.#call((c) => c.start());
    }
  }

  // A fresh request id, and the id object of request id value V.
  #rid(): bigint {
    return requestIdGen.next().value;
  }
  #ridObj(v: bigint): x2.RequestId {
    const ret = new x2.RequestId();
    ret.proc_id.value = this.#proc;
    ret.value = v;
    return ret;
  }

  // Open every stream NAME selects, in MODE (lane, append or read) under
  // REPLICA, the x2cli library's "A" by default.  Returns the open's request
  // id, or the refusal.  Each stream answers with "opened", which carries its
  // stream id and its eof, the seqno a producer publishes from, and "openend"
  // ends the open.  The x2cli library opens each stream again after a lost
  // connection, and "opened" comes again.
  open(name: string, opts: { mode?: "lane" | "append" | "read"; replica?: string } = {}): bigint | Refusal {
    const rid = this.#rid();
    const mode = opts.mode === "append" ? x2.OpenmodeEnum.append : opts.mode === "read" ? x2.OpenmodeEnum.read : x2.OpenmodeEnum.lane;
    const ref = this.#call((c) => c.open(this.#ridObj(rid), mode, opts.replica ?? "", name));
    return ref ?? rid;
  }

  // End open OPEN: the x2cli library lets go of the streams the open holds,
  // and closes each one that nothing holds any more.  Returns the refusal, or
  // undefined.
  closeOpen(open: bigint): Refusal | undefined {
    return this.#call((c) => c.closeOpen(this.#ridObj(open)));
  }

  // Read positions [BEG, END) of SID, a stream, partition or lane id that
  // "opened" gave; an END of 2^64-1 follows the live tail.  Returns the
  // fetch's request id, or the refusal.  The records arrive as "records"
  // events, each position once, and "fetchend" ends the fetch.  The x2cli
  // library carries the fetch across a lost connection from the position the
  // app has had.
  read(sid: bigint, beg: bigint, end: bigint, flags: x2.FetchFlags = new x2.FetchFlags()): bigint | Refusal {
    const rid = this.#rid();
    const ref = this.#call((c) => c.fetch(this.#ridObj(rid), new x2.StreamId(sid), beg, end, flags));
    return ref ?? rid;
  }

  // End fetch FETCH: the gateway stops it, and "fetchend" follows.  Returns
  // the refusal, or undefined.
  abort(fetch: bigint, text = ""): Refusal | undefined {
    return this.#call((c) => c.fetchAbort(this.#ridObj(fetch), text));
  }

  // Publish RECORDS, each one whole frame, on writer SID: the first at seqno
  // SEQ and record i at SEQ+i.  The call does not wait.  Returns the refusal,
  // or undefined when every record went to the transport.  One that pubcredit
  // stops part way is refused no_room naming the first record not sent, and
  // "pubroom" says when to publish from there; a Writer's publish() in
  // writer.ts does that waiting.
  publish(sid: bigint, seq: bigint, records: Uint8Array[] | Uint8Array): Refusal | undefined {
    const payload = records instanceof Uint8Array ? records : JoinRecords(records);
    return this.#call((c) => c.publish(new x2.StreamId(sid), seq, payload));
  }

  // Publish RECORDS on writer SID with an ack: the gateway numbers them and
  // answers "acked" with the positions they took, or "rejected".  Returns the
  // request id both carry, or the refusal.  The answer dies with a lost
  // connection.
  publishAck(sid: bigint, records: Uint8Array[] | Uint8Array): bigint | Refusal {
    const rid = this.#rid();
    const payload = records instanceof Uint8Array ? records : JoinRecords(records);
    const ref = this.#call((c) => c.publishAck(this.#ridObj(rid), new x2.StreamId(sid), payload));
    return ref ?? rid;
  }

  // Ask where writer SID's stream ends once every record sent before is
  // sequenced; one "syncend" ends it, across a lost connection too.  Returns
  // the refusal, or undefined.
  sync(sid: bigint): Refusal | undefined {
    return this.#call((c) => c.sync(new x2.StreamId(sid)));
  }

  // Close stream SID; "closed" answers once its publishes are sequenced.
  // Returns the refusal, or undefined.
  close(sid: bigint): Refusal | undefined {
    return this.#call((c) => c.closeStream(new x2.StreamId(sid)));
  }

  // Send the x2 message FRAME as it is: a query, a command, a watch, the watch
  // rate, in-order delivery.  The answers come back as "gwmsg" and "gwerror".
  // The app states again on every "authok" what belongs to the session.
  // Returns the refusal, or undefined.
  send(frame: Uint8Array): Refusal | undefined {
    return this.#call((c) => c.send(frame));
  }

  // Register TEXT, the canonical text of an openacr layout of one of the app's
  // messages, such as the <Ctype>_Openacr constant of a message of the codecs,
  // which must already be on /sys/schema.  It returns at once, and "appmsg"
  // comes when the layout gets its cluster type number or a refusal.  From then
  // on the client sends each message of the layout under the cluster's number,
  // and hands the app each record under the app's own.  A publish of such a
  // message is refused why 9 (unsettled) until the layout has its number.
  // Registering a layout the office refused asks again.
  // Returns the refusal, or undefined.
  appmsgRegister(text: string): Refusal | undefined {
    return this.#call((c) => c.appmsgRegister(text));
  }

  // The cluster's type number of the outermost app message in MSG: its own
  // type when that is a number of the cluster's range, the number the cluster
  // gave it when the app registered its layout, or 0 when it is neither.
  appmsgClusterType(msg: Uint8Array): number {
    return this.#cli.appmsgClusterType(msg);
  }

  // A request id the client has not given out, for a request the app formats
  // itself and sends with send().  The answers name it by its value.
  requestId(): x2.RequestId {
    return requestIdGen.next();
  }

  // The bytes of gateway frames the client accepted that the link has not
  // taken yet: what the transport holds.
  queued(): number {
    return this.#conn?.queued?.() ?? 0;
  }

  // Settle once at most BELOW bytes are unwritten (queued()), with true, or
  // with false when the link drops first.  A producer that waits for this
  // after each publish bounds its send buffer to BELOW plus one publish.
  waitUnsent(below: number): Promise<boolean> {
    let ret: Promise<boolean>;
    if (this.queued() <= below) {
      ret = Promise.resolve(true);
    } else {
      ret = new Promise((resolve) => this.#waits.push({ below, resolve }));
      this.#pollUnsent();
    }
    return ret;
  }

  // Settle the waitUnsent() callers whose bound the transport has reached, and
  // look again shortly while any is left.  A WebSocket reports no drain, so
  // the client polls, and only while a caller waits.
  #pollUnsent() {
    const n = this.queued();
    const done = this.#waits.filter((w) => n <= w.below);
    this.#waits = this.#waits.filter((w) => n > w.below);
    for (const w of done) {
      w.resolve(true);
    }
    if (this.#waits.length > 0 && this.#waitTimer === null) {
      this.#waitTimer = setTimeout(() => {
        this.#waitTimer = null;
        this.#pollUnsent();
      }, 1);
    }
  }

  // The link dropped: every waitUnsent() caller settles with false.
  #dropUnsent() {
    for (const w of this.#waits.splice(0)) {
      w.resolve(false);
    }
    if (this.#waitTimer !== null) {
      clearTimeout(this.#waitTimer);
      this.#waitTimer = null;
    }
  }

  // The sink the index.ts encoders (WsSendCmd, WsSendWatch, WsSendQueryRange
  // and the rest) write to, which sends each message with send().  Their ids
  // come from the same generator as the client's, so none collide.
  readonly sink: X2SendSink = { send: (data: Uint8Array) => this.send(data.slice()) };

  // Hold the gateway's input while PAUSED, and release it after: the x2cli
  // library stops counting silence, and the Client stops reading the
  // connection.  A TCP connection and a `ws` WebSocket stop reading, so the
  // gateway's input backs up in the kernel and the link.  A browser's
  // WebSocket cannot stop reading, so what arrives while paused waits in this
  // Client's memory, with no bound, until the pause ends.
  pause(paused: boolean) {
    this.#appPaused = paused;
    this.#setPause();
  }

  // Hold the gateway's input for OWNER while HELD, as a read whose queue is
  // full does (reader.ts, Reader), and release OWNER's hold after.  The input
  // stays held while the app's pause or any owner's hold lasts.
  holdInput(owner: object, held: boolean) {
    if (held) {
      this.#holders.add(owner);
    } else {
      this.#holders.delete(owner);
    }
    this.#setPause();
  }

  // Note that a helper, such as openWriter or a Writer (writer.ts), waits for
  // an answer of the gateway's, a sync's or a publish's room, and return the
  // function that ends the wait.
  // While one waits, a full read holds no input back (holdInput), since the
  // answer may be behind that read's records; a read waiting for its own
  // records is no such call.
  beginWait(): () => void {
    let ended = false;
    this.#nwait++;
    this.#setPause();
    return () => {
      if (!ended) {
        ended = true;
        this.#nwait--;
        this.#setPause();
      }
    };
  }

  // Hold or release the gateway's input as the app's pause and the reads'
  // holds together ask, telling the x2cli library when the hold as a whole
  // changes.
  #setPause() {
    const paused = this.#appPaused || (this.#holders.size > 0 && this.#nwait === 0);
    if (paused === this.#paused) {
      return;
    }
    this.#call((c) => c.readPause(paused));
    this.#paused = paused;
    this.#conn?.pause?.(paused);
    this.#drainHeld();
  }

  // Hand the x2cli library what arrived while the input was held, in order,
  // until a read holds it again.  A hold lifted by a listener while the
  // library takes a frame releases nothing until that frame is done: the bytes
  // then wait for the end of the outer #onBytes, which takes them, so the
  // library gets each frame once and in order whoever lifts the hold.
  #drainHeld() {
    if (this.#draining) {
      return; // the drain that runs takes what is held, in a loop
    }
    this.#draining = true;
    try {
      while (this.#stepping === 0 && !this.#paused && this.#held.length > 0) {
        const [token, bytes] = this.#held.shift()!;
        if (this.#connToken === token) {
          this.#onBytes(token, bytes);
        }
      }
    } finally {
      this.#draining = false;
    }
  }

  // End the x2cli library, which hangs up the connection and then sends
  // "ended".
  leave() {
    this.#leaving = true;
    // the library refuses a leave before start() and after its end
    if (this.#call((c) => c.leave())) {
      this.#leaving = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Calling the x2cli library

  // Call the x2cli library with CALL, then carry out what the call made, and
  // return what CALL returned.  The outputs join the end of the output queue,
  // so the outputs of a request made from a listener follow those of the
  // input being delivered, and the library is never called from inside a call
  // of its own.
  #call<T>(call: (cli: X2cli) => T): T {
    const ret = call(this.#cli);
    this.#outq.push(...this.#cli.take());
    this.#drain();
    return ret;
  }

  // Carry out the output queue in order: a frame goes to the gateway, an
  // order to dial or hang up to the transport, and every event to the
  // listeners.  A call made while the queue is being carried out leaves the
  // rest to it.
  #drain() {
    if (!this.#routing) {
      this.#routing = true;
      try {
        while (this.#outq.length > 0) {
          this.#route(this.#outq.shift()!);
        }
      } finally {
        this.#routing = false;
      }
    }
  }

  // Carry out OUT, one output of the x2cli library.
  #route(out: Output) {
    if (out.kind === "dial") {
      this.#dialNow();
    } else if (out.kind === "hangup") {
      // the library hangs up a dial past its deadline, a connection gone
      // silent, the connection it ends with, or what it holds when the app
      // leaves; only the deadline is an error, which lib_x2cli prints as
      // ETIMEDOUT's text
      if (this.#conn) {
        const deadline = !this.#connUp && !this.#leaving;
        this.#ended(deadline ? "Connection timed out" : "", deadline);
      }
      this.#hangup();
    } else if (out.kind === "event") {
      const view = new DataView(out.frame.buffer, out.frame.byteOffset, out.frame.byteLength);
      const ev = this.#eventOf(view, view.getUint32(0, true));
      if (ev) {
        this.#deliver(ev);
      }
    } else {
      this.#conn?.send(out.frame);
    }
  }

  // The ClientEvent that the UA message of TYPE in VIEW carries, or null
  // for a type the app has no event for.
  #eventOf(view: DataView, type: number): ClientEvent | null {
    const T = x2.x2_Msgtype;
    let ret: ClientEvent | null = null;
    switch (type) {
      case T.UAAuthOkMsg: {
        const m = x2.UAAuthOkMsg_Decode(view, 0);
        ret = { kind: "authok", user: m.user, clustername: m.clustername, acklevel: m.acklevel, hbtimeout: m.hbtimeout, addr: this.#connAddr };
        break;
      }
      case T.UAOpenedMsg: {
        const m = x2.UAOpenedMsg_Decode(view, 0);
        ret = { kind: "opened", rid: m.request_id.value, sid: m.stream_id.value, eof: m.eof, beg: m.beg_seq, partBeg: m.part_beg_seq, single: m.single, reopen: m.reopen, write: m.write, name: m.name };
        break;
      }
      case T.UAOpenEndMsg: {
        const m = x2.UAOpenEndMsg_Decode(view, 0);
        ret = { kind: "openend", rid: m.request_id.value, retcode: m.retcode, text: m.text };
        break;
      }
      case T.UARecordsMsg:
        ret = this.#recordsOf(x2.UARecordsMsg_Decode(view, 0));
        break;
      case T.UAFetchEndMsg: {
        const m = x2.UAFetchEndMsg_Decode(view, 0);
        ret = { kind: "fetchend", rid: m.request_id.value, retcode: m.retcode, text: m.text };
        break;
      }
      case T.UAGapMsg: {
        const m = x2.UAGapMsg_Decode(view, 0);
        ret = { kind: "gap", rid: m.request_id.value, sid: m.stream_id.value, beg: m.beg, end: m.end };
        break;
      }
      case T.UASyncEndMsg: {
        const m = x2.UASyncEndMsg_Decode(view, 0);
        ret = { kind: "syncend", sid: m.stream_id.value, eof: m.eof, why: m.why, reason: m.reason.value, text: m.text };
        break;
      }
      case T.UAWriteEndMsg: {
        const m = x2.UAWriteEndMsg_Decode(view, 0);
        ret = {
          kind: "writeend",
          rid: m.request_id.value,
          sid: m.stream_id.value,
          why: m.why,
          closereason: m.closereason.value,
          reason: m.reason.value,
          text: m.text,
        };
        break;
      }
      case T.UAClosedMsg: {
        const m = x2.UAClosedMsg_Decode(view, 0);
        ret = { kind: "closed", sid: m.stream_id.value, reason: m.reason.value };
        break;
      }
      case T.UAAckedMsg: {
        const m = x2.UAAckedMsg_Decode(view, 0);
        ret = { kind: "acked", rid: m.request_id.value, sid: m.stream_id.value, beg: m.beg, end: m.end };
        break;
      }
      case T.UARejectedMsg: {
        const m = x2.UARejectedMsg_Decode(view, 0);
        ret = { kind: "rejected", rid: RidOf(m.request_id), sid: m.stream_id.value, beg: m.beg, reason: m.reason.value };
        break;
      }
      case T.UAPubRoomMsg:
        ret = { kind: "pubroom", sid: x2.UAPubRoomMsg_Decode(view, 0).stream_id.value };
        break;
      case T.UAAppmsgMsg: {
        const m = x2.UAAppmsgMsg_Decode(view, 0);
        ret = { kind: "appmsg", sid: m.schema_id.value.value.slice(), localType: m.local_type, clusterType: m.cluster_type, error: m.error };
        break;
      }
      case T.UAGwErrorMsg: {
        const m = x2.UAGwErrorMsg_Decode(view, 0);
        ret = { kind: "gwerror", rid: RidOf(m.request_id), sid: SidOf(m.stream_id), reason: m.reason.value, text: m.text };
        break;
      }
      case T.UAGwMsg:
        ret = { kind: "gwmsg", msg: x2.UAGwMsg_Decode(view, 0).msg };
        break;
      case T.UADisconnectedMsg:
        ret = { kind: "disconnected", addr: this.#lastAddr, error: this.#lastError };
        break;
      case T.UAUnreachableMsg:
        ret = { kind: "unreachable", why: x2.UAUnreachableMsg_Decode(view, 0).why, error: this.#lastError };
        break;
      case T.UAEndedMsg:
        ret = { kind: "ended", reason: x2.UAEndedMsg_Decode(view, 0).reason.value, addr: this.#lastAddr, error: this.#lastError, dial: this.#lastDial };
        if (this.#cli.announced !== null) {
          ret = { ...ret, mismatch: { intended: this.#cli.cfg.env ?? "", announced: this.#cli.announced } };
        }
        break;
      default:
        break;
    }
    return ret;
  }

  // The "records" event of record M: the messages of its Txnmsg from the
  // x2cli library's SKIP on, which the fetch had not had.  The record can
  // begin before the fetch's position after the library sent the fetch again
  // from inside a record of several messages, and SKIP says how many to leave
  // out.
  #recordsOf(m: x2.UARecordsMsg): ClientEvent | null {
    const bytes = m.txnmsg;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const rec = ReadStreamRecord(view, 0, view.getUint32(0, true));
    let ret: ClientEvent | null = null;
    if (rec) {
      const records: Uint8Array[] = [];
      const carriers: Carrier[] = [];
      for (const one of RecordMessages(view, rec, bytes.length).slice(m.skip)) {
        records.push(bytes.subarray(one.rec.payload_start, one.end));
        carriers.push({
          stream: one.rec.stream,
          part_seq: one.rec.part_seq,
          stream_seq: one.rec.stream_seq,
          lane_seq: one.rec.lane_seq,
          event_time_ns: one.rec.timestamp_ns,
          seq_time_ns: one.rec.seq_time_ns,
          src: one.rec.src,
          epoch: one.rec.epoch,
        });
      }
      ret = { kind: "records", rid: m.request_id.value, skip: m.skip, records, carriers, txn: bytes };
    }
    return ret;
  }

  // Hand EV to the helpers' listeners and then to the app's, after the
  // Client's own bookkeeping.  A listener that throws is reported and the rest
  // still hear the event.
  #deliver(ev: ClientEvent) {
    if (ev.kind === "ended") {
      this.#stop();
    }
    const helpers = this.#helpers;
    const listeners = this.#listeners;
    for (const l of helpers) {
      this.#hear(l, ev);
    }
    for (const l of listeners) {
      this.#hear(l, ev);
    }
  }

  // Call listener L with EV, and report what it throws.
  #hear(l: ClientListener, ev: ClientEvent) {
    try {
      l(ev);
    } catch (e) {
      console.error("x2 client: listener threw:", e);
    }
  }

  // The x2cli library ended: stop the clock and drop the connection.
  #stop() {
    if (this.#ticker) {
      clearInterval(this.#ticker);
      this.#ticker = null;
    }
    this.#hangup();
  }

  // Tell the x2cli library the clock's time, in ns since the epoch.
  #tick() {
    const now = BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6));
    this.#call((c) => c.tick(now));
  }

  // ---------------------------------------------------------------------------
  // The connection

  // The x2cli library orders a dial: dial the gateway after the one dialed
  // last, as the library counts its rotation.  The library times the backoff
  // and the dial.  The connection reports through callbacks that check it is
  // still the client's own, so a connection the client gave up on can say
  // nothing more.  A transport may report from inside the dial; the report
  // then waits in the output queue behind the call that ordered the dial.
  #dialNow() {
    const gw = this.#gwlist[this.#gwidx];
    this.#gwidx = (this.#gwidx + 1) % this.#gwlist.length;
    const token = {};
    this.#connToken = token;
    this.#connUp = false;
    this.#connAddr = gw.name;
    const mine = () => this.#connToken === token;
    const sink: ConnSink = {
      up: () => {
        if (mine() && !this.#connUp) {
          this.#connUp = true;
          this.#call((c) => c.dialed(true));
        }
      },
      data: (bytes) => {
        // bytes that arrive behind held ones wait their turn
        if (mine() && this.#connUp && (this.#paused || this.#held.length > 0)) {
          this.#held.push([token, bytes]);
          this.#drainHeld();
        } else if (mine() && this.#connUp) {
          this.#onBytes(token, bytes);
        }
      },
      down: (why) => {
        if (mine()) {
          const up = this.#connUp;
          this.#ended(why ?? "", !up);
          this.#conn = null;
          this.#connToken = null;
          this.#connUp = false;
          this.#dropUnsent();
          this.#call((c) => (up ? c.lost() : c.dialed(false)));
        }
      },
    };
    try {
      const conn = this.#dialer(gw.url, sink);
      // a transport that failed from inside the dial already gave its token up
      this.#conn = mine() ? conn : null;
      this.#conn?.pause?.(this.#paused);
    } catch (e) {
      this.#ended(String(e), true);
      this.#connToken = null;
      this.#call((c) => c.dialed(false));
    }
  }

  // The dial or the connection of the current gateway ended with the
  // transport's error ERROR, empty for none; DIAL says it was a dial that never
  // came up.  The events after it carry what this notes ("disconnected",
  // "unreachable", "ended").
  #ended(error: string, dial: boolean) {
    this.#lastAddr = this.#connAddr;
    this.#lastError = error;
    this.#lastDial = dial;
  }

  // The x2cli library hangs up: the connection closes, and its close reports
  // nothing, since the library already counts it gone.
  #hangup() {
    const conn = this.#conn;
    this.#conn = null;
    this.#connToken = null;
    this.#connUp = false;
    this.#held = [];
    this.#dropUnsent();
    conn?.close();
  }

  // BYTES arrived on the connection that TOKEN names: cut out each whole
  // frame and hand it to the x2cli library.  The buffer starts empty for each
  // connection.  A frame whose length word cannot be right means the stream
  // can never frame again, and so does a frame of a UA type, which no gateway
  // sends; the library hears badFrame().
  #onBytes(token: object, bytes: Uint8Array) {
    if (this.#bufToken !== token) {
      this.#bufToken = token;
      this.#rx.in_start = 0;
      this.#rx.in_end = 0;
    }
    if (this.#rx.in_start > 0) {
      this.#rx.in_buf.copyWithin(0, this.#rx.in_start, this.#rx.in_end);
      this.#rx.in_end -= this.#rx.in_start;
      this.#rx.in_start = 0;
    }
    if (this.#rx.in_end + bytes.length > this.#rx.in_buf.length) {
      const grown = new Uint8Array(Math.max(this.#rx.in_end + bytes.length, 2 * this.#rx.in_buf.length));
      grown.set(this.#rx.in_buf.subarray(0, this.#rx.in_end));
      this.#rx.in_buf = grown;
    }
    this.#rx.in_buf.set(bytes, this.#rx.in_end);
    this.#rx.in_end += bytes.length;
    this.#stepping++;
    try {
      processFrames(this.#rx, (_view, start, type, length) => {
        // a gateway sends no UA frame, which is the library's event to the app
        if (type >= 3200 && type < 3300) {
          throw new Error("frame type " + type + " is no gateway frame");
        }
        // once a frame has cost the connection, the frames behind it are the
        // dead connection's and go nowhere
        if (this.#connToken === token) {
          const frame = this.#rx.in_buf.slice(start, start + length);
          this.#call((c) => c.frame(frame));
        }
      });
    } catch (e) {
      // the Client judged the connection dead, so it closes it; the library
      // counts it lost and orders no hangup
      if (this.#connToken === token) {
        this.#bufToken = null;
        this.#ended("the connection's framing broke", false);
        this.#hangup();
        this.#call((c) => c.badFrame());
      }
    } finally {
      this.#stepping--;
    }
    // a hold lifted while the frames were taken released what waited
    this.#drainHeld();
  }
}
