// Walk a buyer through the buyers' site in headless Chrome, against a live server, and check each
// step by what the pages show.
//
//   node scripts/buyer-e2e.mjs <site URL> <event id> [shots dir]
//
// The event is on sale and has no seat sold, with the categories of examples/nova.json: VIP
// (floor rows 1-3, 180), and Back stands (C to F, 40) among them.
// 1. The home page lists the event: from 40, 1000 of 1000 seats left.
// 2. Its card opens the event's page, with its five prices.
// 3. Two free back-stand seats go in the cart: Buy 2 for 80 EUR.
// 4. Buy: both seats are the buyer's at 40 EUR.
// 5. Best seat of VIP: Floor, row 1, seat 1 at 180 EUR.
// 6. Your tickets: 3, for 260 EUR.
// 7. A reload keeps them: the browser buys under the same account.
// 8. A click on a seat the buyer holds puts nothing in the cart.
// 9. The home page counts 997 of 1000 seats left.
// It writes screenshots of the home page and the event's page to the shots dir when given, and
// exits 1 on the first step that fails.

import { Browser } from './cdp.mjs'

const [site, id, shots = ''] = process.argv.slice(2)
if (!site || !id) {
  console.error('usage: node scripts/buyer-e2e.mjs <site URL> <event id> [shots dir]')
  process.exit(1)
}
const base = site.endsWith('/') ? site : `${site}/`
const { js, until, fail, navigate, close, shot } = await Browser('buyer-e2e', 1500, 950)
const step = (n, text) => console.log(`buyer-e2e: ${n}. ${text}`)
const card = `[...document.querySelectorAll('.event-card')].find((c) => c.getAttribute('href') === '?event=${id}')`
const answers = `[...document.querySelectorAll('.answer.ok')].map((a) => a.textContent)`

await navigate(base)
await until(`(${card})?.textContent.includes('from 40 EUR') && (${card})?.textContent.includes('1000 of 1000 seats left')`, 'the home page does not list the event from 40 EUR with 1000 seats left')
await shot(shots, 'home.png')
step(1, 'the home page lists the event: from 40 EUR, 1000 of 1000 seats left')

await js(`(${card}).click()`)
await until(`document.querySelectorAll('.cat-row').length === 5 && document.querySelector('.status')?.textContent === 'live'`, 'the event’s page does not show five prices')
step(2, 'the event’s page shows five prices')

// two free back-stand seats, by the colour of their category
const pick = await js(`(() => {
  const dots = [...document.querySelectorAll('circle.seat.avail')].filter((d) => d.getAttribute('fill') === '#8a90ad').slice(0, 2)
  for (const d of dots) d.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  return dots.map((d) => Number(d.getAttribute('data-seat')))
})()`)
if (pick.length !== 2) fail(`found ${pick.length} free back-stand seats, not 2`)
await until(`document.querySelector('button.buy')?.textContent === 'Buy 2 for 80 EUR'`, 'the cart does not offer 2 seats for 80 EUR')
step(3, `seats ${pick.join(' and ')} in the cart: Buy 2 for 80 EUR`)

await js(`document.querySelector('button.buy').click()`)
await until(`${answers}.filter((t) => t.endsWith(': yours, 40 EUR')).length === 2`, 'the two seats did not become the buyer’s at 40 EUR')
step(4, 'both seats are the buyer’s at 40 EUR')

await js(`[...document.querySelectorAll('.cat-row')].find((r) => r.textContent.startsWith('VIP')).querySelector('button').click()`)
await until(`${answers}.includes('Floor, row 1, seat 1: yours, 180 EUR')`, 'the best VIP seat is not Floor, row 1, seat 1 at 180 EUR')
step(5, 'the best VIP seat: Floor, row 1, seat 1 at 180 EUR')

const tickets = `document.querySelector('.ticket.total')?.textContent`
await until(`${tickets} === '3 tickets260 EUR'`, 'Your tickets do not list 3 for 260 EUR')
await shot(shots, 'event.png')
step(6, 'Your tickets: 3 for 260 EUR')

await navigate(`${base}?event=${id}`)
await until(`${tickets} === '3 tickets260 EUR'`, 'a reload lost the tickets')
step(7, 'a reload keeps the 3 tickets')

await js(`document.querySelector('circle.seat.mine').dispatchEvent(new MouseEvent('click', { bubbles: true }))`)
await until(`document.querySelector('button.buy')?.textContent === 'Buy' && document.querySelector('button.buy').disabled`, 'a seat the buyer holds went in the cart')
step(8, 'a seat the buyer holds stays out of the cart')

await navigate(base)
await until(`(${card})?.textContent.includes('997 of 1000 seats left')`, 'the home page does not count 997 seats left')
step(9, 'the home page counts 997 of 1000 seats left')

console.log('buyer-e2e: PASS')
close()
process.exit(0)
