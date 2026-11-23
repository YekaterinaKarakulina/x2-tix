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
// Source: ts/lib_x2cli/index.ts
//

// Shared, transport-agnostic x2 wire protocol: the outbound encoders, their
// send scratch, the RequestId generator, the StreamId Dewey-form helpers, and
// the inbound frame de-chunker. Consumed by ts/x2ui (browser WebSocket via
// the dev/nginx proxy) and ts/x2cli (Node `ws`, direct).  The client's
// protocol logic -- handshake, opens, sequenced publish, fetches, recovery after
// a lost connection -- is the x2cli library in x2cli.ts, and client.ts runs it
// on the event loop over a WebSocket or TCP.
import * as x2 from "../gen/x2_gen";
import * as ams from "../gen/ams_gen";
import * as algo from "../gen/algo_gen";
import * as fm from "../gen/fm_gen";

// ============================================================================
// Socket
// ============================================================================

// What the wire encoders actually need: somewhere to push encoded bytes.
// Both the browser `WebSocket` and `ws.WebSocket` satisfy this (their `send`
// accepts an ArrayBufferView), so the encoders never see the transport type.
export interface X2SendSink {
  send(data: Uint8Array): void;
}

// Fuller surface used by connection setup code (x2cli adapters, x2ui GwConn).
export interface X2Socket extends X2SendSink {
  binaryType: string;
  close(): void;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

// ============================================================================
// Send buffer + RequestId generator
// ============================================================================

// Shared outbound encode scratch buffer. One per JS context is enough: x2ui
// runs single-threaded in a tab, x2cli is a short-lived CLI process.
export const ws_sendbuf = new Uint8Array(32768);

// The id this client stamps on outbound messages as their origin (UGPubMsg
// `from`, RequestId `proc_id`): an x2write-typed proc. Built once — every
// sender reads it, none mutates it.
const proc_self = new ams.ProcId();
proc_self.proctype = ams.ProctypeEnum.x2write;

// Monotonic RequestId generator.
export class RequestIdGen {
  next_request_id: x2.RequestId = new x2.RequestId(proc_self, BigInt(1));

