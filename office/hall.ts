// The box office's logic, apart from the network: the hall, the decision for each request,
// and the recovery of both from the reply stream.
//
// A buyer writes a request (src/tixmsg.ts) to /public/tix/req: a seat, or 0 for the best free seat,
// the free seat nearest the stage, which has the lowest number.  The box office answers each
// request with one reply on /public/tix/reply: the seat sold, or ok:N.  An operator
// writes a reset to /public/tix/ctl to open a new sale; the box office frees every
// seat and echoes the reset among the replies.  A reset a buyer writes to the request stream
// writes nothing.
//
// The reply stream is the box office's record of what it did, in the order it did it.  A box
// office that starts reads it to its eof (Replay) and so holds the hall as it was.  It then
// reads the request and control streams from their start, and passes over each request the
// recorded replies answered, in order, and as many resets as the replies echo; every input past
// those it decides live.  A crash between a decision and its reply leaves no reply, so the next
// start decides that input again from the hall the replies record.  Each seat thus sells once
// across any number of restarts.

import { CrashOf, ReplyOf, ReplyRecord, ReqOf, ResetOf } from '../src/tixmsg'

export const NSEAT = 1000

// The seats of the hall, numbered 1 to the seat count from the stage outward, each free or held
// by its buyer.
export class Hall {
  readonly nseat: number
  #owner: string[] // the buyer of seat i+1, or '' while it is free
  #nsold = 0

  constructor(nseat = NSEAT) {
    this.nseat = nseat
    this.#owner = new Array<string>(nseat).fill('')
  }

  get nsold(): number {
    return this.#nsold
  }

  // The buyer of SEAT, or '' when it is free or no seat of the hall.
  owner(seat: number): string {
    return seat >= 1 && seat <= this.nseat ? this.#owner[seat - 1] : ''
  }

  // The seat a request for WANT gets, or 0 when it is refused: WANT 0 gets the free seat with
  // the lowest number, any other WANT gets that seat when it is free.
  offer(want: number): number {
    let ret = 0
    if (want === 0) {
      const i = this.#owner.indexOf('')
      ret = i >= 0 ? i + 1 : 0
    } else if (Number.isInteger(want) && want >= 1 && want <= this.nseat && this.#owner[want - 1] === '') {
      ret = want
    }
    return ret
  }

  // Sell free SEAT to CLIENT.  Throws when SEAT is taken or no seat of the hall.
  sell(seat: number, client: string) {
    if (this.offer(seat) !== seat || seat === 0) {
      throw new Error(`tix: seat ${seat} is not free to sell to ${client}`)
    }
    this.#owner[seat - 1] = client
    this.#nsold++
  }

  // Free every seat, as a new sale opens.
  reset() {
    this.#owner.fill('')
    this.#nsold = 0
  }
}

// A request the reply stream answered, as the reply records it.
export interface Answered {
  nonce: bigint
  want: number
  client: string
}

// What the reply stream records: the hall its replies leave, the requests it answered in
// order, and how many resets and crashes it echoes.
export interface Log {
  hall: Hall
  answered: Answered[]
  nreset: number
  ncrash: number
}

// Read the reply stream's records REPLIES in order into the hall they leave.  A reset frees
// every seat; a reply with ok:Y sells its seat.  Any other record, such as a time marker, is
// passed over.  Throws when a reply sells a seat that is not free: the stream then records a
// seat sold twice, and the box office refuses to go on from it.  A crash's echo changes no
// seat: it records that the crash it names was carried out.
export function Replay(replies: Iterable<Uint8Array>, nseat = NSEAT): Log {
  const ret: Log = { hall: new Hall(nseat), answered: [], nreset: 0, ncrash: 0 }
  for (const payload of replies) {
    const msg = ReplyOf(payload)
    if (ResetOf(payload)) {
      ret.hall.reset()
      ret.nreset++
    } else if (CrashOf(payload)) {
      ret.ncrash++
    } else if (msg) {
      if (msg.ok) {
        ret.hall.sell(msg.seat, msg.client)
      }
      ret.answered.push({ nonce: msg.nonce, want: msg.want, client: msg.client })
    }
  }
  return ret
}

