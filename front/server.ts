// The front: the one writer of buyers' requests.  The buyers' page asks it over HTTP, and it
// writes holds and settles to /public/tix/req as the X2 user front; no one else may.
//
//   GET  /api/challenge                     a proof-of-work challenge (pow.ts)
//   POST /api/hold     {event, seats | best: {category, n}, email, device, pow}
//                                           hold seats for a new order; answers the seats held and
//                                           refused, and the order's claim
//   POST /api/pay      {order, claim}       pay the order through the payment adapter (payments.ts)
//   POST /api/cancel   {order, claim}       release the order's seats
//   GET  /api/order?order=&claim=           the order and how it stands; a paid one with its tickets
//   POST /api/check    {code}               whether a ticket is good, and the seat it admits to
//   POST /api/payments/<adapter>/webhook    the provider tells an order's outcome
//
// The claim, a keyed hash of the order's id (orders.ts), is the one proof of an order's buyer:
// the browser that held the order keeps it, and the streams never carry it.  A paid order's
// seats each carry a ticket's code, which the buyers' page draws as a QR code of the address
// ?check=<code>; the check needs no claim, and tells only the event and the seat.
//
// A hold checks, in order: the request's form, the proof of work, that the event is on sale, the
// rate of holds from one address, and the buyer's limit: at most MAX_PER_BUYER seats in an event,
// held and bought, by the device and by the email's keyed hash, whichever has more.  The front
// releases each order whose hold ran out (HOLD_MS), every few seconds.  Checks are capped at
// CHECK_RATE a minute from one address.  The email lives in the
// front's memory alone, for the payment's receipt; the address never leaves the front.
//
// It starts from the streams: the request stream to its eof for its orders' buyers, the reply
// stream from its start for the seats each order holds, and it follows both, and the catalog.
// It ends on a lost connection, and systemd starts it again.
//
// FRONT_PORT (3300) and FRONT_HOST (127.0.0.1) name where it listens, behind Caddy; FRONT_KEY_FILE
// (/etc/x2-tix/front.key) its key for the proofs and the contacts; FRONT_PAYMENT (demo) the
// payment adapter; FRONT_HOLD_MS (600000) how long a hold lasts; X2GW and X2TOKEN_FILE as for
// the box office (office/net.ts).

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { All, Connect, Fail, Log, Next } from '../office/net'
import { openWriter, Reader, TAIL } from '../src/x2'
import { EventOf, HeldOf, HoldRecord, OrderOf, SettleRecord, type Action, type HeldMsg, type OrderMsg } from '../src/tixmsg'
import { LabelIn } from '../src/hall'
import { GeometryOf } from '../src/layout'
import type { Event } from '../src/model'
import { Issue, Spent } from './pow'
import { Claim, Contact, MAX_PER_BUYER, OrderBook, SameText, TicketCode, type FrontOrder } from './orders'
import { ADAPTERS } from './payments'

const REQ = '/public/tix/req'
const REPLY = '/public/tix/reply'
const CATALOG = '/public/tix/catalog'
const PORT = Number(process.env.FRONT_PORT ?? 3300)
const HOST = process.env.FRONT_HOST ?? '127.0.0.1'
const HOLD_MS = Number(process.env.FRONT_HOLD_MS ?? 10 * 60 * 1000)
const ANSWER_MS = 10000 // how long a request waits for the box office's answers
const RATE = 20 // holds a minute from one address
const CHECK_RATE = 120 // ticket checks a minute from one address
const MAX_BODY = 16 * 1024