  // The generated RequestId constructor stores the ProcId by reference, so
  // each minted id gets its own copy of the origin — one caller mutating a
  // minted id's proc_id must not rewrite the origin stamped on every other.
  next(): x2.RequestId {
    const ret = new x2.RequestId(
      new ams.ProcId(this.next_request_id.proc_id.value),
      this.next_request_id.value,
    );
    this.next_request_id.value++;
    return ret;
  }
}

export const requestIdGen = new RequestIdGen();

export function nextRequestId(): x2.RequestId {
  return requestIdGen.next();
}

// ============================================================================
// Wire encoders
// ============================================================================

// The platform's "inf" sequence value, u64(1)<<62 (what algo reads for the
// literal "inf" and prints past this bound).
export const FETCH_INF: bigint = BigInt(1) << BigInt(62);

// The x2 outbound wire encoders — the only writers of ws_sendbuf.
//
// `requestId` is an explicit parameter rather than always minted here so a
// caller awaiting an id-matched response can thread its own id. Where a
// default exists it mints from the shared generator: the generated RequestId
// constructor yields value 1 with a zero proc_id, which is also the
// generator's first mint, so a constant default would answer to the same key
// as another message's request in any id-keyed response matching. x2ui keys
// its reply tables (opens, acks, error attribution) on the id's value alone,
// so this holds across message types, not only within one. The requestid
// unit test (ts/x2cli/__tests__) sends every defaulting encoder and fails on
// a repeated id or one equal to the generator's seed.

// SASL OAUTHBEARER — the bearer token a cluster minted for a principal at
// fs-create, presented whole as `<id>.<secret>`. RFC 7628 frames it as a
// gs2-header, then key=value pairs, each terminated by 0x01 and the list
// closed by an empty one; the gateway reads the `auth` pair and ignores the
// advisory host/port pairs, so only that one is sent.
//
// A token is the one credential the native protocol carries. The gateway's
// registry of mechanisms a UGAuthMsg may name holds OAUTHBEARER alone: a
// password exists only for the third-party front ends (Kafka, MQTT, NATS,
// RESP) whose clients cannot present a bearer token.
export function WsSendAuthToken(sock: X2SendSink, token: string) {
  const authData = "n,,\x01auth=Bearer " + token + "\x01\x01";
  const authMsg = new x2.UGAuthMsg(
    new x2.AuthStatus(0),
    "oauthbearer",
    authData,
  );
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.UGAuthMsg_Encode(view, 0, authMsg);
  sock.send(ws_sendbuf.subarray(0, length));
}

// The credential-less auth: an UGAuthMsg with no mechanism and no data asks
// the gateway to keep the connection's pre-authenticated identity — anon for
// a plain socket client — and it answers success naming that principal. This
// is a different message from PLAIN with empty fields, which the gateway
// refuses as bad credentials and closes the connection on.
export function WsSendAuthAnon(sock: X2SendSink) {
  const authMsg = new x2.UGAuthMsg(new x2.AuthStatus(0), "", "");
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.UGAuthMsg_Encode(view, 0, authMsg);
  sock.send(ws_sendbuf.subarray(0, length));
}

// Ask for the records an index holds under one key or id over the stream
// STREAMID that the connection holds open for read: with KEY, the history of
// that key of the stream's sparse index; with INDEX, id ID of that dense index;
// with neither, every key's tail in stream order.  The window is positional or
// by time.  By position (UGQueryIndexRecMsg) it is the LASTN newest, or the
// whole history when LASTN is 0, from START on and before END, or to the end
// when END is 0.  By time (UGQueryIndexTimeMsg), TBEG and TEND in ns bound a
// key's history or a resolution, 0 for open, and LASTN, START and END are 0;
// the gateway refuses a time window with any of them.  An x2.Indexrec header
// opens the answer, each record arrives inside an x2.GUQueryRecMsg, and a
// GUEndRequestMsg ends it; all three name REQUESTID.
export function WsSendQueryIndexRec(
  sock: X2SendSink,
  requestId: x2.RequestId,
  streamId: x2.StreamId,
  index: string,
  id: bigint,
  lastn: bigint,
  start: bigint,
  end: bigint,
  key: string,
  tbeg = 0n,
  tend = 0n,
) {
  const view = new DataView(ws_sendbuf.buffer);
  const length = tbeg !== 0n || tend !== 0n
    ? x2.UGQueryIndexTimeMsg_Encode(
      view,
      0,
      new x2.UGQueryIndexTimeMsg(requestId, streamId, index, id, lastn, start, false, end, new algo.UnTime(tbeg), new algo.UnTime(tend), key),
    )
    : x2.UGQueryIndexRecMsg_Encode(
      view,
      0,
      new x2.UGQueryIndexRecMsg(requestId, streamId, index, id, lastn, start, false, end, key),
    );
  sock.send(ws_sendbuf.subarray(0, length));
}

// Follow the keys of STREAMID's keyed index INDEX, or of the stream's keyed index
// when INDEX is empty (UGFollowKeyMsg): every key that starts with KEY when
// PREFIX is set, and KEY alone when it is clear.  The stream is one the
// connection holds open for read.  Each key's newest record arrives inside an
// x2.GUQueryRecMsg, then each newer record as it lands, a delete as the key's
// tombstone; all name REQUESTID.  With ONCE the gateway ends the request with a
// GUEndRequestMsg after the keys as they stand.  A follow otherwise runs until
// WsSendEndRequest names it, the way x2read 's[k%]@..' reads.
export function WsSendFollowKey(
  sock: X2SendSink,
  requestId: x2.RequestId,
  streamId: x2.StreamId,
  index: string,
  prefix: boolean,
  once: boolean,
  key: string,
) {
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.UGFollowKeyMsg_Encode(
    view,
    0,
    new x2.UGFollowKeyMsg(requestId, streamId, index, prefix, once, key),
  );
  sock.send(ws_sendbuf.subarray(0, length));
}

// Ask the monitor of node X2NODE to publish the one-second bars no block of
// /sys/metric carries yet, for the node's metrics whose names REGX matches
// (UGFlushMetricMsg): a metric flush.  The gateway ends REQUESTID once the bars
// are sequenced, and a key history read sent afterwards on the same connection
// answers them.
export function WsSendFlushMetric(sock: X2SendSink, requestId: x2.RequestId, x2node: string, regx: string) {
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.UGFlushMetricMsg_Encode(view, 0, new x2.UGFlushMetricMsg(requestId, x2node, regx));
  sock.send(ws_sendbuf.subarray(0, length));
}

// Send a key range read (UGQueryRangeMsg): the records of up to MAX_KEY keys of
// the index INDEX over STREAM_ID, its keyed index when INDEX is empty, from key
// BEG up to key END, walking back from END when REV.  An empty bound is open.
// The answer is one record per key stamped with REQUEST_ID, an x2.Key naming
// where the next page resumes when the page filled, and an end of request.
export function WsSendQueryRange(
  sock: X2SendSink,
  requestId: x2.RequestId,
  streamId: x2.StreamId,
  index: string,
  maxKey: number,
  rev: boolean,
  beg: string,
  end: string,
) {
  const keybuf = new Uint8Array(16 + 3 * (beg.length + end.length));
  const keyview = new DataView(keybuf.buffer);
  let nbound = x2.Key_Encode(keyview, 0, new x2.Key(beg));
  nbound += x2.Key_Encode(keyview, nbound, new x2.Key(end));
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.UGQueryRangeMsg_Encode(
    view,
    0,
    new x2.UGQueryRangeMsg(requestId, streamId, index, maxKey, rev, keybuf.subarray(0, nbound)),
  );
  sock.send(ws_sendbuf.subarray(0, length));
}

// Send an x2 admin command (UGCmdMsg). Mirrors x2cli's command send
// (cpp/x2cli/x2cli.cpp): the gateway's
// UserIn_UGCmdMsg routes the payload string into Cmdreq_Create, and the
// reply arrives as top-level GUCmdOutputMsg/GUEndRequestMsg frames echoing
// `requestId`. `target` defaults to the empty ProcId (gateway picks the
// serving proc), matching x2cli's `ams::ProcId()`.
export function WsSendCmd(
  sock: X2SendSink,
  requestId: x2.RequestId,
  payload: string,
  target: ams.ProcId = new ams.ProcId(),
) {
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.UGCmdMsg_Encode(
    view,
    0,
    new x2.UGCmdMsg(requestId, target, payload),
  );
  sock.send(ws_sendbuf.subarray(0, length));
}

// Open a stream for read or append. The default request id is minted, so the
// open's response and its refusal answer to a key no other message holds —
// x2ui records the path under it while the open is in flight.
export function WsSendOpenStream(
  sock: X2SendSink,
  stream: string,
  requestId: x2.RequestId = nextRequestId(),
  mode: x2.Openmode = new x2.Openmode(x2.OpenmodeEnum.read),
  replica: string = "A",
) {
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.UGOpenStreamMsg_Encode(
    view,
    0,
    new x2.UGOpenStreamMsg(requestId, mode, replica, stream),
  );
  sock.send(ws_sendbuf.subarray(0, length));
}

// Protocol hello (UGConnectMsg). heartbeat:1 asks the gateway to negotiate
// heartbeats: it answers with GUConnectMsg, then sends HbMsg about once a
// second and drops the conn after hbtimeout seconds of inbound silence (x2gw
// cd_conn_hb_Step) — so a negotiating client must also send (WsSendHb) while
// idle. hbtimeout is the deadline to ask for, in seconds; 0 takes whatever the
// gateway's default is, and the GUConnectMsg answer names the value granted.
// The connect carries this build's protocol version.  Signature and fsid are
// left at their zero values, which is a client claiming neither: the gateway
// skips the signature check for a null signature and LockFsid takes a null
// fsid as naming no cluster.
export function WsSendConnect(
  sock: X2SendSink,
  heartbeat: number = 1,
  hbtimeout: number = 0,
) {
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.UGConnectMsg_Encode(
    view,
    0,
    new x2.UGConnectMsg(
      heartbeat,
      hbtimeout,
      new algo.Signature(),
      new x2.Protover(x2.Nsversion_major, x2.Nsversion_minor),
    ),
  );
  sock.send(ws_sendbuf.subarray(0, length));
}

// Heartbeat. The gateway's UserIn_HbMsg is a no-op, but the read itself
// advances the conn's last_input, keeping the negotiated 10s idle-drop away.
export function WsSendHb(sock: X2SendSink) {
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.HbMsg_Encode(view, 0, new x2.HbMsg());
  sock.send(ws_sendbuf.subarray(0, length));
}

// Subscribe to the metrics matching METRIC at MAX_RATE updates a second.
//
// Subscribe the session to the metrics matching METRIC, served by this
// gateway from its node's monitor: the answers come back on this connection as
// GUDefMetricMsg, once per metric, then GUUpdateMetricMsg batches folded to the
// session's watch rate (WsSendSetWatchRate), and REQUEST_ID names the
// subscription in each of them and in the UGEndRequestMsg that ends it. With
// CATALOG the pattern delivers definitions alone, and updates flow only for the
// ids named later with WsSendSubscribeMetricId. ADD joins METRIC to the
// patterns the session already holds instead of replacing them, so a client
// turning to new metrics restates nothing; an empty METRIC without ADD ends the
// subscription.
export function WsSendSubscribeMetricRegx(
  sock: X2SendSink,
  request_id: x2.RequestId = nextRequestId(),
  metric: string = "%",
  add: boolean = false,
  catalog: boolean = false,
) {
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.UGSubscribeMetricRegxMsg_Encode(
    view,
    0,
    new x2.UGSubscribeMetricRegxMsg(request_id, add, catalog, metric),
  );
  sock.send(ws_sendbuf.subarray(0, length));
}

/** The most metric ids one WsSendSubscribeMetricId names; the gateway refuses more. */
export const SUBSCRIBE_METRIC_ID_MAX = 100;

// Stream the metrics IDS name on the session's subscription REQUEST_ID, or
// stop them when ADD is false. The ids are the ones the definitions carried,
// at most SUBSCRIBE_METRIC_ID_MAX of them.
export function WsSendSubscribeMetricId(
  sock: X2SendSink,
  request_id: x2.RequestId,
  add: boolean,
  ids: x2.MetricId[],
) {
  const bytes = new Uint8Array(ids.length * x2.MetricId.size());
  const idview = new DataView(bytes.buffer);
  ids.forEach((id, i) =>
    x2.MetricId_Encode(idview, i * x2.MetricId.size(), id),
  );
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.UGSubscribeMetricIdMsg_Encode(
    view,
    0,
    new x2.UGSubscribeMetricIdMsg(request_id, add, bytes),
  );
  sock.send(ws_sendbuf.subarray(0, length));
}

/** The most metric ids one WsSendBoostMetric names; the gateway refuses more. */
export const BOOST_METRIC_ID_MAX = 100;

// Ask that the metrics IDS name be sampled MULT times faster at their
// producer, on the session's subscription REQUEST_ID. The gateway's own hold
// on this ask lapses a few seconds after the last request naming an id, so a
// standing boost is a request repeated on a short interval, not a one-shot;
// MULT of 0 or 1 ends it. At most BOOST_METRIC_ID_MAX ids per call.
export function WsSendBoostMetric(
  sock: X2SendSink,
  request_id: x2.RequestId,
  mult: number,
  ids: x2.MetricId[],
) {
  const bytes = new Uint8Array(ids.length * x2.MetricId.size());
  const idview = new DataView(bytes.buffer);
  ids.forEach((id, i) =>
    x2.MetricId_Encode(idview, i * x2.MetricId.size(), id),
  );
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.UGBoostMetricMsg_Encode(
    view,
    0,
    new x2.UGBoostMetricMsg(request_id, mult, bytes),
  );
  sock.send(ws_sendbuf.subarray(0, length));
}

// Publish an already-encoded ams frame as the record of a UGPubMsg.
// A record that cannot fit the shared encode buffer alongside the header
// fails in the encoder with a RangeError naming the message and field.
export function WsSendPub(
  sock: X2SendSink,
  requestId: x2.RequestId,
  stream_id: x2.StreamId,
  record: Uint8Array,
) {
  const timestamp = new algo.UnTime(BigInt(Date.now()) * BigInt(1000000));
  const pub = new x2.UGPubMsg(
    proc_self,
    requestId,
    stream_id,
    timestamp,
    record,
  );
  const view = new DataView(ws_sendbuf.buffer);
  const total_length = x2.UGPubMsg_Encode(view, 0, pub);
  sock.send(ws_sendbuf.subarray(0, total_length));
}

// Raw fetch encoder. Callers compute beg/end (cmdline math in x2cli, chunk
// bookkeeping in x2ui) and pass them in. The default request id is minted:
// a refused fetch comes back as a GUErrorMsg carrying this id, and x2ui reads
// that id against the opens it has in flight.
// `flags` carries the fetch options to rxn where the records are served:
// acklevel decides which records the fetch may deliver, hdronly how much of
// each one it carries. The default word is zero — whole records at the live
// edge, which is what every fetch was before the word existed.
export function WsSendFetch(
  sock: X2SendSink,
  stream_id: x2.StreamId,
  beg: bigint,
  end: bigint,
  requestId: x2.RequestId = nextRequestId(),
  flags: x2.FetchFlags = new x2.FetchFlags(),
) {
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.UGFetchMsg_Encode(
    view,
    0,
    new x2.UGFetchMsg(requestId, stream_id, beg, end, new ams.ProcId(), flags),
  );
  sock.send(ws_sendbuf.subarray(0, length));
}

// The hdronly fetch option as a FetchFlags word: each record arrives as its
// Txnmsg coordinates plus the payload's own 8-byte header, never the body, so
// the reader's byte credit is spent on coordinates. A fresh word per call —
// the flags object travels into the encoder and a caller may still set
// acklevel on it.
export function FetchHdronly(): x2.FetchFlags {
  const ret = new x2.FetchFlags();
  ret.hdronly = 1;
  return ret;
}

// Add PATH to the session's watch of kind WATCHTYPE, delete it from the
// watch, or clear the watch, as VERB says. Sends one UGWatchMsg and returns
// immediately, with nothing resolved yet. A session holds one watch per kind,
// and one per ACKLEVEL for eof; the first add makes it, and every report it
// sends carries the `requestId` of the last add, so a caller keeps one id per
// kind. An eof watch answers with GUEofMsg for every stream at or under each
// path -- the stream's eof at the live edge and held on ACKLEVEL distinct
// nodes, and its partition's -- once on the add and then when the level moves.
// A member watch answers with GUMemberMsg for every member of every stream at
// or under each path: the table on the add, then each member's heartbeat as
// it lands and, with `gone` set, its row's deletion. An ssim watch takes a
// prefix over the key `<ssimfile>:<pkey>` -- every row of every watchable
// table for an empty prefix, `x2db.x2node:` for the nodes, `x2db.path:/public/`
// for a directory's paths -- and answers with GUSsimMsg: the rows under the
// prefix as they stand, then one per change /sys/cmd carries, `gone` marking
// a deleted row. Changes after the snapshot are paced at the session's watch
// rate (WsSendSetWatchRate), each subject's latest state held until the
// connection takes it, so nothing is lost. The watch ends on a clear, on
// UGEndRequestMsg naming its id (WsSendEndRequest), or with the connection.
// An add needs read on the path, or r on /sys/cap/member (eof, member) or
// r at the key address (ssim); a del or a clear needs nothing.
export function WsSendWatch(
  sock: X2SendSink,
  verb: x2.WatchverbEnum,
  watchtype: x2.WatchtypeEnum,
  path: string,
  requestId: x2.RequestId = nextRequestId(),
  acklevel: number = 0,
) {
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.UGWatchMsg_Encode(
    view,
    0,
    new x2.UGWatchMsg(
      requestId,
      new x2.Watchverb(verb),
      new x2.Watchtype(watchtype),
      acklevel,
      path,
    ),
  );
  sock.send(ws_sendbuf.subarray(0, length));
}

// Set the session's watch rate: the most reports a second the gateway sends
// on each of the session's watches after its snapshot, and the rate its metric
// feed is folded to. One UGSetWatchRateMsg goes out and nothing comes back; a
// rate of zero keeps the rate. Send it once per connection, before the first
// watch or metric subscribe, so the first paced report already honors it.
export function WsSendSetWatchRate(sock: X2SendSink, max_rate: number) {
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.UGSetWatchRateMsg_Encode(
    view,
    0,
    new x2.UGSetWatchRateMsg(max_rate),
  );
  sock.send(ws_sendbuf.subarray(0, length));
}

// End the standing request `requestId` names — a watch, a metric
// subscription, or a fetch — on the gateway. One UGEndRequestMsg goes out and nothing comes
// back for it: the request's rows die server-side and its reports simply
// stop, so a caller tears down its own bookkeeping rather than awaiting an
// answer. `text` is an optional abort reason the gateway may log.
export function WsSendEndRequest(
  sock: X2SendSink,
  requestId: x2.RequestId,
  text: string = "",
) {
  const view = new DataView(ws_sendbuf.buffer);
  const length = x2.UGEndRequestMsg_Encode(
    view,
    0,
    new x2.UGEndRequestMsg(requestId, text),
  );
  sock.send(ws_sendbuf.subarray(0, length));
}

// VAL as an ssim value, printed as algo::strptr_PrintSsim prints its UTF-8
// bytes, so every client sends the C++ tools' text for the same value.
export function SsimVal(val: string): string {
  let ret = val;
  if (!/^[a-zA-Z0-9_;&*^%$@.!:,+/-]+$/.test(val)) {
    let count = 0;
    for (const c of val) {
      count += c === "'" ? 1 : c === '"' ? -1 : 0;
    }
    const quote = count >= 0 ? '"' : "'";
    ret = quote;
    for (const c of val) {
      const cp = c.codePointAt(0)!;
      if (c === quote || c === "\\") {
        ret += "\\" + c;
      } else if (c === "\n" || c === "\t" || c === "\r") {
        ret += c === "\n" ? "\\n" : c === "\t" ? "\\t" : "\\r";
      } else if (cp >= 0xd800 && cp <= 0xdfff) {
        // a lone surrogate is invalid UTF-8, so C++ prints each byte of its
        // three-byte form in octal
        const bytes = [0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)];
        ret += bytes.map((b) => "\\" + b.toString(8).padStart(3, "0")).join("");
      } else if (cp < 32 || cp === 127) {
        ret += "\\" + cp.toString(8).padStart(3, "0");
      } else {
        ret += c;
      }
    }
    ret += quote;
  }
  return ret;
}

