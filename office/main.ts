// The x2-tix box office and its operator tools, on the X2 TypeScript client (src/x2.ts).
//
//   boxoffice serve                       run the box office (hall.ts) until it fails
//   boxoffice event -file:<json> [-by:ops]  write a version of an event (src/model.ts) to the catalog
//   boxoffice state -event:<id> [-state:<s>] [-archived:Y|N] [-by:ops]  write the event's latest
//                                         version with sale state S (draft, on_sale, paused,
//                                         closed), in the archive or out of it
//   boxoffice count -event:<id>           count an event's sale from the replies; exit 1 when a
//                                         seat sold twice
//   boxoffice sim -event:<id> [-nmsg:600] [-rate:60] [-client:bot] [-category:<id>]
//                                         send robots for the best free seat: a load test
//
// X2GW names the gateway (ws://127.0.0.1:3000/.well-known/x2, the X2 console's relay on the
// server).  The token comes from the file X2TOKEN_FILE names (/etc/x2-tix/token): the box
// office's user tix writes the replies and the stats, the operator's user ops the catalog.
//
// serve reads the reply stream to its eof and the catalog to its eof, then follows the catalog
// and the request stream and answers each request hall.ts decides live.  Each second it writes
// the counts of every event whose counts changed, and of every event each 30 seconds, to
// /public/tix/stats.  It exits nonzero on any failure, a lost connection among them, and its
// supervisor (systemd) starts it again; the restart recovers from the reply stream, so a failure
// at any point sells no seat twice.

import { readFileSync } from 'node:fs'
import { Client, EndText, openWriter, Reader, TAIL, type ClientEvent, type Writer } from '../src/x2'
import { BoxOffice, Count, Replay } from './hall'
import { Problems, STATES, type Event, type SaleState } from '../src/model'
import { BuyRecord, EventOf, EventRecord, StatsRecord } from '../src/tixmsg'

const REQ = '/public/tix/req'
const REPLY = '/public/tix/reply'
const CATALOG = '/public/tix/catalog'
const STATS = '/public/tix/stats'
const STATS_MS = 1000
const HEARTBEAT_MS = 30000

function Log(line: string) {
  console.log(`${new Date().toISOString()} ${line}`)
}

function Fail(why: string): never {
  console.error(`${new Date().toISOString()} tix.fail  ${why}`)
  process.exit(1)
}

// The value of option -NAME:<value> of ARGS, or DFLT.
function Opt(args: string[], name: string, dflt: string): string {
  const hit = args.find((a) => a.startsWith(`-${name}:`))
  return hit === undefined ? dflt : hit.slice(name.length + 2)
}

// The value of option -NAME, which the command needs.
function Need(args: string[], name: string): string {
  const ret = Opt(args, name, '')
  if (!ret) Fail(`-${name} is needed`)
  return ret
}

function PosInt(args: string[], name: string, dflt: number): number {
  const v = Number(Opt(args, name, String(dflt)))
  if (!Number.isInteger(v) || v <= 0) {
    Fail(`-${name} needs a whole number above zero`)
  }
  return v
}

function Token(): string {
  const path = process.env.X2TOKEN_FILE ?? '/etc/x2-tix/token'
  let ret = ''
  try {
    ret = readFileSync(path, 'utf-8').trim()
  } catch (e) {
    Fail(`cannot read the token file ${path}: ${e instanceof Error ? e.message : e}`)
  }
  if (!/^[^.\s]+\.\S+$/.test(ret)) {
    Fail(`the token file ${path} holds no token of the form <id>.<secret>`)
  }
  return ret
}

// Dial the gateway and settle once it signs in.  A lost connection or the client's end after
// that ends the process: the box office goes on only from a recovery.
function Connect(): Promise<Client> {
  const gw = process.env.X2GW ?? 'ws://127.0.0.1:3000/.well-known/x2'
  const client = new Client({ gw, token: Token(), hb: true, maxRetry: 1 })
  return new Promise((done) => {
    let in_ = false
    client.on((ev: ClientEvent) => {
      if (ev.kind === 'authok' && !in_) {
        in_ = true
        done(client)
      } else if (ev.kind === 'disconnected') {
        Fail(`lost the connection to ${gw}`)
      } else if (ev.kind === 'ended') {
        Fail(`${EndText(ev.reason, ev.error)}${in_ ? '' : `, before it signed in to ${gw}`}`)
      }
    })
    client.start()
  })
}

