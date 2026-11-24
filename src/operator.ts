// The operator's panel beside the hall: the demo, which plays the sale step by step, and the
// console, which shows what goes over the streams as it happens.
//
// A page opened at #op=<token> signs in as the X2 user ops, which may write resets and
// crashes to the control stream (main.ts).  The demo resets the hall, sends robots for the best
// free seat from this page, crashes the box office in the middle of the sale, sends more robots
// while it is down, waits for systemd to start it again and for it to answer every waiting
// request, and counts the sale the replies record: the hall sells out, no seat twice.  Viewers
// on other pages watch the same hall and may buy seats meanwhile.  The console prints each step
// with the command that does it on the server (deploy/tix), and every reply the box office
// writes, with its position on the reply stream.

import { NSEAT, SeatLabel } from './hall'
import { type ReplyEvent, type Service } from './service'

const NRUSH = 600 // robots of the rush
const RUSH_RATE = 60 // a second
const NLATE = 600 // robots that ask while the box office is down
const LATE_RATE = 300 // a second, so that they ask within the restart's few seconds
const RUSH = 'demo-bot'
const LATE = 'demo-late'
const WAIT_MS = 40000 // how long a step waits for the box office
const MAX_LINES = 400 // console lines kept, oldest dropped first

interface Step {
  key: string
  title: string
  text: string
  run: (signal: AbortSignal) => Promise<void>
}

function Html(tag: string, cls: string, text = ''): HTMLElement {
  const ret = document.createElement(tag)
  ret.className = cls
  ret.textContent = text
  return ret
}

function Sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const t = setTimeout(done, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(t)
      done()
    }, { once: true })
  })
}

export class OperatorPanel {
  readonly #service: Service
  readonly #steps: Step[]
  readonly #items = new Map<string, HTMLElement>()
  readonly #play: HTMLButtonElement
  readonly #stop: HTMLButtonElement
  readonly #state: HTMLElement
  readonly #log: HTMLElement
  #abort: AbortController | null = null
  #answered = new Map<string, number>() // replies since the last reset, by robot group
  #crashes = 0 // crash echoes read live
  #nreply = 0 // replies to requests read live

  // Draw the panel into ROOT and follow SERVICE.
  constructor(root: HTMLElement, service: Service) {
    this.#service = service
    this.#steps = [
      {
        key: 'reset',
        title: 'Reset the hall',
        text: 'A reset on the control stream, which only the operator writes. The box office frees every seat and echoes the reset among its replies, so every open page clears.',
        run: (s) => this.#reset(s),
      },
      {
        key: 'rush',
        title: `Sales open: ${NRUSH} robots rush`,
        text: `${NRUSH} robots ask for the best free seat, ${RUSH_RATE} a second. The request stream puts every request in one order, and the box office sells each seat to the first request that names it free: the hall fills from the stage outward. Fans may buy seats meanwhile.`,
        run: (s) => this.#rush(s),
      },
      {
        key: 'crash',
        title: 'Crash the box office',
        text: 'A crash on the control stream: the box office echoes it and kills itself in the middle of the sale. The hall stops changing.',
        run: (s) => this.#crash(s),
      },
      {
        key: 'queue',
        title: `${NLATE} more robots ask while it is down`,
        text: 'No request is lost: each one waits on the request stream, in order, for the box office to return.',
        run: (s) => this.#queue(s),
      },
      {
        key: 'restart',
        title: 'Restart: it recovers and catches up',
        text: 'systemd starts the box office again. It reads its replies back to rebuild the hall, passes over the requests they answered, and answers the waiting ones in order until the hall sells out.',
        run: (s) => this.#restart(s),
      },
      {
        key: 'count',
        title: 'Count the sale',
        text: `Every reply stays on the reply stream, so anyone can count the sale again: ${NSEAT} seats sold since the reset, none of them twice.`,
        run: (s) => this.#count(s),
      },
    ]