// The name of process P as the cluster prints it: `<proctype>-<node>-<idx>`,
// `x2gw-0-0` or `ext-0-2`, which is the form the conn and proc tables carry
// and the form a member row is correlated with them by.
export function ProcId_Name(p: ams.ProcId): string {
  const ptype = ams.ProctypeEnum[p.proctype.value] || `pt${p.proctype.value}`;
  return `${ptype}-${p.nodeidx}-${p.procidx}`;
}

// Per-axis absent value, read off the generated null id (every axis absent)
// so the bit layout lives only in the generated class.
const ID_NONE = new x2.StreamId();
const PART_NONE = ID_NONE.part;
const STREAM_NONE = ID_NONE.stream;
export const LANE_NONE = ID_NONE.lane;

// Print ID in Dewey form part[.stream[.lane]], mirroring x2::StreamId_Print
// (cpp/lib_prot): an absent axis prints as "x", absent trailing axes are
// omitted, the null id prints as "x". This is the cfmt x2.StreamId.String
// printer; the like-named generated function prints the raw 64-bit value
// because amc's TS backend has no Extern cfmt hook.
export function StreamId_Print(id: x2.StreamId): string {
  let out = id.part === PART_NONE ? "x" : id.part.toString();
  if (id.stream !== STREAM_NONE || id.lane !== LANE_NONE) {
    out += id.stream === STREAM_NONE ? ".x" : "." + id.stream.toString();
  }
  if (id.lane !== LANE_NONE) {
    out += "." + id.lane.toString();
  }
  return out;
}

