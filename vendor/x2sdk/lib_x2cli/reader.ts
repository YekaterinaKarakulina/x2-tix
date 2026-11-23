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
// Source: ts/lib_x2cli/reader.ts
//

// The Reader, a helper over the Client (client.ts) that keeps a reader's
// state for the app, which txt/rule/sdk.md keeps out of the Client.  It runs
// inside the event loop as the app's listeners do: it keeps its state in
// fields that only its listeners and its calls change, and hears each event
// before the app's listeners (Client.on).  It uses the Client's public API
// alone, as an app's own helper would, and it is unstable for now.
//
//   readStream   opens a stream for read and fetches a range of each stream
//                the open selects, relative to the eof the open reports
//   Reader       reads one stream's range, or follows its tail, holding at
//                most READ_QUEUE bytes of records the app has not taken
import * as x2 from "../gen/x2_gen";
import { MessagesOf, type Client, type ClientEvent, type Message, type Refusal } from "./client";
import { RefusedError } from "./writer";

// The range a readStream() fetches from one stream, given what the open
// reported for it.
export type ReadRange = (opened: Extract<ClientEvent, { kind: "opened" }>) => [bigint, bigint];

// A read readStream() made: the open's request id, the fetch it made on each
// stream the open selected (stream id to the fetch's request id), and stop(),
// which aborts the fetches and ends the open.
export interface StreamRead {
  open: bigint;
  fetches: Map<bigint, bigint>;
  stop(): void;
}

// Open NAME for read on CLIENT and fetch from each stream it selects the range
// RANGE gives, from the eof and first position the open reports; this is how
// a read relative to the eof is made.  Each stream is fetched once.  After a
// lost connection the x2cli library reopens the stream and carries the fetch
// on, and the "opened" that comes again starts nothing new.  The records
// arrive as the Client's "records" events under the fetches' request ids.
// REFUSED hears each refusal the library returns: of the open, with a null
// stream id, at once, or of the fetch of a stream, with the stream's id, when
// the stream's "opened" comes.  A refused open leaves the read's open at -1.
export function readStream(
  client: Client,
  name: string,
  range: ReadRange,
  flags: x2.FetchFlags = new x2.FetchFlags(),
  refused: (ref: Refusal, sid: bigint | null) => void = () => {},
): StreamRead {
  const fetches = new Map<bigint, bigint>();
  let open = -1n;
  let ended = false;
  const off = client.on((ev) => {
    if (ev.kind === "opened" && ev.rid === open && !ended && !fetches.has(ev.sid)) {
      const [beg, end] = range(ev);
      const fetch = client.read(ev.sid, beg, end, flags);
      if (typeof fetch === "bigint") {
        fetches.set(ev.sid, fetch);
      } else {
        refused(fetch, ev.sid);
      }
    } else if ((ev.kind === "openend" && ev.rid === open) || ev.kind === "ended") {
      // the open selected every stream it will
      ended = true;
      off();
    }
  }, true);
  const ret = client.open(name, { mode: "read" });
  if (typeof ret === "bigint") {
    open = ret;
  } else {
    ended = true;
    off();
    refused(ret, null);
  }
  return {
    open,
    fetches,
    stop() {
      off();
      for (const rid of fetches.values()) {
        client.abort(rid);
      }
      if (open >= 0n) {
        client.closeOpen(open);
      }
    },
  };
}

// The bytes of records a Reader holds that the app has not taken, past which
// it holds the gateway's input until the app takes them.  Each message counts
// its payload and MESSAGE_COST for its carrier and its place in the queue.
export const READ_QUEUE = 4 << 20;
const MESSAGE_COST = 64;

// A read of the first stream NAME selects, from the range RANGE gives (an end
// of 2^64-1 follows the tail), whose messages wait for the app's next().  Each
// read bounds what it holds: once READ_QUEUE bytes wait untaken, it holds the
// Client's input (Client.holdInput) until the app takes them, so a read
// nobody takes from holds the gateway back instead of growing without bound,
// and the other reads of the Client wait with it.  A read that is not full
// holds nothing back, and while openWriter() or a Writer's publish() or sync()
// waits for an answer no read holds the input (Client.beginWait), since the
// answer may be behind the full read's records; the full read then grows
// meanwhile.
export class Reader {
  readonly read: StreamRead;
  #client: Client;
  #sid = -1n; // the stream the open selected first
  #queue: Message[] = [];
  #head = 0; // the next message of #queue to hand over
  #bytes = 0; // the payload bytes of the messages not handed over
  #done = false; // the read ended: its fetch or open did, the app stopped it, or the x2cli library ended
  #err: Error | null = null; // why the read failed, which next() throws once the queue is taken
  #wakes: Array<() => void> = []; // the next() calls that wait, each woken by any change
  #off: () => void;
  #name: string;

