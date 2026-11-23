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
// Source: ts/lib_x2cli/writer.ts
//

// The Writer, a helper over the Client (client.ts) that keeps a producer's
// state for the app, which txt/rule/sdk.md keeps out of the Client.  It runs
// inside the event loop as the app's listeners do: it keeps its state in
// fields that only its listeners and its calls change, and hears each event
// before the app's listeners (Client.on), so its state is current when the app
// calls it from a listener of its own.  It uses the Client's public API alone,
// as an app's own helper would, and it is unstable for now.
//
//   openWriter      opens a stream for writing and settles with its Writer
//   Writer          writes one stream from the seqno it keeps: publish() waits
//                   out pubcredit and sends again from the first record the
//                   x2cli library refused for room, sync() settles with the
//                   stream's eof, and after a reopen the next of them rejects
//                   with ReopenedError
//   RefusedError    the x2cli library refused a request, which the Reader
//                   (reader.ts) throws too
//   ClosedError     the stream closed while a publish waited
//   ReopenedError   the stream opened again after a lost connection
//   SyncEndError    a sync ended unanswered
import * as x2 from "../gen/x2_gen";
import { type Client, type ClientEvent } from "./client";

// A request the x2cli library refused, as openWriter() and a Writer's
// publish() and sync() reject with it, and a Reader's next() throws it.
export class RefusedError extends Error {
  why: number;
  seq: bigint;
  constructor(why: number, seq: bigint) {
    super("x2 client: request refused, why " + (x2.Refusal_why_Enum[why] ?? why));
    this.why = why;
    this.seq = seq;
  }
}

// The writer closed while a Writer's publish() waited, as it rejects with it.
// REASON is the close's x2 Closereason.
export class ClosedError extends Error {
  reason: number;
  constructor(reason: number) {
    super("x2 client: the stream closed before the publish went out, reason " + reason);
    this.reason = reason;
  }
}

// The writer's stream opened again at EOF after a lost connection, as the
// Writer's next publish() or sync() rejects with it, whether or not EOF moved.
// The calls after that one go on.  Several reopens before that call make one
// report, at the eof of the last.  The Writer's next seqno is EOF from the
// reopen on.  An append writer's eof is its own, so its producer publishes
// again what it holds past EOF.  A lane eof counts every writer of the stream,
// so a lane producer publishes on from EOF, and it has no way to confirm that
// the stream holds every record it sent.
export class ReopenedError extends Error {
  eof: bigint;
  constructor(eof: bigint) {
    super("x2 client: the stream reopened at eof " + eof);
    this.eof = eof;
  }
}

// A sync that ended unanswered, as a Writer's sync() rejects with it.  It is a
// RefusedError, so an app that catches RefusedError catches it too.  WHY is
// the "syncend" event's, an x2.UASyncEndMsg_why_Enum value (refused,
// role_ended or x2cli_ended), not a Refusal's, and REASON and the message
// carry the gateway's reason and text.  The message of a sync the gateway
// refused says "refused the sync".
export class SyncEndError extends RefusedError {
  reason: number;
  constructor(why: number, reason: number, text: string) {
    super(why, 0n);
    this.reason = reason;
    const Why = x2.UASyncEndMsg_why_Enum;
    const what = why === Why.refused ? "the gateway refused the sync" : why === Why.role_ended ? "the write role ended, which ends the sync" : "the client ended before the sync was answered";
    this.message = `x2 client: ${what}, reason ${reason}: ${text}`;
  }
}

// The waits that openWriter() or a call of a Writer begins on CLIENT
// (Client.beginWait), and their end: wait() begins one, and finish() ends
// every one begun, and each one begun after it at once.  Beginning a wait
// steps the frames a full read held, so the call may settle inside wait(),
// before wait() returns.
export function Waits(client: Client): { wait: () => void; finish: () => void } {
  const ends: Array<() => void> = [];
  let settled = false;
  const finish = () => {
    settled = true;
    for (const end of ends.splice(0)) {
      end();
    }
  };
  const wait = () => {
    ends.push(client.beginWait());
    if (settled) {
      finish();
    }
  };
  return { wait, finish };
}