// Stream container of ID (lane axis stripped), mirroring x2::StreamOf
export function StreamOf(id: x2.StreamId): x2.StreamId {
  const ret = new x2.StreamId(id.value);
  ret.lane = LANE_NONE;
  return ret;
}

// Numeric value of one axis token, mirroring the reader the C++ parser
// applies per axis (algo's u64_ReadStrptrMaybe): leading whitespace is
// skipped; an empty token reads as 0, a whitespace-only one fails; a '+' or
// '-' sign is accepted, a negative value reading as 0; "0x"/"0X" switches to
// hex, whose digits wrap modulo 2^64; parsing stops at the first non-digit
// and silently ignores the rest. Returns null when the token is not a
// number. (The C++ reader clips a decimal overflow to 2^64-1; this one keeps
// the exact value — both fail every axis bound identically.)
function AxisValue_Read(tok: string): bigint | null {
  let i = 0;
  while (i < tok.length && " \t\n\r".includes(tok[i])) {
    i++;
  }
  if (i === tok.length) {
    return i === 0 ? 0n : null;
  }
  let neg = false;
  let hex = false;
  let num = 0n;
  const c = tok[i];
  i++;
  if (c === "+") {
    // sign only; magnitude follows
  } else if (c === "-") {
    neg = true;
  } else if (c >= "0" && c <= "9") {
    num = BigInt(c);
    if (num === 0n && i < tok.length && (tok[i] === "x" || tok[i] === "X")) {
      hex = true;
      i++;
    }
  } else {
    return null;
  }
  if (hex) {
    if (i === tok.length) {
      return null; // "0x" with no digits
    }
    for (; i < tok.length; i++) {
      const d = parseInt(tok[i], 16);
      if (Number.isNaN(d)) {
        break;
      }
      num = ((num << 4n) | BigInt(d)) & 0xffffffffffffffffn;
    }
  } else {
    for (; i < tok.length; i++) {
      if (tok[i] < "0" || tok[i] > "9") {
        break;
      }
      num = num * 10n + BigInt(tok.charCodeAt(i) - 48);
    }
  }
  return neg ? 0n : num;
}

