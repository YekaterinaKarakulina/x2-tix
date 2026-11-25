// Walk an operator and a buyer through the admin page in headless Chrome, over the DevTools
// protocol, against a live server, and check each step by what the pages show.
//
//   ADMIN_URL=$(ssh root@<server> tix adminlink) node scripts/admin-e2e.mjs [shots dir]
//
// 1. The admin page signs in (#op=<token>&by=e2e) and goes live.
// 2. + New event, a title and an id test-<time>, Create event: the event appears in the list,
//    a draft, with the template's categories over the 1000 seats.
// 3. Open sale (the confirm is accepted): the badge says On sale.
// 4. The buyers' page of the event buys the best free seat: Floor, row 1, at the VIP price.
// 5. The dashboard counts 1 of 1000 sold and the revenue of that seat.
// 6. Pause, then Close sale: the journal lists four versions by e2e.
// It writes screenshots of the dashboard and the editor to the shots dir when one is given, and
// exits 1 on the first step that fails.  The event stays in the catalog, closed.

import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const admin = process.env.ADMIN_URL
const shots = process.argv[2] ?? ''
if (!admin || !/#op=/.test(admin)) {
  console.error('admin-e2e: set ADMIN_URL to the link tix adminlink prints')
  process.exit(1)
}
const base = admin.replace(/\/admin\/#op=.*$/, '/')
const id = `test-${Date.now().toString(36)}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const port = 9300 + Math.floor(Math.random() * 500)
const chrome = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(path.join(tmpdir(), 'x2tix-e2e-'))}`, '--window-size=1500,1000', 'about:blank'],
  { stdio: 'ignore' })
const fail = (why) => {
  console.error(`admin-e2e: FAIL: ${why}`)
  chrome.kill()
  process.exit(1)
}

let target = null
for (let i = 0; i < 50 && !target; i++) {
  await sleep(200)
  try {
    target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page')
  } catch {}
}
if (!target) fail('chrome did not start')
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((r) => ws.addEventListener('open', r, { once: true }))
let seq = 0
const pending = new Map()
const send = (method, params = {}) => new Promise((r) => {
  const id = ++seq
  pending.set(id, r)
  ws.send(JSON.stringify({ id, method, params }))
})
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
  } else if (msg.method === 'Page.javascriptDialogOpening') {
    send('Page.handleJavaScriptDialog', { accept: true })
  }
})
const js = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails) fail(`page error in ${expr.slice(0, 60)}: ${r.result.exceptionDetails.text}`)
  return r.result?.result?.value
}
// Wait up to MS for EXPR to be true in the page, else fail with WHAT.
const until = async (expr, what, ms = 20000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(200)) {
    if (await js(expr)) return
  }
  fail(`${what} (waited ${ms / 1000} s for ${expr})`)
}
// Click the button whose text starts with TEXT.
const click = (text) => js(`(() => { const b = [...document.querySelectorAll('button, li, a')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(text)})); if (!b) return false; b.click(); return true })()`)
// Set the input under the field labelled LABEL to VALUE.
const fill = (label, value) => js(`(() => { const f = [...document.querySelectorAll('label.field')].find((l) => l.querySelector('span').textContent === ${JSON.stringify(label)}); const i = f && f.querySelector('input'); if (!i) return false; i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
const shot = async (name) => {
  if (!shots) return
  const r = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(shots, name), Buffer.from(r.result.data, 'base64'))
}
const step = (n, text) => console.log(`admin-e2e: ${n}. ${text}`)

await send('Page.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1000, deviceScaleFactor: 2, mobile: false })
await send('Page.navigate', { url: admin.replace(/#op=([^&]+)$/, '#op=$1&by=e2e') })
await until(`document.querySelector('.status')?.textContent === 'live'`, 'the admin page did not go live')
step(1, 'the admin page is live')

if (!(await click('+ New event'))) fail('no + New event button')
await until(`!!document.querySelector('.editor')`, 'the editor did not open')
if (!(await fill('Title', `E2E check ${id}`)) || !(await fill('Id (in the address)', id))) fail('the title or id field is missing')
await shot('admin-editor.png')
if (!(await click('Create event'))) fail('no Create event button')
await until(`[...document.querySelectorAll('.events li')].some((li) => li.textContent.includes(${JSON.stringify(id)}) || li.textContent.includes('E2E check ${id}'))`, 'the event did not appear in the list')
if (!(await click(`E2E check ${id}`))) fail('the event in the list did not take a click')
await until(`document.querySelector('.ev-head .badge')?.textContent === 'Draft'`, 'the new event is not a draft')
step(2, `created ${id}, a draft`)

if (!(await click('▶ Open sale'))) fail('no Open sale button')
await until(`document.querySelector('.ev-head .badge')?.textContent === 'On sale'`, 'the sale did not open')
step(3, 'the sale is open')

await send('Page.navigate', { url: `${base}?event=${id}` })
await until(`document.querySelector('.status')?.textContent === 'live' && document.querySelector('.artist')?.textContent === 'E2E check ${id}'`, 'the buyers’ page did not show the event')
await js(`document.querySelector('.best').click()`)
await until(`/Yours: Floor, row 1, seat 1, 180 EUR/.test(document.querySelector('.result')?.textContent ?? '')`, 'the buyer did not get Floor, row 1, seat 1 at 180 EUR')
step(4, 'the buyer bought Floor, row 1, seat 1 for 180 EUR')

await send('Page.navigate', { url: `${base}admin/` })
await until(`document.querySelector('.status')?.textContent === 'live'`, 'the admin page did not come back live')
await until(`[...document.querySelectorAll('.events li')].some((li) => li.textContent.startsWith('E2E check ${id}'))`, 'the event is not in the list')
if (!(await click(`E2E check ${id}`))) fail('the event in the list did not take a click')
const sold = `[...document.querySelectorAll('.card')].some((c) => c.textContent.startsWith('Sold1 / 1000'))`
for (const t0 = Date.now(); !(await js(sold)); await sleep(500)) {
  if (Date.now() - t0 > 40000) {
    const seen = await js(`JSON.stringify({ stats: [...window.admin.stats].map(([k, v]) => [k, v.length, v.at(-1)?.sold]), status: window.admin.status, cards: [...document.querySelectorAll('.card')].map((c) => c.textContent) })`)
    fail(`the dashboard does not count 1 of 1000 sold; the page holds ${seen}`)
  }
}
await until(`[...document.querySelectorAll('.card')].some((c) => c.textContent.startsWith('Revenue180 EUR'))`, 'the dashboard does not count 180 EUR')
await shot('admin-dashboard.png')
step(5, 'the dashboard counts 1 of 1000 sold, 180 EUR')

if (!(await click('⏸ Pause'))) fail('no Pause button')
await until(`document.querySelector('.ev-head .badge')?.textContent === 'Paused'`, 'the sale did not pause')
if (!(await click('■ Close sale'))) fail('no Close sale button')
await until(`document.querySelector('.ev-head .badge')?.textContent === 'Closed'`, 'the sale did not close')
if (!(await click('Journal'))) fail('no Journal tab')
await until(`document.querySelectorAll('.journal tr').length === 5 && [...document.querySelectorAll('.journal tr')].slice(1).every((r) => r.children[1].textContent === 'e2e')`, 'the journal does not list four versions by e2e')
step(6, 'paused, closed; the journal lists four versions by e2e')

console.log('admin-e2e: PASS')
ws.close()
chrome.kill()
process.exit(0)