// Open NAME for writing on CLIENT in MODE, lane or append, and settle with the
// Writer of the first stream the open selects, once the gateway answers.
// Rejects with RefusedError when the x2cli library refuses the open, and with
// an Error when the gateway refuses it, when no stream matches NAME, or when
// the client ends first.
export function openWriter(client: Client, name: string, mode: "lane" | "append" = "lane"): Promise<Writer> {
  return new Promise((done, fail) => {
    // while the open waits, a full Reader of the Client holds no input back
    // (Client.beginWait), since the answer may be behind its records
    const { wait, finish } = Waits(client);
    let open = -1n;
    const off = client.on((ev) => {
      if (ev.kind === "opened" && ev.rid === open) {
        // the Writer hears every event after this answer, each reopen among them
        off();
        finish();
        done(new Writer(client, ev));
      } else if (ev.kind === "gwerror" && ev.rid === open) {
        off();
        finish();
        fail(new Error(`x2 client: the gateway refused the open of ${name}: ${ev.text}`));
      } else if (ev.kind === "openend" && ev.rid === open) {
        off();
        finish();
        fail(new Error(`x2 client: no stream matches ${name}`));
      } else if (ev.kind === "ended") {
        off();
        finish();
        fail(new Error(`x2 client: the client ended before the open of ${name} was answered`));
      }
    }, true);
    const ret = client.open(name, { mode });
    if (typeof ret !== "bigint") {
      off();
      fail(new RefusedError(ret.why, ret.seq));
    } else {
      open = ret;
      wait();
    }
  });
}

// A writer of the first stream an open selects, which openWriter() makes from
// the open's first answer.  It keeps the seqno its next record goes at, which
// starts at the eof of that answer and moves past each record that publish()
// sends.  It hears every reopen of its stream's write role after a lost
// connection, under whichever open the x2cli library tells it: the stream's
// first write holder.  A reopen moves the next seqno to the eof that the
// reopen answered, and the next publish() or sync() rejects with
// ReopenedError.  It hears each event before the app's listeners, so a
// publish() that a listener of the app makes on a reopen goes at the reopen's
// eof.
export class Writer {
  readonly client: Client;
  readonly open: bigint; // the open's request id
  readonly sid: bigint; // the stream the open's first answer named
  readonly name: string; // the stream's name, as the gateway resolved it
  #next: bigint; // the seqno the next record goes at
  #reopen: bigint | null = null; // the eof of a reopen the producer has not heard of
  #off: () => void;