// Read a StreamId from Dewey form part[.stream[.lane]], mirroring
// x2::StreamId_ReadStrptrMaybe (cpp/lib_prot): "x" reads as an absent axis,
// and so do missing trailing axes; a present axis must fit strictly under its
// all-ones absent value; at most three axes; empty input rejected. Null on
// invalid input.
export function StreamId_Read(s: string): x2.StreamId | null {
  if (s.length === 0) {
    return null;
  }
  const toks = s.split(".");
  if (toks.length > 1 && toks[toks.length - 1] === "") {
    toks.pop(); // a trailing separator ends the axis list; it opens no empty fourth axis
  }
  if (toks.length > 3) {
    return null;
  }
  const axis_none = [BigInt(PART_NONE), STREAM_NONE, BigInt(LANE_NONE)];
  const id = new x2.StreamId(); // the null id: every axis starts absent
  for (let i = 0; i < toks.length; i++) {
    if (toks[i] === "x") {
      continue;
    }
    const v = AxisValue_Read(toks[i]);
    if (v === null || v >= axis_none[i]) {
      return null;
    }
    if (i === 0) {
      id.part = Number(v);
    } else if (i === 1) {
      id.stream = Number(v);
    } else {
      id.lane = Number(v);
    }
  }
  return id;
}