function Key(): string {
  const path = process.env.FRONT_KEY_FILE ?? '/etc/x2-tix/front.key'
  let ret = ''
  try {
    ret = readFileSync(path, 'utf-8').trim()
  } catch (e) {
    Fail(`cannot read the front's key ${path}: ${e instanceof Error ? e.message : e}`)
  }
  if (ret.length < 32) Fail(`the front's key ${path} is shorter than 32 characters`)
  return ret
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

async function Main() {
  const key = Key()
  const payments = ADAPTERS[process.env.FRONT_PAYMENT ?? 'demo'] ?? Fail(`no payment adapter ${process.env.FRONT_PAYMENT}; there are ${Object.keys(ADAPTERS).join(', ')}`)
  const client = await Connect()
  const writer = await openWriter(client, REQ, 'lane')
  const book = new OrderBook()
  for (const p of await All(new Reader(client, REQ, (o) => [o.beg, o.eof]))) book.request(p)

  // the answers a request waits for, by the nonce it wrote
  const waiting = new Map<bigint, (p: Uint8Array) => void>()
  // the replies to their eof at the open before the front takes a request, so its limits count
  // every order; then on as they come
  let caughtUp: () => void = () => {}
  const ready = new Promise<void>((r) => (caughtUp = r))
  let eof = -1n
  const answers = (async () => {
    const reply = new Reader(client, REPLY, (o) => {
      eof = o.eof
      if (o.eof === o.beg) caughtUp()
      return [o.beg, TAIL]
    })
    for (;;) {
      const m = await Next(REPLY, reply)
      book.reply(m.payload)
      const nonce = (HeldOf(m.payload) ?? OrderOf(m.payload))?.nonce
      if (nonce !== undefined) waiting.get(nonce)?.(m.payload)
      if (m.pos + 1n >= eof) caughtUp()
    }
  })()
  const events = new Map<string, Event>()
  const catalog = (async () => {
    const read = new Reader(client, CATALOG, (o) => [o.beg, TAIL])
    for (;;) {
      const ev = EventOf((await Next(CATALOG, read)).payload)?.event
      if (ev) events.set(ev.id, ev)
    }
  })()
  answers.catch((e) => Fail(String(e)))
  catalog.catch((e) => Fail(String(e)))
  await Promise.race([ready, new Promise((_, no) => setTimeout(() => no(new Error(`${REPLY} did not read to its end in 60 s`)), 60000))])

  let nonce = BigInt(Date.now()) * 1000n
  const emails = new Map<string, string>() // order: email, for the receipt; in memory alone
  const releasing = new Set<string>()
  const spent = new Spent()
  const rate = new Map<string, number[]>()
  const checks = new Map<string, number[]>()

  // Count one more call from address IP in the last minute of RATES, and refuse past MAX.
  const limit = (rates: Map<string, number[]>, ip: string, max: number, what: string) => {
    const now = Date.now()
    const recent = (rates.get(ip) ?? []).filter((t) => t > now - 60000)
    if (recent.length >= max) throw new HttpError(429, `too many ${what} from your address; wait a minute`)
    rates.set(ip, [...recent, now])
  }

  // Write RECORDS, each with its nonce, and settle with the answer to each, in order; a missing
  // answer after ANSWER_MS is an error.
  const ask = async (records: { nonce: bigint; rec: Uint8Array }[]): Promise<Uint8Array[]> => {
    const done = records.map(({ nonce }) => new Promise<Uint8Array>((ok, fail) => {
      const t = setTimeout(() => {
        waiting.delete(nonce)
        fail(new HttpError(504, 'the box office did not answer; try again'))
      }, ANSWER_MS)
      waiting.set(nonce, (p) => {
        clearTimeout(t)
        waiting.delete(nonce)
        ok(p)
      })
    }))
    await writer.publish(records.map((r) => r.rec))
    return Promise.all(done)
  }

  const settle = async (o: FrontOrder, action: Action, why: string): Promise<OrderMsg> => {
    const n = nonce++
    const [p] = await ask([{ nonce: n, rec: SettleRecord({ nonce: n, order: o.id, event: o.event, action, why }) }])
    return OrderOf(p)!
  }

  const view = (o: FrontOrder) => {
    const ev = events.get(o.event)
    const g = GeometryOf(ev?.layout)
    return {
      order: o.id, event: o.event, state: o.state, why: o.why, expires: o.expires, currency: ev?.currency ?? '',
      seats: o.seats.map((s) => ({ ...s, label: LabelIn(g, s.seat), ...(o.state === 'confirmed' ? { code: TicketCode(key, { event: o.event, seat: s.seat, order: o.id }) } : {}) })),
      total: o.seats.reduce((n, s) => n + s.price, 0),
    }
  }

  const mine = (body: Record<string, unknown>): FrontOrder => {
    const o = book.orders.get(String(body.order ?? ''))
    if (!o || !SameText(Claim(key, o.id), String(body.claim ?? ''))) throw new HttpError(404, 'no such order, or not yours')
    return o
  }

  // the routes
  const hold = async (body: Record<string, unknown>, ip: string) => {
    const device = String(body.device ?? '')
    const email = String(body.email ?? '').trim()
    const event = String(body.event ?? '')
    if (!/^[a-z0-9-]{6,40}$/.test(device)) throw new HttpError(400, 'no device id')
    if (!/^[^@\s]{1,64}@[^@\s]{1,190}\.[a-z]{2,}$/i.test(email)) throw new HttpError(400, 'an email is needed, for the tickets')
    const seats = Array.isArray(body.seats) ? (body.seats as unknown[]).map(Number) : []
    const best = body.best as { category?: unknown; n?: unknown } | undefined
    const n = seats.length || Number(best?.n ?? 0)
    if (seats.some((s) => !Number.isInteger(s) || s < 1) || new Set(seats).size !== seats.length) throw new HttpError(400, 'the seats are not seat numbers')
    if (!(Number.isInteger(n) && n >= 1 && n <= MAX_PER_BUYER)) throw new HttpError(400, `ask for 1 to ${MAX_PER_BUYER} seats`)
    const why = spent.check(key, body.pow as never)
    if (why) throw new HttpError(403, why)
    const ev = events.get(event)
    if (!ev) throw new HttpError(404, 'no such event')
    if (ev.state !== 'on_sale') throw new HttpError(409, 'the sale is not open')
    limit(rate, ip, RATE, 'holds')
    const now = Date.now()
    const contact = Contact(key, email)
    const have = book.have(event, device, contact)
    if (have + n > MAX_PER_BUYER) throw new HttpError(429, `a buyer may have at most ${MAX_PER_BUYER} seats of an event; you have ${have}`)
    const order = `o${randomBytes(8).toString('hex')}`
    const expires = now + HOLD_MS
    const wants = seats.length ? seats : Array<number>(n).fill(0)
    const records = wants.map((seat) => {
      const nn = nonce++
      const h = { nonce: nn, order, event, seat, category: seats.length ? '' : String(best?.category ?? ''), account: device, contact, expires }
      const rec = HoldRecord(h)
      book.request(rec)
      return { nonce: nn, rec }
    })
    emails.set(order, email)
    const held = (await ask(records)).map((p) => HeldOf(p)!) as HeldMsg[]
    const o = book.orders.get(order)!
    Log(`front.hold  order:${order}  event:${event}  held:${held.filter((x) => x.ok).length}/${held.length}`)
    return { ...view(o), claim: Claim(key, order), refused: held.filter((x) => !x.ok).map((x) => ({ want: x.want, reason: x.reason })) }
  }

  const pay = async (body: Record<string, unknown>) => {
    const o = mine(body)
    if (o.state !== 'held') throw new HttpError(409, `the order is ${o.state}`)
    if (!o.seats.length) throw new HttpError(409, 'the order holds no seat')
    if (o.expires <= Date.now()) throw new HttpError(409, 'the hold ran out; choose the seats again')
    const v = view(o)
    const r = await payments.start({ id: o.id, event: o.event, total: v.total, currency: v.currency, email: emails.get(o.id) ?? '', seats: v.seats.map((s) => ({ seat: s.seat, label: s.label, price: s.price })) })
    if ('redirect' in r) return { ...v, redirect: r.redirect }
    const m = await settle(o, 'confirm', 'paid')
    if (!m.ok) throw new HttpError(409, `the order is ${m.reason}`)
    Log(`front.paid  order:${o.id}  seats:${m.seats.length}  total:${v.total}`)
    return view(o)
  }

  const cancel = async (body: Record<string, unknown>) => {
    const o = mine(body)
    if (o.state !== 'held') throw new HttpError(409, `the order is ${o.state}`)
    await settle(o, 'release', 'cancelled')
    return view(o)
  }

  const check = (body: Record<string, unknown>, ip: string) => {
    limit(checks, ip, CHECK_RATE, 'checks')
    const r = book.check(key, String(body.code ?? '').trim())
    if (!r.ok) return r
    const ev = events.get(r.event)
    return { ...r, category: ev?.categories.find((c) => c.id === r.category)?.name ?? r.category, title: ev?.title ?? r.event, date: ev?.date ?? '', venue: ev?.venue ?? '', currency: ev?.currency ?? '', label: LabelIn(GeometryOf(ev?.layout), r.seat) }
  }

  const webhook = async (name: string, raw: Buffer, headers: IncomingMessage['headers']) => {
    if (name !== payments.name || !payments.webhook) throw new HttpError(404, 'no such payment adapter')
    const r = await payments.webhook(raw, headers)
    const o = r && book.orders.get(r.order)
    if (o && o.state === 'held') await settle(o, r.paid ? 'confirm' : 'release', r.paid ? 'paid' : 'failed')
    return { ok: true }
  }

  // the holds whose time ran out go back on sale
  setInterval(() => {
    for (const o of book.expired(Date.now())) {
      if (releasing.has(o.id)) continue
      releasing.add(o.id)
      settle(o, 'release', 'expired')
        .then(() => Log(`front.expired  order:${o.id}  seats:${o.seats.length}`))
        .catch((e) => Log(`front.expire_failed  order:${o.id}  ${e}`))
        .finally(() => releasing.delete(o.id))
    }
  }, 5000)

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    try {
      const url = new URL(req.url ?? '/', 'http://front')
      const ip = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress || ''
      const chunks: Buffer[] = []
      let size = 0
      for await (const c of req) {
        size += (c as Buffer).length
        if (size > MAX_BODY) throw new HttpError(413, 'the request is too large')
        chunks.push(c as Buffer)
      }
      const raw = Buffer.concat(chunks)
      const json = (): Record<string, unknown> => {
        try {
          const v = JSON.parse(raw.toString('utf-8') || '{}')
          if (v && typeof v === 'object') return v
        } catch {}
        throw new HttpError(400, 'the body is not JSON')
      }
      const hook = /^\/api\/payments\/([a-z0-9-]+)\/webhook$/.exec(url.pathname)
      if (req.method === 'GET' && url.pathname === '/api/challenge') send(200, Issue(key))
      else if (req.method === 'POST' && url.pathname === '/api/hold') send(200, await hold(json(), ip))
      else if (req.method === 'POST' && url.pathname === '/api/pay') send(200, await pay(json()))
      else if (req.method === 'POST' && url.pathname === '/api/cancel') send(200, await cancel(json()))
      else if (req.method === 'GET' && url.pathname === '/api/order') send(200, view(mine({ order: url.searchParams.get('order'), claim: url.searchParams.get('claim') })))
      else if (req.method === 'POST' && url.pathname === '/api/check') send(200, check(json(), ip))
      else if (req.method === 'POST' && hook) send(200, await webhook(hook[1], raw, req.headers))
      else throw new HttpError(404, 'no such route')
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500
      if (status === 500) Log(`front.error  ${e instanceof Error ? e.stack : e}`)
      send(status, { error: e instanceof Error && status !== 500 ? e.message : 'the front failed' })
    }
  })
  server.listen(PORT, HOST, () => Log(`front.listen  ${HOST}:${PORT}  payment:${payments.name}  hold:${HOLD_MS / 1000}s  orders:${book.orders.size}`))
}

Main().catch((e) => Fail(e instanceof Error ? e.message : String(e)))
