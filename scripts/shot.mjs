// Screenshot the hall page in headless Chrome after it connects, over the DevTools protocol.
//
//   node scripts/shot.mjs <url> <out.png> <width> <height> [wait-ms] [click] [after-ms]
//
// It waits until the page's status leaves "connecting", then wait-ms more (default 3000),
// clicks when asked, waits after-ms (default 2000), and writes the PNG.  CLICK is x,y, or
// sel:<css selector> to click that element.  A URL of env:<NAME> reads the URL from that
// environment variable, so a link that holds a token stays off the command line.  It exits 1
// when the page never connects within 30 s, or the selector matches no element.

import { spawn } from 'node:child_process'
import { writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const [urlArg, out, w, h, waitArg, clickArg, afterArg] = process.argv.slice(2)
const url = urlArg?.startsWith('env:') ? process.env[urlArg.slice(4)] : urlArg
if (!url || !out || !w || !h) {
  console.error('usage: node scripts/shot.mjs <url> <out.png> <width> <height> [wait-ms] [x,y]')
  process.exit(1)
}
const port = 9300 + Math.floor(Math.random() * 500)
const profile = mkdtempSync(path.join(tmpdir(), 'x2tix-chrome-'))
const chrome = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, `--window-size=${w},${h}`, 'about:blank'],
  { stdio: 'ignore' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let target = null
for (let i = 0; i < 50 && !target; i++) {
  await sleep(200)
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
    target = list.find((t) => t.type === 'page')
  } catch {}
}
if (!target) { chrome.kill(); console.error('shot: chrome did not start'); process.exit(1) }

const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((r) => ws.addEventListener('open', r, { once: true }))
let seq = 0
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
})
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })) })
const evaluate = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true })).result?.result?.value

const mobile = Number(w) < 600
await send('Emulation.setDeviceMetricsOverride', { width: Number(w), height: Number(h), deviceScaleFactor: 2, mobile })
await send('Page.enable')
await send('Page.navigate', { url })
let status = ''
for (let i = 0; i < 150; i++) {
  await sleep(200)
  status = (await evaluate(`[...document.querySelectorAll('*')].filter(e => e.children.length === 0).map(e => e.textContent.trim()).find(t => /^(connecting|waiting|live|offline|failed)(:|$)|^no reply yet/.test(t)) ?? ''`)) ?? ''
  if (status && !/^connecting/i.test(status)) break
}
if (!status || /^connecting/i.test(status)) {
  console.error(`shot: the page did not connect in 30 s (status: ${status || 'none'})`)
  chrome.kill(); process.exit(1)
}
await sleep(Number(waitArg ?? 3000))
if (clickArg?.startsWith('sel:')) {
  const ok = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(clickArg.slice(4))}); if (!e) return false; e.click(); return true })()`)
  if (!ok) { console.error(`shot: no element matches ${clickArg.slice(4)}`); chrome.kill(); process.exit(1) }
  await sleep(Number(afterArg ?? 2000))
} else if (clickArg) {
  const [x, y] = clickArg.split(',').map(Number)
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
  }
  await sleep(Number(afterArg ?? 2000))
}
const shot = await send('Page.captureScreenshot', { format: 'png' })
writeFileSync(out, Buffer.from(shot.result.data, 'base64'))
console.log(`shot: ${out}  status:${status}`)
ws.close(); chrome.kill()
