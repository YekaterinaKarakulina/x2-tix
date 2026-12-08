// Walk a buyer through the buyers' site in headless Chrome, against a live server, and check each
// step by what the pages show.
//
//   node scripts/buyer-e2e.mjs <site URL> <event id> [shots dir]
//
// The event is on sale and has no seat sold, with the categories of examples/nova.json: VIP
// (floor rows 1-3, 180), and Back stands (C to F, 40) among them.
// 1. The home page lists the event: from 40, 1000 of 1000 seats left.
// 2. Its card opens the event's page, with its five prices.
// 3. Two free back-stand seats and an email go in the cart: Reserve 2 for 80 EUR.
// 4. Reserve: the front checks the proof of work and holds both: an order of 80 EUR, held for
//    minutes, with Pay.
// 5. Pay (demo): 2 tickets for 80 EUR.
// 6. Best seat of VIP, reserved and paid: Floor, row 1, seat 1 at 180 EUR; 3 tickets, 260 EUR.
// 7. One more seat reserved, then cancelled: the order is cancelled, the seat free again.
// 8. Four seats more than the buyer's 3: the front refuses, at most 6 a buyer.
// 9. A reload keeps the 3 tickets: the browser buys under the same account.
// 10. The home page counts 997 of 1000 seats left.
// 11. My orders lists the three orders, newest first: released (cancelled), paid, paid.
// 12. The first order's e-tickets: two cards, each with its seat and a QR code; Download PDF
//     saves a PDF of two pages.
// 13. The check page of a ticket's code says valid, with its seat; of an altered code, not valid.
// 14. The front refuses to cancel a paid order for a caller with its id and device but no claim,
//     and the order stays paid.
// It writes the README's pictures to the shots dir when given: home.png, checkout.png (an order
// held), hall.png (the event's page with the buyer's tickets), orders.png, tickets.png,
// check.png, and tickets.pdf; and exits 1 on the first step that fails.

import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Browser } from './cdp.mjs'

const [site, id, shots = ''] = process.argv.slice(2)
if (!site || !id) {
  console.error('usage: node scripts/buyer-e2e.mjs <site URL> <event id> [shots dir]')
  process.exit(1)
}
const base = site.endsWith('/') ? site : `${site}/`
const { send, js, until, fail, navigate, close, shot } = await Browser('buyer-e2e', 1500, 950)
const downloads = mkdtempSync(path.join(tmpdir(), 'buyer-e2e-dl-'))
await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads })
const step = (n, text) => console.log(`buyer-e2e: ${n}. ${text}`)
const card = `[...document.querySelectorAll('.event-card')].find((c) => c.getAttribute('href') === '?event=${id}')`
const answers = `[...document.querySelectorAll('.answer.ok')].map((a) => a.textContent)`

await navigate(base)
await until(`(${card})?.textContent.includes('from 40 EUR') && (${card})?.textContent.includes('1000 of 1000 seats left')`, 'the home page does not list the event from 40 EUR with 1000 seats left')
await shot(shots, 'home.png')
step(1, 'the home page lists the event: from 40 EUR, 1000 of 1000 seats left')

await js(`(${card}).click()`)
await until(`document.querySelectorAll('.cat-row').length === 5 && document.querySelector('.status')?.textContent === 'live'`, 'the event’s page does not show five prices')
const title = await js(`document.querySelector('.artist').textContent`)
step(2, 'the event’s page shows five prices')

// free back-stand seats, by the colour the event gives its category back: click N of them,
// return their numbers
const pickBack = (n) => js(`(() => {
  const back = window.service.event.categories.find((c) => c.id === 'back').color
  const dots = [...document.querySelectorAll('circle.seat.avail')].filter((d) => d.getAttribute('fill') === back && !d.classList.contains('sel')).slice(0, ${n})
  for (const d of dots) d.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  return dots.map((d) => Number(d.getAttribute('data-seat')))
})()`)
const button = (text) => `[...document.querySelectorAll('.side button')].find((b) => b.textContent.startsWith(${JSON.stringify(text)}))`
const press = async (text) => {
  await until(`!!${button(text)} && !${button(text)}.disabled`, `no ${text} button to press`)
  await js(`${button(text)}.click()`)
}
const cart = `document.querySelector('.side').textContent`
const tickets = `document.querySelector('.ticket.total')?.textContent`

