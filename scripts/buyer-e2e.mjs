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

// free back-stand seats, by the colour of their category: click N of them, return their numbers
const pickBack = (n) => js(`(() => {
  const dots = [...document.querySelectorAll('circle.seat.avail')].filter((d) => d.getAttribute('fill') === '#8a90ad' && !d.classList.contains('sel')).slice(0, ${n})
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
await shot(shots, 'event.png')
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

console.log('buyer-e2e: PASS')
close()
process.exit(0)