// A record delivered on an open stream, normalized from its wire carrier.
//
// A record sits at once in a partition, in a user stream, and in the lane
// that admitted it, and it carries its position in each: part_seq,
// stream_seq, lane_seq. The three are independent numbers for the same
// record, and an axis the record does not sit on holds the absent position
// (SeqNone, all-ones). A consumer that ranges over records — a fetch names
// [beg,end) in the coordinate of the stream it addresses — has to read the
// position on the axis it opened, which is what RecordSeq answers; the
// record itself names no preferred one.
export interface StreamRecord {
  // The user stream the record lies on, its lane left absent: the id a tap or
  // a feed of the stream knows it by.
  stream: bigint;
  // The lane that admitted the record, which a reader of that lane knows it
  // by; LANE_NONE when the carrier names none.
  lane: number;
  part_seq: bigint;
  stream_seq: bigint;
  lane_seq: bigint;
  timestamp_ns: bigint;
  payload_start: number;
  // Messages the record carries, back to back from payload_start, one or
  // more, and the positions it covers on each axis from the ones above
  // (RecordMessages picks each out).
  nmsg: number;
  // The rest of what the carrier says about this record, for a reader looking at
  // one message: which txn emitted it, which sequencing epoch it belongs to, and
  // when the sequencer stamped it as against when the producer did. A Seqmsg
  // names none of the three and leaves them zero, which is the one carrier
  // difference a reader can see.
  src: number;
  epoch: number;
  seq_time_ns: bigint;
}

// The axis a stream id addresses: the axis whose position a fetch on that id
// names, and so the coordinate its delivered records are ranged by.
export type StreamAxis = "part" | "stream" | "lane";

// Which axis ID addresses, read off the axes it leaves absent. An id that
// names a lane addresses that lane; one that names a partition and no stream
// within it addresses the partition itself; anything else — a stream inside a
// partition, or a stream on no partition — addresses the stream. Mirrors the
// Dewey reading of part[.stream[.lane]] that StreamId_Print emits.
export function StreamAxisOf(id: x2.StreamId): StreamAxis {
  let ret: StreamAxis;
  if (id.lane !== LANE_NONE) {
    ret = "lane";
  } else if (id.stream === STREAM_NONE && id.part !== PART_NONE) {
    ret = "part";
  } else {
    ret = "stream";
  }
  return ret;
}