const pick = await pickBack(2)
if (pick.length !== 2) fail(`found ${pick.length} free back-stand seats, not 2`)
await js(`(() => { const e = document.querySelector('input.email'); e.value = 'e2e@example.com'; e.dispatchEvent(new Event('input', { bubbles: true })) })()`)
await until(`!!${button('Reserve 2 for 80 EUR')}`, 'the cart does not offer 2 seats for 80 EUR')
step(3, `seats ${pick.join(' and ')} in the cart: Reserve 2 for 80 EUR`)

await press('Reserve 2 for 80 EUR')
await until(`${cart}.includes('Your order: 2 seats held') && ${cart}.includes('Total80 EUR') && /Held for you for \\d+:\\d\\d/.test(${cart})`, 'the front did not hold the 2 seats for 80 EUR', 30000)
await shot(shots, 'checkout.png')
step(4, 'the front held both seats: an order of 80 EUR, held for minutes')

await press('Pay 80 EUR (demo)')
await until(`${cart}.includes('Paid: 2 tickets for 80 EUR') && ${tickets} === '2 tickets80 EUR'`, 'the payment did not make 2 tickets of 80 EUR')
step(5, 'paid: 2 tickets for 80 EUR')

await js(`[...document.querySelectorAll('.cat-row')].find((r) => r.textContent.startsWith('VIP')).querySelector('button').click()`)
await until(`${cart}.includes('Your order: 1 seat held') && ${cart}.includes('Floor, row 1, seat 1')`, 'the best VIP seat was not held', 30000)
await press('Pay 180 EUR (demo)')
await until(`${tickets} === '3 tickets260 EUR'`, 'the VIP seat did not make 3 tickets of 260 EUR')
await shot(shots, 'hall.png')
step(6, 'the best VIP seat, Floor, row 1, seat 1, paid: 3 tickets, 260 EUR')

const [one] = await pickBack(1)
await press('Reserve 1 for 40 EUR')
await until(`${cart}.includes('Your order: 1 seat held')`, 'the one seat was not held', 30000)
await until(`document.querySelector('circle[data-seat="${one}"]').classList.contains('held')`, 'the held seat is not drawn as held')
await press('Cancel')
await until(`${cart}.includes('Your order was cancelled.') && document.querySelector('circle[data-seat="${one}"]').classList.contains('avail')`, 'the cancelled seat did not come free')
step(7, `seat ${one} reserved, then cancelled: free again; still ${await js(tickets)}`)

const four = await pickBack(4)
if (four.length !== 4) fail(`found ${four.length} free back-stand seats, not 4`)
await press('Reserve 4 for 160 EUR')
await until(`${cart}.includes('a buyer may have at most 6 seats of an event; you have 3')`, 'the front did not refuse a seventh seat', 30000)
step(8, 'four seats more than 3: refused, at most 6 a buyer')

await navigate(`${base}?event=${id}`)
await until(`${tickets} === '3 tickets260 EUR'`, 'a reload lost the tickets')
step(9, 'a reload keeps the 3 tickets')

await navigate(base)
await until(`(${card})?.textContent.includes('997 of 1000 seats left')`, 'the home page does not count 997 seats left')
step(10, 'the home page counts 997 of 1000 seats left')

await navigate(`${base}?orders`)
const states = `[...document.querySelectorAll('.order .total span:first-child')].map((e) => e.textContent).join('|')`
await until(`${states} === 'Released (cancelled)|Paid|Paid'`, `My orders does not list released, paid, paid: ${await js(states)}`)
await until(`[...document.querySelectorAll('.order .ec-when')].every((e) => /\\b20\\d\\d\\b/.test(e.textContent))`, 'My orders does not give the events’ dates')
await shot(shots, 'orders.png')
step(11, 'My orders lists the three orders: released (cancelled), paid, paid')

