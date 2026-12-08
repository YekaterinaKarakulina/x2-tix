// Walk an operator and a buyer through the admin page in headless Chrome, over the DevTools
// protocol, against a live server, and check each step by what the pages show.
//
//   ADMIN_URL=$(ssh root@<server> tix adminlink) node scripts/admin-e2e.mjs [shots dir]
//
// 1. The admin page signs in (#op=<token>&by=e2e) and goes live.
// 2. + New event, a title and an id test-<time>, the Theatre preset (978 seats: Stalls, Circle,
//    Balcony), Create event: the event appears in the list, a draft.
// 3. Open sale (the confirm is accepted): the badge says On sale.
// 4. The buyers' page draws the theatre; the buyer reserves the best free seat, Stalls, row 1, at
//    180, and pays it (demo).
// 5. The dashboard counts 1 of 978 sold and the revenue of that seat.
// 6. Pause, then Close sale: the journal lists four versions by e2e.
// 7. Archive: a fresh admin page lists the event no more, and its archive does.
// It writes screenshots of the dashboard and the editor to the shots dir when one is given, and
// exits 1 on the first step that fails.  The event stays in the catalog, closed and archived.

import { Browser } from './cdp.mjs'

const admin = process.env.ADMIN_URL
const shots = process.argv[2] ?? ''
if (!admin || !/#op=/.test(admin)) {
  console.error('admin-e2e: set ADMIN_URL to the link tix adminlink prints')
  process.exit(1)
}
const base = admin.replace(/\/admin\/#op=.*$/, '/')
const id = `test-${Date.now().toString(36)}`
const { send, js, until, click, fill, fail, navigate, close, shot: shotTo } = await Browser('admin-e2e')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const shot = (name) => shotTo(shots, name)
const step = (n, text) => console.log(`admin-e2e: ${n}. ${text}`)

await navigate(admin.replace(/#op=([^&]+)$/, '#op=$1&by=e2e'))
await until(`document.querySelector('.status')?.textContent === 'live'`, 'the admin page did not go live')
step(1, 'the admin page is live')

if (!(await click('+ New event'))) fail('no + New event button')
await until(`!!document.querySelector('.editor')`, 'the editor did not open')
if (!(await fill('Title', `E2E check ${id}`)) || !(await fill('Id (in the address)', id))) fail('the title or id field is missing')
const preset = await js(`(() => { const s = [...document.querySelectorAll('select')].find((x) => x.options[0]?.text === 'Start from…'); if (!s) return false; s.value = 'p:theatre'; s.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
if (!preset) fail('the editor offers no layout to start from')
await until(`document.querySelector('.panel h3')?.textContent === 'Hall layout: 978 seats'`, 'the Theatre preset did not give 978 seats')
await shot('admin-editor.png')
if (!(await click('Create event'))) fail('no Create event button')
await until(`[...document.querySelectorAll('.events li')].some((li) => li.textContent.includes(${JSON.stringify(id)}) || li.textContent.includes('E2E check ${id}'))`, 'the event did not appear in the list')
if (!(await click(`E2E check ${id}`))) fail('the event in the list did not take a click')
await until(`document.querySelector('.ev-head .badge')?.textContent === 'Draft'`, 'the new event is not a draft')
step(2, `created ${id}, a draft in the Theatre layout`)

if (!(await click('▶ Open sale'))) fail('no Open sale button')
await until(`document.querySelector('.ev-head .badge')?.textContent === 'On sale'`, 'the sale did not open')
step(3, 'the sale is open')

await navigate(`${base}?event=${id}`)
await until(`document.querySelector('.status')?.textContent === 'live' && document.querySelector('.artist')?.textContent === 'E2E check ${id}'`, 'the buyers’ page did not show the event')
await until(`[...document.querySelectorAll('.cat-row')].some((r) => r.textContent.startsWith('VIP') && !r.querySelector('button').disabled)`, 'the buyers\u2019 page shows no VIP seats to buy')
await until(`document.querySelectorAll('circle.seat').length === 978`, 'the buyers\u2019 page does not draw the 978 seats of the theatre')
await js(`(() => { const e = document.querySelector('input.email'); e.value = 'e2e@example.com'; e.dispatchEvent(new Event('input', { bubbles: true })) })()`)
await js(`[...document.querySelectorAll('.cat-row')].find((r) => r.textContent.startsWith('VIP')).querySelector('button').click()`)
await until(`document.querySelector('.side').textContent.includes('Stalls, row 1, seat 1') && !![...document.querySelectorAll('.side button')].find((b) => b.textContent === 'Pay 180 EUR (demo)')`, 'the buyer did not hold Stalls, row 1, seat 1 at 180 EUR', 30000)
await js(`[...document.querySelectorAll('.side button')].find((b) => b.textContent === 'Pay 180 EUR (demo)').click()`)
await until(`document.querySelector('.side').textContent.includes('Paid: 1 ticket for 180 EUR')`, 'the buyer did not pay for Stalls, row 1, seat 1')
step(4, 'the buyers\u2019 page draws the theatre; the buyer reserved and paid Stalls, row 1, seat 1, 180 EUR')

await navigate(`${base}admin/`)
await until(`document.querySelector('.status')?.textContent === 'live'`, 'the admin page did not come back live')
await until(`[...document.querySelectorAll('.events li')].some((li) => li.textContent.startsWith('E2E check ${id}'))`, 'the event is not in the list')
if (!(await click(`E2E check ${id}`))) fail('the event in the list did not take a click')
const sold = `[...document.querySelectorAll('.card')].some((c) => c.textContent.startsWith('Sold1 / 978'))`
for (const t0 = Date.now(); !(await js(sold)); await sleep(500)) {
  if (Date.now() - t0 > 40000) {
    const seen = await js(`JSON.stringify({ stats: [...window.admin.stats].map(([k, v]) => [k, v.length, v.at(-1)?.sold]), status: window.admin.status, cards: [...document.querySelectorAll('.card')].map((c) => c.textContent) })`)
    fail(`the dashboard does not count 1 of 978 sold; the page holds ${seen}`)
  }
}
await until(`[...document.querySelectorAll('.card')].some((c) => c.textContent.startsWith('Revenue180 EUR'))`, 'the dashboard does not count 180 EUR')
await shot('admin-dashboard.png')
step(5, 'the dashboard counts 1 of 978 sold, 180 EUR')

if (!(await click('⏸ Pause'))) fail('no Pause button')
await until(`document.querySelector('.ev-head .badge')?.textContent === 'Paused'`, 'the sale did not pause')
if (!(await click('■ Close sale'))) fail('no Close sale button')
await until(`document.querySelector('.ev-head .badge')?.textContent === 'Closed'`, 'the sale did not close')
if (!(await click('Journal'))) fail('no Journal tab')
await until(`document.querySelectorAll('.journal tr').length === 5 && [...document.querySelectorAll('.journal tr')].slice(1).every((r) => r.children[1].textContent === 'e2e')`, 'the journal does not list four versions by e2e')
step(6, 'paused, closed; the journal lists four versions by e2e')

if (!(await click('Dashboard'))) fail('no Dashboard tab')
await until(`[...document.querySelectorAll('button')].some((b) => b.textContent === 'Archive')`, 'the dashboard of a closed event shows no Archive button')
if (!(await click('Archive'))) fail('no Archive button')
await until(`[...document.querySelectorAll('.events li')].some((li) => li.textContent.startsWith('E2E check ${id}') && li.querySelector('.badge').textContent === 'Archived')`, 'the event did not go to the archive')
await navigate(`${base}admin/`)
await until(`document.querySelector('.status')?.textContent === 'live' && document.querySelectorAll('.events li').length > 0`, 'the admin page did not come back with its list')
await until(`![...document.querySelectorAll('.events li')].some((li) => li.textContent.startsWith('E2E check ${id}'))`, 'the list still shows the archived event')
await until(`[...document.querySelectorAll('button')].some((b) => b.textContent.startsWith('Show the archive'))`, 'the list offers no Show the archive')
if (!(await click('Show the archive'))) fail('no Show the archive button')
await until(`[...document.querySelectorAll('.events li')].some((li) => li.textContent.startsWith('E2E check ${id}'))`, 'the archive does not show the event')
step(7, 'archived: the list hides it, the archive shows it')

console.log('admin-e2e: PASS')
close()
process.exit(0)
