## x2-tix - a box office on X2 that sells each seat once

x2-tix sells tickets to events (a concert, a match), each in its own hall of up to 5000 seats,
on [X2](https://github.com/algox2/x2sdk) streams.  An operator writes each event to the catalog:
its hall, its price categories, which seats fall in each, and whether the sale is open.  A
buyer opens the event's page, picks seats or asks for the best free one, and the front
(`front/`) writes a request to hold them for ten minutes while the buyer pays.  The box office
(`office/`) reads the requests in stream order, holds each seat for the first request that
names it free at its category's price, and writes one answer per request.  Two buyers who
reach for one seat at once get one seat and one refusal, since the stream puts one request first.

Live: https://tix.2-29-187-39.sslip.io

### The buyers' site

- **Home** (`/`): a card for each event on sale or paused, soonest first: kind, title, date,
  venue, the lowest price with free seats, and the seats left.
- **An event** (`/?event=<id>`): the hall with every free seat in its price category's colour,
  sold and held seats grey and the buyer's own gold; the prices with the seats left in each and
  a Best seat button; a cart of up to 6 seats picked on the map, an email and Reserve; the
  order, held with the time left, Pay and Cancel; and the buyer's tickets.
- **My orders** (`/?orders`): every order this browser made, newest first: the event, the
  seats, the total and how it stands, with a link to a paid order's e-tickets.
- **E-tickets** (`/?tickets=<order>`): a card per seat of a paid order, with the event, the
  seat, the price and a QR code; Print gives one card a page.  Download PDF, here and on each
  paid order of My orders, saves the tickets as a PDF, one A6 page a seat, which the browser
  makes from the order (`src/ticketpdf.ts`, jsPDF) in DejaVu Sans, cut to Latin and Cyrillic
  (`public/fonts`, with its license).
- **Ticket check** (`/?check=<code>`): the address a ticket's QR code holds.  Door staff scan
  it with a phone's camera, and the page says whether the ticket is valid, for which event and
  seat.  The check records nothing, so a copy of a ticket checks valid as often as the original.
- The browser keeps a device name in local storage (`fan-` and five letters), and each order
  with its claim, so they stay across visits.  There is no sign-in: the email is the
  contact for the receipt, and the front counts the buyer's limit by it.
- The buyers' site and the admin page share one colour scheme: a deep navy ground, a sky-blue
  accent (titles, the stage, the PDF ticket's band) and gold for the buyer's own seats.  It is
  the variables at the top of `src/style.css` and `src/admin/style.css`; a seat takes its
  category's colour, which the event sets.

![The home page: the events on sale](docs/home.png)

![An order of two seats held for ten minutes, with its total, Pay and Cancel](docs/checkout.png)

![An event's hall after a purchase: each free seat in its price's colour, the buyer's seats gold, their tickets](docs/hall.png)

![My orders: a cancelled order and two paid ones, with links to their e-tickets](docs/orders.png)

![E-tickets: a card per seat with the event, the seat and a QR code of the check's address](docs/tickets.png)

![A page of the tickets' PDF: the event, the seat, the price and the QR code](docs/ticket-pdf.png)

![The check of a ticket's QR code: valid, with the event and the seat](docs/check.png)

[A sample of the tickets' PDF](docs/tickets.pdf), from the run of `buyer-e2e.mjs` that took these
pictures.

`scripts/buyer-e2e.mjs` walks the site in headless Chrome: the home page's card, two seats
reserved and paid, the best VIP seat, a reserved seat cancelled and free again, four seats more
refused by the buyer's limit, a reload that keeps the tickets, the seats left on the home page,
My orders, the e-tickets and their PDF, a check of a ticket and of an altered one, and a cancel
without the order's claim, which the front refuses.

Next: entry at the door recorded once per ticket, the tickets sent by email, and a payment
provider in place of `demo`.

### Checkout and bots

The front is a small HTTP service (`front/server.ts`, behind Caddy at `/api/`) and the only
writer of buyers' requests: the X2 user `anon`, which the page signs in as, reads the streams
and writes none.  A purchase takes three steps:

1. **Challenge**: the page asks for a proof-of-work puzzle and solves it in the browser
   (`src/pow.ts`): the number below 60000 whose sha256 with the puzzle's salt equals the
   puzzle's hash, about 30000 hashes, a fraction of a second in a browser.  The front signs
   each puzzle with its key, takes a solution once, and only within five minutes.
2. **Hold**: the front checks the solution, that the sale is open, at most 20 holds a minute
   from one address, and at most 6 seats of an event per buyer, held and bought, counted by
   the device and by the email, whichever has more.  It then writes a hold, and the box office
   holds the seats for the order, or refuses one taken.
3. **Pay**: the payment adapter settles the order (Payments, below), and the front writes a
   confirm, which sells the seats; Cancel, a failed payment, or ten minutes without one writes
   a release, which frees them.

- The proof of work makes each hold cost a bot that work; the limits cap what one
  device, address or email takes.  A bot with many addresses and emails still gets through:
  a captcha service, a verified email, or a payment card per buyer narrows it further.
- The streams are public, so an order's id and device prove nothing.  The front answers a
  hold with the order's claim, a keyed hash of its id, and takes pay, cancel and the order's
  view only with it; the browser keeps it, and the streams never carry it.  A ticket's code is
  `<event>.<seat>.<order>.<signature>`, signed with the front's key: the check takes one whose
  signature holds and whose order holds its seat, paid.
- The front checks no email: it keeps the address in memory for the receipt, and writes only
  its keyed hash to the streams.
- A restart of the front reads the request and reply streams again, so its orders, holds and
  limits survive it; a hold that ran out while it was down it releases within seconds.

### Payments

The front hands each order to the payment adapter `FRONT_PAYMENT` names (`front/payments.ts`).
The live server runs `demo`: Pay settles the order at once, with no money and no card.  An
adapter has two functions:

- `start(order)`: settle at once (`{ paid: true }`), or return `{ redirect: <url> }`, the
  provider's page where the buyer pays; the page goes there and comes back to the event.
- `webhook(body, headers)`: read the provider's notice at
  `POST /api/payments/<adapter>/webhook` into `{ order, paid }`; the front confirms a paid order
  and releases a failed one.

To take real payments with Stripe:

1. Add `front/stripe.ts` with an adapter `stripe`, and name it in `ADAPTERS`.  `start` creates
   a Checkout Session for `order.total` in `order.currency`, with `order.id` in its metadata
   and `https://<site>/?event=<event>&order=<id>` as the success and cancel address, and
   returns its URL.
   `webhook` checks the `Stripe-Signature` header with the endpoint's secret, and turns
   `checkout.session.completed` into `{ order, paid: true }` and
   `checkout.session.expired` into `{ order, paid: false }`.
2. Put the secret key and the webhook secret in files under `/etc/x2-tix/`, mounted into
   `x2-tix-front` like `front.key`, and set `FRONT_PAYMENT=stripe` in
   `deploy/x2-tix-front.service`.
3. In Stripe's dashboard, point a webhook at `https://<site>/api/payments/stripe/webhook`.
4. Make the session expire before the hold does (`FRONT_HOLD_MS`, ten minutes), so a late
   payment never lands on released seats.

YooKassa, or another provider, works the same way: a payment with the order's id in its
metadata, a return address, and a signed or verified notice to the webhook.  The card never
reaches the front; the provider's page takes it.

### The admin page

Operators run the sale at `/admin/`, opened at the link `ssh root@<server> tix adminlink` prints;
the link holds the token of the X2 user `ops`, the one user who writes the catalog, and the page
keeps it in the tab.  It asks the operator's name once, for the journal.

- **Events**: the list on the left; + New event starts a draft from a template of four
  categories by distance from the stage.
- **Edit**: the fields; the hall's layout; the price categories (name, price, colour); and the
  rules that put seats into them, drawn on the seat map: pick a category as the brush and click
  a section, or give a section a range of rows in the rules table.  The page lists what is wrong
  before Save.
- **Layout**: each event has its own hall (`src/layout.ts`): sections nearest the stage first,
  each with a name, a place (front, left, right, back), rows and seats in a row, up to 5000 seats.
  Start from a preset (Arena 1000, Club 300, Theatre 978, Stadium 3200) or from the hall of
  another event out of the archive, then change it.  Seats number in the layout's order, so
  the best free seat is the one nearest the stage.  The layout holds from the first version
  out of draft: the box office passes over a later one, so a seat number never moves under a
  ticket sold.  An event written before layouts sells in the Arena of `src/hall.ts`.
- **Dashboard**: sold and left, revenue, sales in the last minute, each category's share, the
  seats sold over time, and when the box office last started; and the buttons that open,
  pause, resume and close the sale.
- **Journal**: every version of the event, who wrote it and when, and what changed.
- **Archive**: a closed event or a draft goes to the archive, which hides it from the list and
  from buyers; Show the archive lists it again, and Restore brings it back.

![The dashboard of an event on sale](docs/admin-dashboard.png)

![The editor of a new event: categories, rules, the seat map in their colours](docs/admin-editor.png)

`scripts/admin-e2e.mjs` walks it in headless Chrome against a live server: it creates an event,
opens the sale, reserves and pays for a seat on the buyers' page, checks the dashboard's count
and revenue, pauses and closes the sale, checks the journal, and archives its event.

### Streams

| Stream                | Written by       | Holds                                                         |
|-----------------------|------------------|---------------------------------------------------------------|
| `/public/tix/catalog` | ops (the admin)  | each version of an event, whole, with who and when            |
| `/public/tix/req`     | front, `tix sim` | a hold of seats for an order, its confirm or release          |
| `/public/tix/reply`   | tix (box office) | one answer per request: the seat held, the order settled      |
| `/public/tix/stats`   | tix (box office) | each event's counts, each second: sold, held, revenue         |

- `src/model.ts` defines an event: kind, title, date, venue, currency, its hall's layout, price
  categories, rules that put a section (and optionally a range of its rows) into a category,
  and the sale state: draft, on_sale, paused, closed.  A seat no rule covers is not for sale.
- `src/tixmsg.ts` defines the messages: an 8-byte header and a JSON body of a fixed key order
  and version; `office/hall.test.ts` holds their bytes.  The streams also hold the records of
  the app's first version (binary, types 2041 to 2045), which no reader takes now.

### The box office

The reply stream is the box office's record of what it did, in order.  A box office that
starts reads it to its eof and holds every seat sold or held, reads the catalog to its eof,
then reads the request stream from its start: it passes over each request the replies
answered, in order, and decides every later one live.  It exits on any failure, a lost
connection among them, and systemd starts it again; a crash between a decision and its reply
leaves no reply, so the restart decides that request again, and no seat sells twice.  `office/hall.test.ts` checks a
crash after every prefix of the replies, with two events, state changes and a price change
among the requests.

- A price change applies to the requests after it; a seat held keeps the price it was held at.
- The box office keeps no clock: a hold ends only by a confirm or a release, which the front
  writes, so a replay decides each the same way.
- At start the box office reads the request stream from its first record, a read that grows
  with every sale; a checkpoint of the read positions would bound it.

### Layout

| Path                    | What it holds                                                    |
|-------------------------|------------------------------------------------------------------|
| `src/`                  | the buyers' site: `home.ts`, `view.ts` (an event), `service.ts`, |
|                         | `orders.ts` (My orders, e-tickets, the check), `qr.ts`,          |
|                         | `ticketpdf.ts` (the PDF), `pow.ts`;                              |
|                         | `model.ts`, `tixmsg.ts`, `layout.ts` (halls), `hall.ts` (Arena)  |
| `src/admin/`, `admin/`  | the admin page: `service.ts` (catalog, stats, saves), `view.ts`  |
| `src/x2.ts`             | the app's one door to the SDK: no other file imports `vendor/`   |
| `office/`               | the box office: `hall.ts` decides and recovers, `main.ts` runs it |
| `front/`                | the front: `server.ts`, `pow.ts`, `orders.ts` (limits, expiry,   |
|                         | claims, tickets),                                                |
|                         | `payments.ts` (the adapter seam and `demo`)                      |
| `vendor/x2sdk/`         | the X2 TypeScript client; `VERSION` pins its image and protocol  |
| `examples/`             | events to write to the catalog: `nova.json`                      |
| `scripts/setup.sh`      | prepares a server from a fresh Ubuntu: X2, Caddy, streams, units |
| `scripts/deploy.sh`     | checks, builds and publishes the page, box office and front      |
| `scripts/itest.sh`      | plays a whole sale on a separate X2 of an image: the upgrade gate |
| `scripts/sdk-update.sh` | moves the app to another SDK image: vendor, pin, protocol        |
| `scripts/shot.mjs`      | screenshots a live page in headless Chrome once it connects      |
| `scripts/admin-e2e.mjs` | walks the admin page and a purchase in headless Chrome           |
| `scripts/buyer-e2e.mjs` | walks the buyers' site in headless Chrome; `cdp.mjs` drives it   |
| `docs/`                 | the README's pictures and a sample PDF, which the e2e runs write |
| `public/fonts/`         | the PDF's fonts, DejaVu Sans cut to Latin and Cyrillic           |
| `deploy/`               | units `x2`, `x2-tix`, `x2-tix-front`, their scripts,             |
|                         | `tix-init.sh`, Caddyfile, `tix`                                  |

### Upgrading the SDK

The SDK is an alpha, and a release number promises nothing.  What holds across releases is the
protocol: a gateway serves clients of its own protocol major, so a client keeps working until
the major changes, and a gateway refuses a client of another major (the box office then says
so and names `scripts/sdk-update.sh`).  The app guards an upgrade so:

1. `scripts/sdk-update.sh ghcr.io/algox2/x2sdk:<version>` pins the image by digest, reads its
   protocol, replaces `vendor/x2sdk` and writes `vendor/x2sdk/VERSION`, then typechecks and
   runs the unit tests.  Only `src/x2.ts` imports the SDK, so an API that moved changes it alone.
2. `scripts/itest.sh` starts an X2 of the new image beside the live one, and plays a whole
   sale against it with this checkout's box office: an event on sale, 600 robots, SIGKILL of
   the box office, 600 more while it is down, the restart, 1000 sold none twice, a pause.  It
   passes only on the line `itest: PASS`.
3. Then commit, `scripts/setup.sh` (it runs the image `VERSION` pins) and `scripts/deploy.sh`.

- The app's messages are its own (`src/tixmsg.ts`), so the SDK dropping or changing its
  message types leaves the streams' records readable.
- The X2 server promises nothing about reading an instance an older server wrote; a server of
  a new image may start from an empty instance.
- Unattended upgrades run needrestart, which lists `x2`, `x2-tix` and `x2-tix-front` after a
  library they use moved but restarts none of them (`deploy/needrestart-x2.conf`): on the live
  instance X2 does not stop within its unit's 60 s, and podman then kills it.  Restart them by
  hand.
- The server pulls from ghcr.io with the login in `/root/.config/containers/auth.json`
  (`podman login --authfile /root/.config/containers/auth.json ghcr.io`); podman's default
  file lives in `/run`, which a reboot empties.

### The server

One Hetzner CPX32 (4 vCPU, 8 GB, Ubuntu 24.04) runs the pinned x2sdk image in podman as the
systemd service `x2` (`deploy/x2.service`, `x2-run.sh`, `x2-entry.sh`).  The podman volume
`x2temp` holds the instance directory, and the container starts X2 with `x2sup -temp -reusefs`,
so streams survive a restart and a reboot.  The box office runs in a `node:24-slim` container
as the systemd service `x2-tix`, and the front in another as `x2-tix-front`, on
`127.0.0.1:3300` with its key in `/etc/x2-tix/front.key`.  X2 listens on `127.0.0.1:3000`
alone; Caddy serves the console at https://2-29-187-39.sslip.io and the page at
https://tix.2-29-187-39.sslip.io.  Caddy marks the pages and fonts `no-cache`, so a browser
asks again on every visit and sees a deploy at its next load, and the assets, whose names hold
their content's hash, cacheable for a year.

**Known issue: the live X2 does not stop.**  On the live instance, a SIGTERM reaches
`x2-entry.sh`, `x2sup -stop` signals the supervisor, which ends the sessions of every user but
root ("only root logs in below multiuser"), but its nodes never exit; after the unit's 60 s
podman kills X2, which the next start recovers from (`-reusefs`).  `x2sup -stop` itself returns
0 at once without waiting.  A probe X2 of the same image stops in a second in each case tried
on 2026-12-08: fresh, from a volume with `-reusefs`, after a SIGKILL, with the box office
connected, and with the box office coming back every 3 s.  So the cause lies in the live
instance's history, not yet found.  Meanwhile needrestart restarts neither unit, and a stop logs
its timing (`journalctl -u x2 | grep x2-entry`).  WARNING: a hand-run `x2sup -stop` on the live
X2 leaves it below multiuser, and the box office cannot sign in until `systemctl restart x2`.

A new server, from a fresh Ubuntu 24.04 with 8 GB:

1. Let its firewall admit TCP 22, 80 and 443, and add your ssh key for root.
2. Log podman in to ghcr.io on it: `ssh root@<ip>`, `apt-get install -y podman`, then
   `podman login --authfile /root/.config/containers/auth.json ghcr.io -u <GitHub user>` with a
   classic token that holds `read:packages`.
3. `X2HOST=root@<ip> scripts/setup.sh`, then `X2HOST=root@<ip> scripts/deploy.sh`, then
   `ssh root@<ip> tix event < examples/nova.json`.  The page is then at
   `https://tix.<ip with dashes>.sslip.io`; X2DOMAIN names another domain.

### Run

```bash
pnpm install
pnpm dev                     # http://127.0.0.1:5194, relays to the live server
TIX_GW=http://127.0.0.1:3000 pnpm dev   # relays to a local X2 instead
pnpm test                    # the box office's decisions and recovery, the messages' bytes, the front
scripts/itest.sh             # a whole sale on a separate X2 of the pinned image
scripts/setup.sh             # prepare a server; a second run changes nothing
scripts/deploy.sh            # check, build and publish the page, the box office and the front
node scripts/buyer-e2e.mjs https://tix.2-29-187-39.sslip.io/ <event on sale, nothing sold> docs
mutool draw -r 110 -o docs/ticket-pdf.png docs/tickets.pdf 1   # the PDF's first page, for the README
ADMIN_URL=$(ssh root@2.29.187.39 tix adminlink) node scripts/admin-e2e.mjs docs   # and its shots
node scripts/shot.mjs "https://tix.2-29-187-39.sslip.io/?event=nova" nova.png 1440 900 2500
```

On the server, `tix` runs the operator's commands:

```bash
ssh root@2.29.187.39 tix adminlink                     # the admin page's link (holds the ops token)
ssh root@2.29.187.39 tix event < examples/nova.json    # write a version of an event (as ops)
ssh root@2.29.187.39 tix state -event:nova -state:paused   # move a sale: draft, on_sale, paused, closed
ssh root@2.29.187.39 tix archive -event:<id>           # hide a closed event or a draft
ssh root@2.29.187.39 tix count -event:nova             # seats sold, sold twice, held, refused, revenue
ssh root@2.29.187.39 tix sim -event:nova -nmsg:100     # robots for the best free seat: load
ssh root@2.29.187.39 tix log                           # follow the box office
```

### License

The page and `vendor/x2sdk/` come from AlgoX2's x2sdk under the Apache License 2.0;
each file keeps its header.