// Every record of READER until its read ends.
async function All(reader: Reader): Promise<Uint8Array[]> {
  const ret: Uint8Array[] = []
  for (let m = await reader.next(); m !== null; m = await reader.next()) {
    ret.push(m.payload)
  }
  return ret
}

// The next record of READER, which follows a tail and so never ends: an end is a failure.
async function Next(name: string, reader: Reader) {
  const m = await reader.next()
  if (m === null) Fail(`the read of ${name} ended`)
  return m
}

async function Serve() {
  const started = Date.now()
  const client = await Connect()
  const reply = await openWriter(client, REPLY, 'lane')
  const eof = reply.next
  const log = Replay(await All(new Reader(client, REPLY, (o) => [o.beg, eof])))
  const office = new BoxOffice(log)
  const stats = await openWriter(client, STATS, 'lane')

  // the catalog to its eof, before any request is decided, then on as it grows
  let opened: { beg: bigint; eof: bigint } | null = null
  const catalog = new Reader(client, CATALOG, (o) => {
    opened = { beg: o.beg, eof: o.eof }
    return [o.beg, TAIL]
  })
  for (let t0 = Date.now(); opened === null; await new Promise((r) => setTimeout(r, 10))) {
    if (Date.now() - t0 > 30000) Fail(`${CATALOG} did not open in 30 s; scripts/setup.sh makes it`)
  }
  const { beg, eof: catalogEof } = opened as { beg: bigint; eof: bigint }
  while (catalogEof > beg) {
    const m = await Next(CATALOG, catalog)
    office.catalog(m.payload)
    if (m.pos + 1n >= catalogEof) break
  }
  const nsold = [...office.sales.values()].reduce((n, s) => n + s.nsold, 0)
  Log(`tix.resume  replies:${eof}  answered:${log.answered.length}  events:${office.sales.size}  nsold:${nsold}  catalog:${catalogEof}`)

  // the counts, each second for an event whose counts changed, and each 30 s for every event
  const last = new Map<string, { text: string; at: number }>()
  const tick = async () => {
    const now = Date.now()
    const records: Uint8Array[] = []
    for (const s of office.stats(now, started)) {
      const text = JSON.stringify({ ...s, at: 0 })
      const prev = last.get(s.event)
      if (!prev || prev.text !== text || now - prev.at >= HEARTBEAT_MS) {
        records.push(StatsRecord(s))
        last.set(s.event, { text, at: now })
      }
    }
    if (records.length) await stats.publish(records)
  }
  setInterval(() => tick().catch((e) => Fail(`the stats write failed: ${e instanceof Error ? e.message : e}`)), STATS_MS)

  const followCatalog = async () => {
    for (;;) {
      const m = await Next(CATALOG, catalog)
      office.catalog(m.payload)
      const ev = EventOf(m.payload)?.event
      if (ev) Log(`tix.event  id:${ev.id}  state:${ev.state}  categories:${ev.categories.length}`)
    }
  }
  const followRequests = async (req: Reader) => {
    for (;;) {
      const m = await Next(REQ, req)
      const out = office.request(m.payload)
      // the decision and the publish happen in one turn of the event loop, so the replies go
      // out in the order the box office decided them
      if (out) await reply.publish([out])
    }
  }
  const req = new Reader(client, REQ, (o) => [o.beg, TAIL])
  await Promise.all([followCatalog(), followRequests(req)])
}

// Write RECORDS to stream NAME, one every 1/RATE seconds, and settle once the stream holds them.
async function Send(name: string, records: Uint8Array[], rate: number) {
  const client = await Connect()
  const writer: Writer = await openWriter(client, name, 'lane')
  const t0 = Date.now()
  for (let i = 0; i < records.length; i++) {
    await writer.publish([records[i]])
    const due = t0 + ((i + 1) * 1000) / rate - Date.now()
    if (due > 0 && i + 1 < records.length) await new Promise((r) => setTimeout(r, due))
  }
  await writer.sync()
}