  constructor(client: Client, name: string, range: ReadRange) {
    this.#client = client;
    this.#name = name;
    // the Reader's listener goes ahead of readStream()'s, so it knows the
    // stream it reads by the time readStream() fetches it
    this.#off = client.on((ev) => this.#feed(ev), true);
    // the Reader reads the first stream its open selects: another stream the
    // open selects gets an empty range, so it pulls no record and holds nothing
    this.read = readStream(
      client,
      name,
      (ev) => (this.#sid < 0n || ev.sid === this.#sid ? range(ev) : [0n, 0n]),
      new x2.FetchFlags(),
      (ref, sid) => this.#refused(ref, sid),
    );
  }

  // End the read when the x2cli library refused its open, or the fetch of the
  // stream SID it reads (REF): a second read of a stream another read of the
  // Client fetches is refused in use, and any read once the library ended is
  // refused.
  #refused(ref: Refusal, sid: bigint | null) {
    if (sid === null || sid === this.#sid) {
      this.#end(new RefusedError(ref.why, ref.seq));
      this.#rouse();
    }
  }

  // Take one event EV of the Client: the read's records, and its end.  The
  // read ends with its fetch's end, an error under its open or its fetch (a
  // refused open, or a refused fetch, which gets no end), its open ending
  // with no stream selected, or the x2cli library's end.
  #feed(ev: ClientEvent) {
    const fetch = this.read?.fetches.get(this.#sid);
    // an error under the open names its stream: one of another stream the open
    // selected is not this read's
    const named = ev.kind === "gwerror" && (ev.sid === null || this.#sid < 0n || ev.sid === this.#sid);
    const mine = ev.kind === "gwerror" && ev.rid !== null && named && (ev.rid === fetch || ev.rid === this.read?.open);
    if (mine && ev.kind === "gwerror") {
      this.#end(new Error(`x2 client: the read of ${this.#name} was refused: ${ev.text}`));
    } else if (ev.kind === "openend" && ev.rid === this.read?.open && this.#sid < 0n) {
      this.#end(new Error(`x2 client: the read of ${this.#name} was refused: no stream matches it`));
    } else if (ev.kind === "opened" && ev.rid === this.read?.open && this.#sid < 0n) {
      this.#sid = ev.sid;
    } else if (ev.kind === "records" && ev.rid === fetch) {
      for (const m of MessagesOf(ev, this.#sid)) {
        this.#queue.push(m);
        this.#bytes += m.payload.length + MESSAGE_COST;
      }
      if (this.#bytes > READ_QUEUE) {
        this.#client.holdInput(this, true);
      }
    } else if (ev.kind === "fetchend" && ev.rid === fetch && ev.retcode === 0) {
      this.#end(null);
    } else if (ev.kind === "fetchend" && ev.rid === fetch) {
      // the gateway ended the fetch with an error, or the x2cli library did,
      // short of the range: the records past what came are missing
      this.#end(new Error(`x2 client: the read of ${this.#name} ended short, retcode ${ev.retcode}: ${ev.text}`));
    } else if (ev.kind === "ended") {
      this.#end(new Error(`x2 client: the client ended under the read of ${this.#name}`));
    }
    this.#rouse();
  }

  // End the read, failed with ERR, or done when ERR is null; the first end
  // stands.
  #end(err: Error | null) {
    if (!this.#done) {
      this.#done = true;
      this.#err = err;
      // a read that ended hears nothing more, so its listener goes, and the
      // Client runs no dead Reader's #feed for its later events
      this.#off();
    }
  }

  // Wake every next() that waits: each looks again, so several may wait at
  // once, and each settles on a message, the read's end or stop().
  #rouse() {
    for (const wake of this.#wakes.splice(0)) {
      wake();
    }
  }

  // The next message of the read, waiting for it; null once the read ended
  // complete and every message was taken.  A read that ended short throws
  // why, once its messages are taken: its open or fetch was refused, by the
  // gateway or the x2cli library, its fetch ended with an error, or the
  // library ended.
  async next(): Promise<Message | null> {
    while (this.#head === this.#queue.length && !this.#done) {
      await new Promise<void>((resolve) => this.#wakes.push(resolve));
    }
    if (this.#head === this.#queue.length && this.#err) {
      throw this.#err;
    }
    if (this.#head === this.#queue.length) {
      return null;
    }
    const m = this.#queue[this.#head++];
    this.#bytes -= m.payload.length + MESSAGE_COST;
    if (this.#head * 2 > this.#queue.length) {
      this.#queue = this.#queue.slice(this.#head);
      this.#head = 0;
    }
    if (this.#bytes <= READ_QUEUE) {
      this.#client.holdInput(this, false);
    }
    return m;
  }

  // End the read: its fetch is aborted and its open closed, its hold on the
  // input, if any, goes, and a next() that waits returns null.
  stop() {
    this.#off();
    this.read.stop();
    this.#queue = [];
    this.#head = 0;
    this.#bytes = 0;
    this.#client.holdInput(this, false);
    this.#end(null);
    this.#rouse();
  }
}