    const demo = Html('section', 'ops-card')
    const bar = Html('div', 'ops-bar')
    bar.append(Html('h2', 'ops-title', 'Demo'))
    this.#state = Html('span', 'ops-state')
    this.#play = Html('button', 'ops-btn play', '▶ Play') as HTMLButtonElement
    this.#stop = Html('button', 'ops-btn stop', '■ Stop') as HTMLButtonElement
    this.#play.addEventListener('click', () => void this.#runAll())
    this.#stop.addEventListener('click', () => this.#abort?.abort())
    bar.append(this.#state, this.#play, this.#stop)
    const list = Html('ol', 'ops-steps')
    for (const step of this.#steps) {
      const li = Html('li', 'ops-step')
      li.append(Html('div', 'ops-step-title', step.title), Html('div', 'ops-step-text', step.text))
      this.#items.set(step.key, li)
      list.append(li)
    }
    demo.append(bar, list)

    const con = Html('section', 'ops-card ops-console')
    const cbar = Html('div', 'ops-bar')
    cbar.append(Html('h2', 'ops-title', 'Console'))
    const clear = Html('button', 'ops-btn', 'Clear') as HTMLButtonElement
    clear.addEventListener('click', () => this.#log.replaceChildren())
    cbar.append(clear)
    this.#log = Html('div', 'ops-log')
    con.append(cbar, this.#log)

    const leave = Html('a', 'ops-leave', 'Leave operator mode') as HTMLAnchorElement
    leave.href = '#'
    leave.addEventListener('click', (ev) => {
      ev.preventDefault()
      sessionStorage.removeItem('x2tix.op')
      location.reload()
    })

    root.append(demo, con, leave)
    service.onReply((ev, pos, live) => this.#reply(ev, pos, live))
    service.onChange(() => this.#render())
    this.#line('info', 'operator mode: signed in for resets and crashes on /public/tix/ctl')
    this.#render()
  }

  // Print TEXT as KIND: cmd (a command), info, ok, warn, sale, clash, reset or crash.
  #line(kind: string, text: string) {
    const row = Html('div', `ops-line ${kind}`)
    row.append(Html('span', 'ops-time', new Date().toTimeString().slice(0, 8)), document.createTextNode(text))
    const atEnd = this.#log.scrollTop + this.#log.clientHeight >= this.#log.scrollHeight - 4
    this.#log.append(row)
    while (this.#log.childElementCount > MAX_LINES) {
      this.#log.firstElementChild?.remove()
    }
    if (atEnd) {
      this.#log.scrollTop = this.#log.scrollHeight
    }
  }

  // A record of the replies, EV at POS: print each live one, and count the robots' replies.
  #reply(ev: ReplyEvent, pos: bigint, live: boolean) {
    if (!live) {
      return
    }
    if (ev.kind === 'reset') {
      this.#line('reset', `reply @${pos}  reset: the box office freed every seat`)
      this.#answered = new Map()
    } else if (ev.kind === 'crash') {
      this.#line('crash', `reply @${pos}  crash: the box office echoed the crash and killed itself`)
      this.#crashes++
    } else {
      const msg = ev.msg
      this.#nreply++
      const group = msg.client.startsWith(LATE) ? LATE : msg.client.startsWith(RUSH) ? RUSH : ''
      if (group) {
        this.#answered.set(group, (this.#answered.get(group) ?? 0) + 1)
      }
      const what = msg.ok ? `→ ${SeatLabel(msg.seat)}` : msg.want > 0 ? `✗ ${SeatLabel(msg.want)} is taken` : '✗ sold out'
      this.#line(msg.ok ? 'sale' : 'clash', `reply @${pos}  ${msg.client} ${what}`)
    }
  }

  #render() {
    const s = this.#service
    const busy = this.#abort !== null
    const ready = s.status === 'live' && s.ctlReady
    this.#play.disabled = busy || !ready
    this.#stop.disabled = !busy
    this.#state.textContent = s.ctlWhy ? s.ctlWhy : !ready ? 'connecting…' : busy ? 'playing' : 'ready'
    this.#state.className = `ops-state ${s.ctlWhy ? 'bad' : ''}`
  }

  // Play every step in order, until one fails or Stop aborts.
  async #runAll() {
    this.#abort = new AbortController()
    const signal = this.#abort.signal
    for (const li of this.#items.values()) {
      li.className = 'ops-step'
    }
    this.#render()
    this.#line('info', '▶ demo started')
    try {
      for (const step of this.#steps) {
        if (signal.aborted) {
          break
        }
        const li = this.#items.get(step.key)!
        li.className = 'ops-step active'
        await step.run(signal)
        li.className = signal.aborted ? 'ops-step' : 'ops-step done'
      }
      this.#line(signal.aborted ? 'warn' : 'info', signal.aborted ? '■ demo stopped' : '✓ demo finished')
    } catch (e) {
      this.#line('warn', `✗ ${e instanceof Error ? e.message : String(e)}`)
    }
    this.#abort = null
    this.#render()
  }