// The position REC holds on the axis ID addresses -- the number a fetch of ID
// ranged over, and so the one a reader of ID files REC by. Pass the id the
// reader opened, not the id the record carries: a record delivered on a lane
// carries the lane in its own id, and its stream_seq is absent, so reading
// stream_seq there yields SeqNone and places the record nowhere.
export function RecordSeq(rec: StreamRecord, id: x2.StreamId): bigint {
  const axis = StreamAxisOf(id);
  return axis === "lane"
    ? rec.lane_seq
    : axis === "part"
      ? rec.part_seq
      : rec.stream_seq;
}

// Decode a delivered record from its wire carrier (Txnmsg, or legacy Seqmsg); null if TYPE
// is not a carrier. The one place the carrier set is known — dispatch on the result, not the type.
export function ReadStreamRecord(
  view: DataView,
  start: number,
  type: number,
): StreamRecord | null {
  let rec: StreamRecord | null = null;
  if (type === x2.x2_Msgtype.Txnmsg) {
    const msg = x2.Txnmsg_Decode(view, start);
    const lane = msg.stream_id.lane;
    msg.stream_id.lane = LANE_NONE; // StreamOf, applied in place on the decoded temp
    rec = {
      stream: msg.stream_id.value,
      lane,
      part_seq: msg.part_seq,
      stream_seq: msg.stream_seq,
      lane_seq: msg.lane_seq,
      timestamp_ns: msg.event_time.value,
      payload_start: start + x2.Txnmsg.size(),
      nmsg: Math.max(1, msg.nmsg),
      src: msg.src,
      epoch: msg.epoch,
      seq_time_ns: msg.seq_time.value,
    };
  } else if (type === x2.x2_Msgtype.Seqmsg) {
    const msg = x2.Seqmsg_Decode(view, start);
    // The legacy carrier declares one position and names no axis for it: it
    // predates the per-axis positions, and the streams it serves are read on
    // whichever axis the reader opened. Reporting that one position on every
    // axis is what makes RecordSeq total over it -- the alternative, leaving
    // two axes absent, would place a Seqmsg nowhere for any reader that did
    // not happen to open the stream axis.
    rec = {
      stream: msg.stream_id.value,
      lane: LANE_NONE,
      part_seq: msg.seq,
      stream_seq: msg.seq,
      lane_seq: msg.seq,
      timestamp_ns: msg.timestamp.value,
      payload_start: start + x2.Seqmsg.size(),
      nmsg: 1,
      src: 0,
      epoch: 0,
      seq_time_ns: BigInt(0),
    };
  }
  return rec;
}

// An absent position: all-ones, the encoding the axes use as well.
const SEQ_NONE = 0xffffffffffffffffn;

// Advance SEQ by N, leaving an absent position (SEQ_NONE) absent.  The
// generated decoder reads a position as a signed 64-bit field, so an absent one
// arrives as -1n; comparing as unsigned catches it either way.
function SeqAdd(seq: bigint, n: number): bigint {
  return BigInt.asUintN(64, seq) === SEQ_NONE ? seq : seq + BigInt(n);
}

// The messages of REC, whose bytes end at END in VIEW, one StreamRecord each:
// message i starts where message i-1 ended and covers the positions REC's plus
// i, so a reader of a record of several messages files each one at its own
// position.  A record of one message is itself, unchanged.  The walk stops at
// a message whose length word runs past END, since that word is publisher data.
export function RecordMessages(view: DataView, rec: StreamRecord, end: number): Array<{ rec: StreamRecord; end: number }> {
  const ret: Array<{ rec: StreamRecord; end: number }> = [];
  if (rec.nmsg <= 1) {
    ret.push({ rec, end });
  } else {
    let start = rec.payload_start;
    let valid = true;
    for (let i = 0; valid && i < rec.nmsg && start + 8 <= end; i++) {
      const len = view.getUint32(start + 4, true);
      const mend = start + len;
      valid = len >= 8 && mend <= end;
      if (valid) {
        ret.push({
          rec: {
            ...rec,
            part_seq: SeqAdd(rec.part_seq, i),
            stream_seq: SeqAdd(rec.stream_seq, i),
            lane_seq: SeqAdd(rec.lane_seq, i),
            payload_start: start,
            nmsg: 1,
          },
          end: mend,
        });
        start = mend;
      }
    }
  }
  return ret;
}

// ============================================================================
// Identifier printers
// ============================================================================

