// The x2-tix box office and its operator tools, on the X2 TypeScript client.
//
//   boxoffice serve                                   run the box office (hall.ts) until it fails
//   boxoffice reset [-client:ops]                     open a new sale: write a reset to the control stream
//   boxoffice sim [-nmsg:600] [-rate:60] [-client:bot]  send robots for the best free seat
//   boxoffice count                                   count the sale since the last reset from the
//                                                     replies; exit 1 when a seat sold twice
//   boxoffice crash [-client:ops]                     crash the box office for the demo: it echoes the
//                                                     crash, then kills itself, and systemd restarts it
//
// X2GW names the gateway (ws://127.0.0.1:3000/.well-known/x2, the X2 console's relay on the
// server).  The token comes from the file X2TOKEN_FILE names (/etc/x2-tix/token), and the box
// office's X2 user must write the reply stream, which anon reads alone.
//
// serve reads the reply stream to its eof, then follows the request and control streams from
// their start and answers each input hall.ts decides live.  It exits nonzero on any failure,
// a lost connection among them, and its supervisor (systemd) starts it again; the restart
// recovers from the reply stream, so a failure at any point sells no seat twice.

import { readFileSync } from 'node:fs'
import { Client, TAIL, type ClientEvent } from '../vendor/x2sdk/lib_x2cli/client'
import { Reader } from '../vendor/x2sdk/lib_x2cli/reader'
import { openWriter, type Writer } from '../vendor/x2sdk/lib_x2cli/writer'
import { BoxOffice, Count, NSEAT, Replay } from './hall'
import { CrashOf, CrashRecord, ReqRecord, ResetRecord } from '../src/tixmsg'

const REQ = '/public/tix/req'
const CTL = '/public/tix/ctl'
const REPLY = '/public/tix/reply'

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
        Fail(`the client ended, reason ${ev.reason}${in_ ? '' : ` before it signed in to ${gw}`}`)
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

// Answer each record READER brings with TAKE, writing what it returns to WRITER.  The
// decision and the publish happen in one turn of the event loop, so the replies go out in the
// order the box office decided them.  A read of the tail never ends, so an end is a failure.
// It logs each reset, and the sold count as it reaches each hundred and the full hall.  On a
// crash it waits until the stream holds the echo, so the restart passes over the crash, and
// then dies by SIGKILL, as a crash does: no handler runs.
async function Follow(name: string, reader: Reader, take: (p: Uint8Array) => Uint8Array | null, writer: Writer, office: BoxOffice) {
  for (;;) {
    const m = await reader.next()
    if (m === null) {
      Fail(`the read of ${name} ended`)
    }
    const before = office.hall.nsold
    const out = take(m.payload)
    if (out) {
      await writer.publish([out])
      const sold = office.hall.nsold
      if (CrashOf(out)) {
        await writer.sync()
        Log(`tix.crash  pos:${m.pos}  comment:"the operator crashed the box office; systemd starts it again"`)
        process.kill(process.pid, 'SIGKILL')
        // a process the kernel shields from its own SIGKILL (the first of a pid namespace, where
        // the unit's --init keeps node from running) gets here, and still ends at once
        process.exit(137)
      } else if (name === CTL) {
        Log(`tix.reset  pos:${m.pos}`)
      } else if (sold !== before && (sold % 100 === 0 || sold === office.hall.nseat)) {
        Log(`tix.sold  nsold:${sold}`)
      }
    }
  }
}

async function Serve() {
  const client = await Connect()
  const reply = await openWriter(client, REPLY, 'lane')
  const eof = reply.next
  const log = Replay(await All(new Reader(client, REPLY, (o) => [o.beg, eof])), NSEAT)
  const office = new BoxOffice(log)
  Log(`tix.resume  replies:${eof}  answered:${log.answered.length}  resets:${log.nreset}  nsold:${log.hall.nsold}`)
  const req = new Reader(client, REQ, (o) => [o.beg, TAIL])
  const ctl = new Reader(client, CTL, (o) => [o.beg, TAIL])
  await Promise.all([
    Follow(REQ, req, (p) => office.request(p), reply, office),
    Follow(CTL, ctl, (p) => office.control(p), reply, office),
  ])
}

// Write RECORDS to stream NAME, one every 1/RATE seconds, and settle once the stream holds them.
async function Send(name: string, records: Uint8Array[], rate: number) {
  const client = await Connect()
  const writer = await openWriter(client, name, 'lane')
  for (let i = 0; i < records.length; i++) {
    await writer.publish([records[i]])
    if (i + 1 < records.length) {
      await new Promise((r) => setTimeout(r, 1000 / rate))
    }
  }
  await writer.sync()
}

async function Main(argv: string[]) {
  const [cmd, ...args] = argv
  const known: Record<string, string[]> = { serve: [], reset: ['client'], sim: ['nmsg', 'rate', 'client'], count: [], crash: ['client'] }
  if (!(cmd in known)) {
    Fail(`usage: boxoffice serve | reset [-client:ops] | sim [-nmsg:600] [-rate:60] [-client:bot] | count | crash [-client:ops]`)
  }
  for (const a of args) {
    const name = /^-([a-z]+):/.exec(a)?.[1]
    if (!name || !known[cmd].includes(name)) {
      Fail(`${cmd} takes no argument ${a}`)
    }
  }
  if (cmd === 'serve') {
    await Serve()
  } else if (cmd === 'count') {
    const client = await Connect()
    const t = Count(await All(new Reader(client, REPLY, (o) => [o.beg, o.eof])))
    console.log(`seats sold: ${t.nsold}  sold twice: ${t.ntwice}  refused: ${t.nrefused}  resets: ${t.nreset}`)
    process.exit(t.ntwice > 0 ? 1 : 0)
  } else if (cmd === 'crash') {
    const client = Opt(args, 'client', 'ops')
    const nonce = BigInt(Date.now())
    await Send(CTL, [CrashRecord({ nonce, client })], 1)
    Log(`tix.crash_sent  nonce:${nonce}  client:${client}`)
  } else if (cmd === 'reset') {
    const client = Opt(args, 'client', 'ops')
    const nonce = BigInt(Date.now())
    await Send(CTL, [ResetRecord({ nonce, client })], 1)
    Log(`tix.reset_sent  nonce:${nonce}  client:${client}`)
  } else {
    const n = PosInt(args, 'nmsg', 600)
    const rate = PosInt(args, 'rate', 60)
    const client = Opt(args, 'client', 'bot')
    const records = Array.from({ length: n }, (_, i) => ReqRecord({ nonce: BigInt(i + 1), seat: 0, client: `${client}${i + 1}` }))
    await Send(REQ, records, rate)
    Log(`tix.sim_sent  nmsg:${n}  rate:${rate}  client:${client}`)
  }
  process.exit(0)
}

Main(process.argv.slice(2)).catch((e) => Fail(e instanceof Error ? e.message : String(e)))