const first = await js(`[...document.querySelectorAll('.order a.go-link')].map((a) => a.getAttribute('href')).pop()`)
if (!first?.startsWith('?tickets=')) fail(`the first order has no e-tickets link: ${first}`)
await navigate(`${base}${first}`)
await until(`document.querySelectorAll('.eticket svg.qr').length === 2`, 'the e-tickets page does not draw two tickets with QR codes')
await until(`[...document.querySelectorAll('.eticket')].every((e) => e.textContent.includes(${JSON.stringify(title)}) && e.textContent.includes('Back stands · 40 EUR'))`, 'the e-tickets do not name the event and the category')
const codes = await js(`[...document.querySelectorAll('.et-code')].map((e) => e.textContent)`)
const seat = await js(`document.querySelector('.et-seat').textContent`)
if (!/^.+\.\d+\.o[0-9a-f]{16}\.[0-9a-f]{20}$/.test(codes[0])) fail(`a ticket's code is malformed: ${codes[0]}`)
await shot(shots, 'tickets.png')
await js(`document.querySelector('.ticket-tools button.pdf').click()`)
let pdf = ''
for (const t0 = Date.now(); !pdf && Date.now() - t0 < 30000; await new Promise((r) => setTimeout(r, 300))) {
  pdf = readdirSync(downloads).find((f) => f.endsWith('.pdf')) ?? ''
}
if (!pdf) fail(`Download PDF saved no file: ${await js(`document.querySelector('.pdf-box')?.textContent`)}`)
const bytes = readFileSync(path.join(downloads, pdf)).toString('latin1')
const pages = (bytes.match(/\/Type \/Page\b/g) ?? []).length
if (!bytes.startsWith('%PDF-') || pages !== 2) fail(`the PDF ${pdf} is not a PDF of two pages: ${pages} pages`)
if (shots) {
  mkdirSync(shots, { recursive: true })
  copyFileSync(path.join(downloads, pdf), path.join(shots, 'tickets.pdf'))
}
rmSync(downloads, { recursive: true })
step(12, `two e-tickets with QR codes, the first ${seat}; ${pdf}, two pages`)

await navigate(`${base}?check=${encodeURIComponent(codes[0])}`)
await until(`document.querySelector('.check.good')?.textContent.includes('Valid ticket') && document.querySelector('.check.good .et-seat')?.textContent === ${JSON.stringify(seat)}`, 'the check does not say the ticket is valid for its seat')
await shot(shots, 'check.png')
const forged = codes[0].replace(/\.(\d+)\./, (_, n) => `.${Number(n) + 1}.`)
await navigate(`${base}?check=${encodeURIComponent(forged)}`)
await until(`document.querySelector('.check.bad')?.textContent.includes('not a ticket of this box office')`, 'the check takes an altered code')
step(13, `the check says valid for ${seat}, and not valid for an altered code`)

const order = codes[0].split('.')[2]
const device = await js(`localStorage.getItem('x2tix.account')`)
const cancel = await js(`fetch('api/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order: ${JSON.stringify(order)}, device: ${JSON.stringify(device)} }) }).then(async (r) => r.status + ' ' + (await r.json()).error)`)
if (cancel !== '404 no such order, or not yours') fail(`a cancel without the claim answered ${cancel}`)
const claim = await js(`JSON.parse(localStorage.getItem('x2tix.orders')).find((o) => o.order === ${JSON.stringify(order)}).claim`)
const still = await js(`fetch('api/order?order=${order}&claim=' + ${JSON.stringify(claim)}).then((r) => r.json()).then((o) => o.state)`)
if (still !== 'confirmed') fail(`the order is ${still} after a cancel without its claim`)
step(14, 'a cancel with the order and device but no claim: 404, and the order stays paid')

console.log('buyer-e2e: PASS')
close()
process.exit(0)