  // Make the writer of the stream that OPENED names, the first answer of an
  // open on CLIENT.  Make it inside the listener that hears OPENED, as
  // openWriter() does, so that it hears every reopen after.
  constructor(client: Client, opened: Extract<ClientEvent, { kind: "opened" }>) {
    this.client = client;
    this.open = opened.rid;
    this.sid = opened.sid;
    this.name = opened.name;
    this.#next = opened.eof;
    this.#off = client.on((ev) => {
      if (this.#reopenQ(ev)) {
        this.#next = ev.eof;
        this.#reopen = ev.eof;
      }
    }, true);
  }

  // Whether EV reopens this writer's stream in the write role.  The x2cli
  // library tells a write reopen under the stream's first write holder alone,
  // which may be another open, so a reopen of the write role counts under any
  // open.
  #reopenQ(ev: ClientEvent): ev is Extract<ClientEvent, { kind: "opened" }> {
    return ev.kind === "opened" && ev.reopen && ev.write && ev.sid === this.sid;
  }

  // The seqno the next record goes at.
  get next(): bigint {
    return this.#next;
  }

  // Take the report of a reopen the producer has not heard of, or null.
  #takeReopen(): ReopenedError | null {
    const eof = this.#reopen;
    this.#reopen = null;
    return eof === null ? null : new ReopenedError(eof);
  }

  // Publish RECORDS, each one whole frame, from the next seqno, and settle
  // once every record went to the transport.  The next seqno moves past each
  // record sent.  A publish that pubcredit stops part way waits for "pubroom"
  // and publishes again from the first record not sent.  A publish the x2cli
  // library refuses because the write role is not open, as after a lost
  // connection, waits for the stream's reopen.  After a reopen, one that came
  // before the call or while it waits, the call rejects with ReopenedError and
  // publishes no more of RECORDS: the producer goes on from the eof the error
  // carries.
  // Rejects with RefusedError on any other refusal, with ClosedError when the
  // stream closes or its write role ends while it waits, and with an Error
  // when the client ends while it waits.
  publish(records: Uint8Array[]): Promise<void> {
    return new Promise((done, fail) => {
      // while the publish waits, a full Reader of the Client holds no input
      // back (Client.beginWait), since the room or the reopen may be behind
      // its records
      const { wait, finish } = Waits(this.client);
      const resolve = () => {
        finish();
        done();
      };
      const reject = (err: Error) => {
        finish();
        fail(err);
      };
      const Why = x2.Refusal_why_Enum;
      // Publish RECORDS from index FROM on, at the next seqno.
      const attempt = (from: number) => {
        const reopen = this.#takeReopen();
        if (reopen) {
          reject(reopen);
        } else {
          const seq = this.#next;
          const ref = this.client.publish(this.sid, seq, records.slice(from));
          if (!ref) {
            this.#next = seq + BigInt(records.length - from);
            resolve();
          } else if (ref.why === Why.no_room || ref.why === Why.not_open || ref.why === Why.past_next) {
            // the records ahead of the one refused for room went out.  A
            // writer that is not open sends none, and neither does one whose
            // reopen at a lower eof the Writer has not heard yet
            const sent = ref.why === Why.no_room ? ref.seq - seq : 0n;
            this.#next = seq + sent;
            const off = this.client.on((ev) => {
              if ((ev.kind === "pubroom" && ev.sid === this.sid) || this.#reopenQ(ev)) {
                off();
                attempt(from + Number(sent));
              } else if (ev.kind === "closed" && ev.sid === this.sid) {
                off();
                reject(new ClosedError(ev.reason));
              } else if (ev.kind === "writeend" && ev.sid === this.sid) {
                off();
                reject(new ClosedError(ev.closereason));
              } else if (ev.kind === "ended") {
                off();
                reject(new Error("x2 client: the client ended before the publish went out"));
              }
            }, true);
            // the listener goes first: lifting a full read's hold steps the
            // frames that waited behind it, the answer among them
            wait();
          } else {
            reject(new RefusedError(ref.why, ref.seq));
          }
        }
      };
      attempt(0);
    });
  }

  // Ask where the stream ends once every record sent before is sequenced, and
  // settle with that eof.  The x2cli library carries the sync across a lost
  // connection, and ends every sync it accepts with one "syncend".  After a
  // reopen that came before the call, the call rejects with ReopenedError at
  // once.  A sync answered after a reopen that came while it was out speaks
  // only of the records that reached the gateway before the connection was
  // lost, so the call rejects with ReopenedError once the sync ends.  Rejects
  // with RefusedError when the x2cli library refuses the sync, and with
  // SyncEndError when the sync ends unanswered: the gateway refused it, the
  // write role ended, or the library ended.
  sync(): Promise<bigint> {
    return new Promise((done, fail) => {
      // while the sync waits, a full Reader of the Client holds no input back
      // (Client.beginWait), since the sync's answer may be behind its records;
      // the wait begins once the listener is on, so it hears every event the
      // lifted hold releases
      const { wait, finish } = Waits(this.client);
      const resolve = (eof: bigint) => {
        finish();
        done(eof);
      };
      const reject = (err: Error) => {
        finish();
        fail(err);
      };
      const reopen = this.#takeReopen();
      if (reopen) {
        reject(reopen);
      } else {
        const off = this.client.on((ev) => {
          if (ev.kind === "syncend" && ev.sid === this.sid) {
            off();
            if (ev.why !== x2.UASyncEndMsg_why_Enum.answered) {
              reject(new SyncEndError(ev.why, ev.reason, ev.text));
            } else {
              const after = this.#takeReopen();
              if (after) {
                reject(after);
              } else {
                resolve(ev.eof);
              }
            }
          }
        }, true);
        const ref = this.client.sync(this.sid);
        if (ref) {
          off();
          reject(new RefusedError(ref.why, ref.seq));
        } else {
          wait();
        }
      }
    });
  }

  // End the writer: the open ends (Client.closeOpen), and the writer hears no
  // more reopens.
  close() {
    this.#off();
    this.client.closeOpen(this.open);
  }
}