// The count of a sale, as anyone may take it again from the reply stream.
export interface Tally {
  nsold: number // seats some reply sold since the last reset, each counted once
  ntwice: number // of those, the seats more than one reply sold
  nrefused: number // replies since the last reset that sold nothing
  nreset: number // resets the stream echoes
}

// Count the sale the reply stream's records REPLIES record since their last reset.  Unlike
// Replay, it goes on past a seat sold twice and counts it, since that is what it checks.
export function Count(replies: Iterable<Uint8Array>): Tally {
  let sold = new Map<number, number>()
  const ret: Tally = { nsold: 0, ntwice: 0, nrefused: 0, nreset: 0 }
  for (const payload of replies) {
    const msg = ReplyOf(payload)
    if (ResetOf(payload)) {
      sold = new Map()
      ret.nrefused = 0
      ret.nreset++
    } else if (msg) {
      if (msg.ok) {
        sold.set(msg.seat, (sold.get(msg.seat) ?? 0) + 1)
      } else {
        ret.nrefused++
      }
    }
  }
  ret.nsold = sold.size
  ret.ntwice = [...sold.values()].filter((n) => n > 1).length
  return ret
}

// The box office: it takes each record of the request and control streams in the order it
// reads them, and returns the record to write to the reply stream, or null.  Made from the Log
// of the reply stream, it first passes over the inputs that the Log answered.
export class BoxOffice {
  readonly hall: Hall
  #answered: Answered[]
  #next = 0 // the first entry of #answered no request read so far matched
  #skipReset: number // the resets of the control stream the Log echoes and no read reached yet
  #skipCrash: number // the crashes of the control stream the Log echoes and no read reached yet

  constructor(log: Log) {
    this.hall = log.hall
    this.#answered = log.answered
    this.#skipReset = log.nreset
    this.#skipCrash = log.ncrash
  }

  // Whether every input the Log answered was read again.
  get caughtUp(): boolean {
    return this.#next === this.#answered.length && this.#skipReset === 0 && this.#skipCrash === 0
  }

  // Take record PAYLOAD of the request stream.  A request the Log answered returns null after
  // a check that it is the request the reply names; any other request is decided and returns
  // its reply.  A record that is no request, a reset among them, returns null.  Throws when the
  // request stream and the replies disagree: the reply names another request than the one read.
  request(payload: Uint8Array): Uint8Array | null {
    let ret: Uint8Array | null = null
    const req = ReqOf(payload)
    if (req) {
      if (this.#next < this.#answered.length) {
        const a = this.#answered[this.#next]
        if (a.nonce !== req.nonce || a.want !== req.seat || a.client !== req.client) {
          throw new Error(
            `tix: reply ${this.#next} answers nonce:${a.nonce} want:${a.want} client:${a.client},` +
              ` but the request read is nonce:${req.nonce} want:${req.seat} client:${req.client}`,
          )
        }
        this.#next++
      } else {
        const seat = this.hall.offer(req.seat)
        if (seat > 0) {
          this.hall.sell(seat, req.client)
        }
        ret = ReplyRecord({ nonce: req.nonce, want: req.seat, seat, ok: seat > 0, client: req.client })
      }
    }
    return ret
  }

  // Take record PAYLOAD of the control stream.  A reset or a crash the Log echoes returns
  // null.  Any other reset frees every seat and returns itself, to be echoed; any other crash
  // returns itself, which the caller echoes and then dies on (main.ts), so that the restart
  // reads the echo and passes over the crash.  Any other record returns null.
  control(payload: Uint8Array): Uint8Array | null {
    let ret: Uint8Array | null = null
    if (ResetOf(payload)) {
      if (this.#skipReset > 0) {
        this.#skipReset--
      } else {
        this.hall.reset()
        ret = payload.slice()
      }
    } else if (CrashOf(payload)) {
      if (this.#skipCrash > 0) {
        this.#skipCrash--
      } else {
        ret = payload.slice()
      }
    }
    return ret
  }
}
