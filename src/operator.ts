// The operator's panel beside the hall: the demo, which plays the sale step by step, and the
// console, which shows what goes over the streams as it happens.
//
// A page opened at #op=<token> signs in as the X2 user ops, which may write resets to the
// control stream (main.ts).  The demo then resets the hall, sends robots for the best free seat
// from this page, waits for their replies, and counts the sale the replies record.  Viewers on
// other pages watch the same hall and may buy seats while the robots rush.  The console prints
// each step with the command that does it on the server (deploy/tix), and every reply the box
// office writes, with its position on the reply stream.

import { SeatLabel } from './hall'
import { type Service } from './service'
import { type ReplyMsg } from './tixmsg'

const NROBOT = 600
const RATE = 60 // robots a second
const SETTLE_MS = 20000 // how long the count waits for the robots' replies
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
  #robotReplies = 0 // replies to this demo's robots since its reset

  // Draw the panel into ROOT and follow SERVICE.
  constructor(root: HTMLElement, service: Service) {
    this.#service = service
    this.#steps = [
      {
        key: 'reset',
        title: 'Reset the hall',
        text: 'A reset on the control stream, which the operator alone writes. The box office frees every seat and echoes the reset among its replies, so every open page clears.',
        run: (s) => this.#reset(s),
      },
      {
        key: 'rush',
        title: `Sales open: ${NROBOT} robots rush`,
        text: `${NROBOT} robots ask for the best free seat, ${RATE} a second. The request stream puts every request in one order, and the box office sells each seat to the first request that names it free: the hall fills from the stage outward. Fans may buy seats meanwhile.`,
        run: (s) => this.#rush(s),
      },
      {
        key: 'count',
        title: 'Count the sale',
        text: 'Every reply stays on the reply stream, so anyone can count the sale again: the seats sold since the reset, and how many of them a reply sold twice.',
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
    service.onReply((msg, pos, live) => this.#reply(msg, pos, live))
    service.onChange(() => this.#render())
    this.#line('info', `operator mode: signed in for resets on /public/tix/ctl`)
    this.#render()
  }

  // Print LINE as KIND: cmd (a command), info, ok, warn, sale, clash or reset.
  #line(kind: string, text: string) {
    const row = Html('div', `ops-line ${kind}`)
    const t = new Date()
    row.append(Html('span', 'ops-time', t.toTimeString().slice(0, 8)), document.createTextNode(text))
    const atEnd = this.#log.scrollTop + this.#log.clientHeight >= this.#log.scrollHeight - 4
    this.#log.append(row)
    while (this.#log.childElementCount > MAX_LINES) {
      this.#log.firstElementChild?.remove()
    }
    if (atEnd) {
      this.#log.scrollTop = this.#log.scrollHeight
    }
  }

  // A record of the replies: print each live one, and count the replies to this demo's robots.
  #reply(msg: ReplyMsg | null, pos: bigint, live: boolean) {
    if (!live) {
      return
    }
    if (msg === null) {
      this.#line('reset', `reply @${pos}  reset: the box office freed every seat`)
      this.#robotReplies = 0
    } else {
      if (msg.client.startsWith('demo-bot')) {
        this.#robotReplies++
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

  async #reset(signal: AbortSignal) {
    this.#line('cmd', '$ tix reset')
    const nonce = await this.#service.reset()
    this.#line('info', `reset sent to /public/tix/ctl, nonce ${nonce}`)
    this.#robotReplies = 0
    await Sleep(1500, signal)
  }

  async #rush(signal: AbortSignal) {
    this.#line('cmd', `$ tix sim -nmsg:${NROBOT} -rate:${RATE} -client:demo-bot`)
    const n = await this.#service.robots(NROBOT, RATE, 'demo-bot', (i) => {
      if (i % 100 === 0 || i === NROBOT) {
        this.#line('info', `robots: ${i}/${NROBOT} requests on /public/tix/req`)
      }
    }, signal)
    if (n < NROBOT) {
      this.#line('warn', `robots: stopped after ${n}`)
    }
  }

  async #count(signal: AbortSignal) {
    const t0 = Date.now()
    while (this.#robotReplies < NROBOT && Date.now() - t0 < SETTLE_MS && !signal.aborted) {
      await Sleep(250, signal)
    }
    if (this.#robotReplies < NROBOT && !signal.aborted) {
      this.#line('warn', `count: ${this.#robotReplies}/${NROBOT} robots answered after ${SETTLE_MS / 1000} s; is the box office running?`)
    }
    this.#line('cmd', '$ tix count')
    const s = this.#service
    this.#line(s.ndouble > 0 ? 'warn' : 'ok', `seats sold: ${s.owner.size}  sold twice: ${s.ndouble}  refused: ${s.nrefused}`)
  }
}
