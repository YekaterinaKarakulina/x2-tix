// The admin page's view of the sale: the catalog, the box office's counts, and the operator's
// writes to the catalog.
//
// The page signs in as the X2 user ops, who alone writes /public/tix/catalog.  It follows the
// catalog from its first record, and keeps every version of each event, for the journal, and
// the latest, for the editor.  It follows /public/tix/stats, and keeps each event's counts as
// they arrive, for the dashboard.  save() writes a version of an event after Problems
// (model.ts) finds nothing wrong with it; the box office takes it, and the page sees it come
// back on the catalog.

import { Client, EndText, FetchFlags, MessagesOf, openWriter, readStream, ReopenedError, TAIL, type ClientEvent, type StreamRead, type Writer } from '../x2'
import { EventOf, EventRecord, StatsOf, type EventMsg, type StatsMsg } from '../tixmsg'
import { Problems, type Event } from '../model'

const CATALOG = '/public/tix/catalog'
const STATS = '/public/tix/stats'
const RETRY_MS = 3000
const MAX_STATS = 3600 // counts kept per event: an hour at one a second
const STATS_TAIL = 5000n // the stats records read at the start, the newest; the stream grows each second

export type AdminStatus = 'connecting' | 'waiting' | 'live' | 'offline' | 'failed'

export class AdminService {
  readonly client: Client
  readonly operator: string // the name the journal records for this page's writes
  status: AdminStatus = 'connecting'
  why = ''
  versions = new Map<string, EventMsg[]>() // every version of each event, oldest first
  stats = new Map<string, StatsMsg[]>() // the counts of each event, oldest first
  #writer: Writer | null = null
  #reads: { read: StreamRead; take: (payload: Uint8Array) => void }[] = []
  #joining = false
  #listeners: Array<() => void> = []

  // Sign in to the gateway GW with TOKEN, and write under the name OPERATOR.
  constructor(gw: string, token: string, operator: string) {
    this.operator = operator
    this.client = new Client({ gw, hb: true, token })
    this.client.on((ev) => this.#event(ev))
  }

  // The latest version of every event, newest date last.
  events(): Event[] {
    return [...this.versions.values()].map((v) => v[v.length - 1].event).sort((a, b) => a.date.localeCompare(b.date))
  }

  // The latest version of event ID, or null.
  event(id: string): Event | null {
    const v = this.versions.get(id)
    return v ? v[v.length - 1].event : null
  }

  // The latest counts of event ID, or null before the box office wrote any.
  latest(id: string): StatsMsg | null {
    const s = this.stats.get(id)
    return s && s.length ? s[s.length - 1] : null
  }

  onChange(fn: () => void): () => void {
    this.#listeners = [...this.#listeners, fn]
    return () => {
      this.#listeners = this.#listeners.filter((l) => l !== fn)
    }
  }

  start() {
    this.client.start()
  }

  // Write EV as the event's next version.  Rejects with what Problems finds wrong with it, or
  // when the page cannot write the catalog.
  async save(ev: Event): Promise<void> {
    const problems = Problems(ev)
    if (problems.length) {
      throw new Error(problems.join('; '))
    }
    if (!this.#writer) {
      throw new Error(this.why || 'the catalog is not open for writing')
    }
    const record = EventRecord({ by: this.operator, at: Date.now(), event: ev })
    try {
      await this.#writer.publish([record])
    } catch (e) {
      if (!(e instanceof ReopenedError)) throw e
      await this.#writer.publish([record])
    }
  }

  #event(ev: ClientEvent) {
    if (ev.kind === 'authok' && !this.#joining && !this.#writer) {
      this.#joining = true
      this.#tryJoin()
    } else if (ev.kind === 'authok' && this.status === 'offline') {
      this.status = 'live'
      this.#notify()
    } else if (ev.kind === 'records') {
      for (const { read, take } of this.#reads) {
        for (const [sid, rid] of read.fetches) {
          if (rid === ev.rid) {
            for (const m of MessagesOf(ev, sid)) take(m.payload)
            this.#notify()
          }
        }
      }
    } else if (ev.kind === 'disconnected' && this.status === 'live') {
      this.status = 'offline'
      this.#notify()
    } else if (ev.kind === 'ended') {
      this.#fail(EndText(ev.reason, ev.error))
    }
  }

  #tryJoin() {
    this.#join().catch((e) => {
      if (this.status !== 'failed') {
        this.status = 'waiting'
        this.why = String(e instanceof Error ? e.message : e)
        this.#notify()
        setTimeout(() => this.#tryJoin(), RETRY_MS)
      }
    })
  }

  // Follow stream NAME from its first record, or from its last LAST records when LAST is set.
  #follow(name: string, take: (payload: Uint8Array) => void, last = 0n) {
    const from = (o: { beg: bigint; eof: bigint }) => (last > 0n && o.eof - last > o.beg ? o.eof - last : o.beg)
    const read = readStream(this.client, name, (o) => [from(o), TAIL], new FetchFlags(),
      (ref) => this.#fail(`the client refused the read of ${name}, why ${ref.why}`))
    this.#reads.push({ read, take })
  }

  // Open the catalog for writing, which only ops may, and follow the catalog and the stats.
  async #join() {
    this.#writer = await openWriter(this.client, CATALOG, 'lane')
    this.#follow(CATALOG, (p) => {
      const m = EventOf(p)
      if (m) {
        const v = this.versions.get(m.event.id) ?? []
        v.push(m)
        this.versions.set(m.event.id, v)
      }
    })
    this.#follow(STATS, (p) => {
      const m = StatsOf(p)
      if (m) {
        const s = this.stats.get(m.event) ?? []
        s.push(m)
        if (s.length > MAX_STATS) s.shift()
        this.stats.set(m.event, s)
      }
    }, STATS_TAIL)
    if (this.status !== 'failed') {
      this.status = 'live'
      this.why = ''
      this.#notify()
    }
  }

  #fail(why: string) {
    if (this.status !== 'failed') {
      this.status = 'failed'
      this.why = why
      this.#notify()
    }
  }

  #notify() {
    for (const fn of this.#listeners) fn()
  }
}
