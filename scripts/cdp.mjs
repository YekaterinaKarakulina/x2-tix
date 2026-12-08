// Drive headless Chrome over the DevTools protocol, for the end-to-end walks (admin-e2e.mjs,
// buyer-e2e.mjs): start it, run JavaScript in the page, wait for a condition, click by text,
// fill a field, take a screenshot.  fail() kills Chrome and exits 1 with the step's reason;
// every wait has a time limit.

import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Start Chrome with a window of W by H, and settle with the page's handle.  NAME prefixes the
// failure lines.
export async function Browser(name, w = 1500, h = 1000) {
  const port = 9300 + Math.floor(Math.random() * 500)
  const chrome = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(path.join(tmpdir(), 'x2tix-e2e-'))}`, `--window-size=${w},${h}`, 'about:blank'],
    { stdio: 'ignore' })
  const fail = (why) => {
    console.error(`${name}: FAIL: ${why}`)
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
  await send('Page.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: w < 600 })
  const js = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
    if (r.result?.exceptionDetails) fail(`page error in ${expr.slice(0, 80)}: ${r.result.exceptionDetails.text}`)
    return r.result?.result?.value
  }
  return {
    send,
    js,
    fail,
    navigate: (url) => send('Page.navigate', { url }),
    // wait up to MS for EXPR to be true in the page, else fail with WHAT
    until: async (expr, what, ms = 20000) => {
      for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(200)) {
        if (await js(expr)) return
      }
      fail(`${what} (waited ${ms / 1000} s for ${expr})`)
    },
    // click the button, link or list item whose text starts with TEXT; false when none does
    click: (text) => js(`(() => { const b = [...document.querySelectorAll('button, li, a')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(text)})); if (!b) return false; b.click(); return true })()`),
    // set the input under the field labelled LABEL to VALUE; false when there is none
    fill: (label, value) => js(`(() => { const f = [...document.querySelectorAll('label.field')].find((l) => l.querySelector('span').textContent === ${JSON.stringify(label)}); const i = f && f.querySelector('input'); if (!i) return false; i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`),
    // write a screenshot to FILE when DIR is set, making DIR when it is missing
    shot: async (dir, file) => {
      if (!dir) return
      const r = await send('Page.captureScreenshot', { format: 'png' })
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, file), Buffer.from(r.result.data, 'base64'))
    },
    close: () => {
      ws.close()
      chrome.kill()
    },
  }
}