async function Main(argv: string[]) {
  const [cmd, ...args] = argv
  const known: Record<string, string[]> = {
    serve: [],
    event: ['file', 'by'],
    state: ['event', 'state', 'archived', 'by'],
    count: ['event'],
    sim: ['event', 'nmsg', 'rate', 'client', 'category'],
  }
  if (!(cmd in known)) {
    Fail('usage: boxoffice serve | event -file:<json> [-by:ops] | state -event:<id> [-state:<s>] [-archived:Y|N] | count -event:<id> | sim -event:<id> [-nmsg:600] [-rate:60] [-client:bot] [-category:<id>]')
  }
  for (const a of args) {
    const name = /^-([a-z]+):/.exec(a)?.[1]
    if (!name || !known[cmd].includes(name)) {
      Fail(`${cmd} takes no argument ${a}`)
    }
  }
  if (cmd === 'serve') {
    await Serve()
  } else if (cmd === 'event') {
    const path = Need(args, 'file')
    let ev: Event
    try {
      ev = JSON.parse(readFileSync(path === '-' ? 0 : path, 'utf-8'))
    } catch (e) {
      Fail(`cannot read the event ${path}: ${e instanceof Error ? e.message : e}`)
    }
    const problems = Problems(ev)
    if (problems.length) Fail(`the event ${ev.id} is not valid: ${problems.join('; ')}`)
    await Send(CATALOG, [EventRecord({ by: Opt(args, 'by', 'ops'), at: Date.now(), event: ev })], 1)
    Log(`tix.event_sent  id:${ev.id}  state:${ev.state}`)
  } else if (cmd === 'state') {
    const id = Need(args, 'event')
    const stateArg = Opt(args, 'state', '') as SaleState | ''
    const archivedArg = Opt(args, 'archived', '')
    if (!stateArg && !archivedArg) Fail('state needs -state, -archived or both')
    if (stateArg && !STATES.includes(stateArg)) Fail(`-state is one of ${STATES.join(', ')}`)
    if (archivedArg && archivedArg !== 'Y' && archivedArg !== 'N') Fail('-archived is Y or N')
    const client = await Connect()
    let ev: Event | null = null
    for (const p of await All(new Reader(client, CATALOG, (o) => [o.beg, o.eof]))) {
      const m = EventOf(p)
      if (m && m.event.id === id) ev = m.event
    }
    if (!ev) Fail(`the catalog holds no event ${id}`)
    const next: Event = { ...ev, state: stateArg || ev.state, archived: archivedArg ? archivedArg === 'Y' : ev.archived }
    const problems = Problems(next)
    if (problems.length) Fail(`event ${id}: ${problems.join('; ')}`)
    await Send(CATALOG, [EventRecord({ by: Opt(args, 'by', 'ops'), at: Date.now(), event: next })], 1)
    Log(`tix.state_sent  id:${id}  state:${ev.state} -> ${next.state}  archived:${next.archived ? 'Y' : 'N'}`)
  } else if (cmd === 'count') {
    const event = Need(args, 'event')
    const client = await Connect()
    const t = Count(await All(new Reader(client, REPLY, (o) => [o.beg, o.eof])), event)
    console.log(`event: ${event}  seats sold: ${t.nsold}  sold twice: ${t.ntwice}  held: ${t.nheld}  refused: ${t.nrefused}  revenue: ${t.revenue}`)
    process.exit(t.ntwice > 0 ? 1 : 0)
  } else {
    const event = Need(args, 'event')
    const n = PosInt(args, 'nmsg', 600)
    const rate = PosInt(args, 'rate', 60)
    const client = Opt(args, 'client', 'bot')
    const category = Opt(args, 'category', '')
    const nonce0 = BigInt(Date.now()) * 1000n
    const records = Array.from({ length: n }, (_, i) =>
      BuyRecord({ nonce: nonce0 + BigInt(i), event, seat: 0, category, account: `${client}${i + 1}` }))
    await Send(REQ, records, rate)
    Log(`tix.sim_sent  event:${event}  nmsg:${n}  rate:${rate}  client:${client}`)
  }
  process.exit(0)
}

Main(process.argv.slice(2)).catch((e) => Fail(e instanceof Error ? e.message : String(e)))