  // Wait until DONE holds, or WAIT_MS pass, or SIGNAL aborts.  Throws WHAT when the wait ran out.
  async #until(done: () => boolean, what: string, signal: AbortSignal) {
    const t0 = Date.now()
    while (!done() && !signal.aborted) {
      if (Date.now() - t0 > WAIT_MS) {
        throw new Error(`${what} after ${WAIT_MS / 1000} s; is the box office running? ssh root@<server> tix log`)
      }
      await Sleep(200, signal)
    }
  }

  // Send N robots named PREFIX, RATE a second, printing the progress each hundred.
  async #robots(n: number, rate: number, prefix: string, signal: AbortSignal) {
    this.#line('cmd', `$ tix sim -nmsg:${n} -rate:${rate} -client:${prefix}`)
    const sent = await this.#service.robots(n, rate, prefix, (i) => {
      if (i % 100 === 0 || i === n) {
        this.#line('info', `robots: ${i}/${n} requests on /public/tix/req`)
      }
    }, signal)
    if (sent < n && !signal.aborted) {
      throw new Error(`robots: only ${sent}/${n} sent`)
    }
  }

  async #reset(signal: AbortSignal) {
    this.#line('cmd', '$ tix reset')
    const nonce = await this.#service.reset()
    this.#line('info', `reset sent to /public/tix/ctl, nonce ${nonce}`)
    await this.#until(() => this.#answered.size === 0 && this.#service.owner.size === 0, 'no reset echo', signal)
    await Sleep(1000, signal)
  }

  async #rush(signal: AbortSignal) {
    await this.#robots(NRUSH, RUSH_RATE, RUSH, signal)
    await this.#until(() => (this.#answered.get(RUSH) ?? 0) >= NRUSH, `${this.#answered.get(RUSH) ?? 0}/${NRUSH} robots answered`, signal)
  }

  async #crash(signal: AbortSignal) {
    const before = this.#crashes
    this.#line('cmd', '$ tix crash')
    const nonce = await this.#service.crash()
    this.#line('info', `crash sent to /public/tix/ctl, nonce ${nonce}`)
    await this.#until(() => this.#crashes > before, 'no crash echo', signal)
    // a box office that died answers nothing; one that did not keeps answering the rush's tail
    // or a fan.  Send a probe request and require that no reply comes for a while.
    const seen = this.#nreply
    this.#service.buy(0)
    await Sleep(1500, signal)
    if (this.#nreply > seen) {
      throw new Error('the box office answered after the crash: it did not go down')
    }
    this.#line('crash', 'the box office is down: no reply comes, and the hall stops changing')
  }

  async #queue(signal: AbortSignal) {
    await this.#robots(NLATE, LATE_RATE, LATE, signal)
    const answered = this.#answered.get(LATE) ?? 0
    this.#line('info', answered === 0
      ? `${NLATE} requests wait on /public/tix/req; no reply yet: the box office is down`
      : `${answered}/${NLATE} answered already: the box office came back while they were sent`)
  }

  async #restart(signal: AbortSignal) {
    this.#line('cmd', '# systemd starts x2-tix again (Restart=always)')
    await this.#until(() => (this.#answered.get(LATE) ?? 0) > 0, 'the box office did not come back', signal)
    this.#line('ok', 'the box office is back: it rebuilt the hall from its replies and answers the waiting requests')
    await this.#until(() => (this.#answered.get(LATE) ?? 0) >= NLATE, `${this.#answered.get(LATE) ?? 0}/${NLATE} waiting requests answered`, signal)
    this.#line('info', `all ${NLATE} waiting requests answered`)
  }

  async #count(signal: AbortSignal) {
    await Sleep(500, signal)
    this.#line('cmd', '$ tix count')
    const s = this.#service
    this.#line(s.ndouble > 0 ? 'warn' : 'ok', `seats sold: ${s.owner.size}  sold twice: ${s.ndouble}  refused: ${s.nrefused}`)
  }
}