// Hex text of BYTES: two lowercase digits per byte, nothing in between, which
// is how algo writes a byte string out.
function HexStr(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

// Print UUID in the canonical 8-4-4-4-12 form, mirroring algo::Uuid_Print
// (cpp/lib/algo/fmt.cpp). That is the text every C++ printer of an fsid emits,
// the x2rest cluster row's `cluster` field among them, so a value printed here
// compares against one that arrived over REST. This is the cfmt
// algo.Uuid.String printer; the like-named generated function prints the byte
// count because amc's TS backend has no Extern cfmt hook.
export function Uuid_Print(uuid: algo.Uuid): string {
  const hex = HexStr(uuid.value).padEnd(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// TRUE when UUID is all zeroes, which is what an absent uuid reads as -- a
// sender that filled none in. A party that names no fsid makes no claim, so
// absence and disagreement stay different answers (algo::NullUuidQ).
export function NullUuidQ(uuid: algo.Uuid): boolean {
  return uuid.value.every((b) => b === 0);
}

// Print SIGNATURE as the 40 hex digits algo::Signature_Print emits, the same
// form the x2rest cluster row carries in client_sig.
export function Signature_Print(signature: algo.Signature): string {
  return HexStr(signature.signature);
}

// TRUE when SIGNATURE is the zero digest, which is what an absent signature
// reads as (algo::NullSignatureQ).
export function NullSignatureQ(signature: algo.Signature): boolean {
  return signature.signature.every((b) => b === 0);
}

// ============================================================================
// Frame de-chunker
// ============================================================================

// The (type,length) framing loop plus the 50%-watermark buffer compaction,
// driven by every inbound path. Field names match x2ui's GwConn and the
// x2cli connection adapters, so processFrames mutates them in place.
export interface FrameState {
  in_buf: Uint8Array;
  in_max: number;
  in_start: number;
  in_end: number;
}

// The least wire length a frame of each known type may declare: the fixed
// portion of the message the type tag names, header included, read off the
// generated class's size(). Built from ams.MsgHeader_type_Enum, whose names
// are `<ns>_<Class>` over the namespaces the bundle is generated with; a type
// the bundle has no class for takes the 8-byte header minimum.
const frame_min_length: Map<number, number> = (() => {
  const ns: Record<string, unknown> = { x2, ams, algo, fm };
  const ret = new Map<number, number>();
  for (const [name, type] of Object.entries(ams.MsgHeader_type_Enum)) {
    if (typeof type !== "number") {
      continue; // enum reverse mapping
    }
    const sep = name.indexOf("_");
    const cls = (
      ns[name.slice(0, sep)] as
        | Record<string, { size?: () => number }>
        | undefined
    )?.[name.slice(sep + 1)];
    if (cls && typeof cls.size === "function") {
      ret.set(type, cls.size());
    }
  }
  return ret;
})();

// The message types this bundle and the peer spell at different lengths, given
// the peer's own declared sizes (its /api/v1/msgschema, keyed by message type).
//
// A message that gains a field is longer in every build after it, so two ends of
// different vintages disagree about where its fields sit. The frame check then
// refuses the shorter frame as desync, which reads as a corrupt stream when it is
// really a version difference -- and passing the frame instead is worse, since
// the decode is this bundle's generated class and would read past the frame's
// end. Naming the disagreement lets a caller say which it is.
//
// Only the types both ends name are compared; one the peer does not declare is
// a message this connection will not carry.
export function MsgtypeMismatch(peer: Map<number, number>): { type: number; mine: number; theirs: number }[] {
  const ret: { type: number; mine: number; theirs: number }[] = [];
  for (const [type, mine] of frame_min_length) {
    const theirs = peer.get(type);
    if (theirs !== undefined && theirs !== mine) {
      ret.push({ type, mine, theirs });
    }
  }
  return ret;
}

// Drains all complete frames from `state`, invoking `handler` per frame, then
// compacts the buffer. Returns the number of frames processed so callers can
// add it to whatever counter they track (n_msgs / n_msgs_in).
// A wire length below the 8-byte frame header or beyond the receive buffer is
// unrecoverable desync (the stream can never re-align), so it throws; both
// consumers treat that as connection-fatal.
export function processFrames(
  state: FrameState,
  handler: (
    view: DataView,
    start: number,
    type: number,
    length: number,
  ) => void,
): number {
  // The view starts where in_buf starts: in_buf may itself be a view at a
  // nonzero byteOffset, and frame offsets are relative to it, not its buffer.
  const view = new DataView(
    state.in_buf.buffer,
    state.in_buf.byteOffset,
    state.in_end,
  );
  let n = 0;
  while (state.in_start + 8 <= state.in_end) {
    const type = view.getUint32(state.in_start, true);
    const length = view.getUint32(state.in_start + 4, true);
    if (length < (frame_min_length.get(type) ?? 8) || length > state.in_max) {
      throw new Error(
        `bad frame length ${length} (type ${type}): framing desync`,
      );
    }
    if (state.in_start + length <= state.in_end) {
      // The handler's view ends at the frame's end, so no decode can read the
      // frames queued behind it or stale bytes past them.
      handler(
        new DataView(
          state.in_buf.buffer,
          state.in_buf.byteOffset,
          state.in_start + length,
        ),
        state.in_start,
        type,
        length,
      );
      state.in_start += length;
      n++;
    } else {
      break;
    }
  }
  if (state.in_start >= state.in_max / 2) {
    state.in_buf.set(state.in_buf.subarray(state.in_start), 0);
    state.in_end -= state.in_start;
    state.in_start = 0;
  }
  return n;
}
