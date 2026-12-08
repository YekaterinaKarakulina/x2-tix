// The X2 connection of the box office and the front: the log lines, the token, the sign-in,
// and the reads.  Both are clients of X2 under users of their own (tix, front), and both end on
// a lost connection, so that systemd starts them again from a recovery.

import { readFileSync } from 'node:fs'
import { Client, EndText, Reader, type ClientEvent } from '../src/x2'

export function Log(line: string) {
  console.log(`${new Date().toISOString()} ${line}`)
}

export function Fail(why: string): never {
  console.error(`${new Date().toISOString()} tix.fail  ${why}`)
  process.exit(1)
}

export function Token(): string {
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
export function Connect(): Promise<Client> {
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
export async function All(reader: Reader): Promise<Uint8Array[]> {
  const ret: Uint8Array[] = []
  for (let m = await reader.next(); m !== null; m = await reader.next()) {
    ret.push(m.payload)
  }
  return ret
}

// The next record of READER, which follows a tail and so never ends: an end is a failure.
export async function Next(name: string, reader: Reader) {
  const m = await reader.next()
  if (m === null) Fail(`the read of ${name} ended`)
  return m
}
