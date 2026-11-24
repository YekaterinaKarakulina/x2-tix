## x2-tix - a concert box office that sells each seat once, on X2

x2-tix is the hall page of the Tickets demo of [X2](https://github.com/algox2/x2sdk)
as an app of its own.  A fan opens the page, clicks a seat, and the page writes a
request to the X2 stream `/public/tix/req`.  The box office (`office/`), a TypeScript
program on the X2 client, reads the requests in stream order, sells each seat to the
first request that names it free, and writes one reply per request to
`/public/tix/reply`.  The page reads the replies and colors each seat by who holds
it.  Two fans who click one seat at once get one seat and one refusal, since the
stream puts one request first.

Live: https://tix.2-29-187-39.sslip.io

![The hall after 600 robots rushed for the best free seat: it fills from the stage outward](docs/hall-desktop.png)

A fan presses Best free seat and gets the free seat nearest the stage, in yellow;
the counters show 601 seats sold and none sold twice:

![A fan buys the best free seat](docs/hall-buy.png)

<img src="docs/hall-mobile.png" width="260" alt="The hall on a phone; a seat another fan bought shows in green">

### Operator mode

The operator opens the hall at the link `ssh root@2.29.187.39 tix oplink` prints,
`https://tix.<domain>/#op=<token>`.  The page signs in as the X2 user `ops`, which may
write resets and crashes to the control stream and nothing else a viewer may not, keeps the
token in the tab and removes it from the address bar.  Beside the hall it shows the demo and
a console with each step's command and every reply the box office writes.  Play runs six
steps: reset the hall; 600 robots rush for the best free seat; crash the box office; 600
more robots ask while it is down; systemd restarts it, it recovers from its replies and
answers the waiting requests; count the sale: 1000 seats sold, none twice.  Viewers on the
plain link watch the same hall and may buy seats meanwhile; Leave operator mode forgets the
token.

- A crash is a record on the control stream.  The box office echoes it among the replies,
  waits until the stream holds the echo, and kills itself with SIGKILL; the restart reads
  the echo and passes over that crash.  The demo checks that no reply comes after the
  crash, so a box office that did not go down fails the step.

![The operator's page after Play: six steps done, the hall sold out, none twice](docs/operator.png)

### Layout

| Path                 | What it holds                                                      |
|----------------------|--------------------------------------------------------------------|
| `src/`               | the hall page, `operator.ts` (demo, console), `tixmsg.ts` messages |
| `vendor/x2sdk/`      | the X2 TypeScript client; `VERSION` pins its image and protocol    |
| `src/x2.ts`          | the app's one door to the SDK: no other file imports `vendor/`     |
| `office/`            | the box office: `hall.ts` decides and recovers, `main.ts` runs it  |
| `scripts/setup.sh`   | prepares a server from a fresh Ubuntu: X2, Caddy, streams, units   |
| `scripts/deploy.sh`  | checks, builds and publishes the page and the box office           |
| `scripts/sdk-update.sh` | moves the app to another SDK image: vendor, pin, protocol       |
| `scripts/itest.sh`   | plays the whole sale on a separate X2 of an image: the upgrade gate |
| `deploy/`            | units `x2`, `x2-tix`, their scripts, `tix-init.sh`, Caddyfile, `tix` |
| `scripts/shot.mjs`   | screenshots the live page in headless Chrome once it connects      |
| `docs/`              | the screenshots this README shows                                  |

- `vendor/x2sdk/` holds the files of the image's `ts/lib_x2cli` and `ts/gen` that `src/x2.ts`
  imports, and the files they import; the SDK has no npm package yet.
- `src/tixmsg.ts` holds the app's messages (request, reply, reset), which the SDK no longer
  carries.  Their wire layout is that of 0.2.1's `ams.SampTix*`, so the streams' records
  read the same; `office/hall.test.ts` checks the bytes.
- The page dials X2 at its own origin, `/.well-known/x2`, so the page and the relay
  share one host name.

### The box office

The reply stream is the box office's record of what it did, in order.  A box office that
starts reads it to its eof and holds the hall it records: a reset frees every seat, a
reply with ok:Y sells its seat.  It then reads the request and control streams from their
start, passes over each request the replies answered and each reset they echo, and decides
every later input live.  It exits on any failure, a lost connection among them, and systemd
starts it again; a crash between a decision and its reply leaves no reply, so the restart
decides that input again, and no seat sells twice.  `office/hall.test.ts` checks a crash
after every prefix of the replies.

- A reset counts only from `/public/tix/ctl`, which the X2 user `tix` alone writes; anyone
  writes requests.  The box office signs in as `tix` with the token in `/etc/x2-tix/token`.
- At start the box office reads the request stream from its first record, a read that grows
  with every sale; a checkpoint of the read positions would bound it.

### Upgrading the SDK

The SDK is an alpha, and a release number promises nothing.  What holds across releases is the
protocol: a gateway serves clients of its own protocol major, so a client keeps working until
the major changes, and a gateway refuses a client of another major (the box office then says
so and names `scripts/sdk-update.sh`).  The app guards an upgrade so:

1. `scripts/sdk-update.sh ghcr.io/algox2/x2sdk:<version>` pins the image by digest, reads its
   protocol, replaces `vendor/x2sdk` and writes `vendor/x2sdk/VERSION`, then typechecks and
   runs the unit tests.  Only `src/x2.ts` imports the SDK, so an API that moved changes it alone.
2. `scripts/itest.sh` starts an X2 of the new image beside the live one, and plays the whole
   sale against it with this checkout's box office: rush, crash, queue, restart, 1000 sold,
   none twice.
3. Then commit, `scripts/setup.sh` (it runs the image `VERSION` pins) and `scripts/deploy.sh`.

- The app's messages are its own (`src/tixmsg.ts`), so the SDK dropping or changing its
  message types leaves the streams' records readable.
- The X2 server promises nothing about reading an instance an older server wrote; a server of
  a new image may start from an empty instance.
- The server pulls from ghcr.io with the login in `/root/.config/containers/auth.json`
  (`podman login --authfile /root/.config/containers/auth.json ghcr.io`); podman's default
  file lives in `/run`, which a reboot empties.

### The server

One Hetzner CPX32 (4 vCPU, 8 GB, Ubuntu 24.04) runs `ghcr.io/algox2/x2sdk:0.2.1` in
podman as the systemd service `x2` (`deploy/x2.service`, `x2-run.sh`, `x2-entry.sh`).  The
podman volume `x2temp` holds the instance directory, and the container starts X2 with
`x2sup -temp -reusefs`, so streams survive a restart and a reboot.  The box office runs in
a `node:24-slim` container as the systemd service `x2-tix`.  X2 listens on
`127.0.0.1:3000` alone; Caddy serves the console at https://2-29-187-39.sslip.io and the
page at https://tix.2-29-187-39.sslip.io.

A new server, from a fresh Ubuntu 24.04 with 8 GB:

1. Let its firewall admit TCP 22, 80 and 443, and add your ssh key for root.
2. Log podman in to ghcr.io on it: `ssh root@<ip>`, `apt-get install -y podman`, then
   `podman login --authfile /root/.config/containers/auth.json ghcr.io -u <GitHub user>` with a
   classic token that holds `read:packages`.
3. `X2HOST=root@<ip> scripts/setup.sh`, then `X2HOST=root@<ip> scripts/deploy.sh`.  The
   page is then at `https://tix.<ip with dashes>.sslip.io`; X2DOMAIN names another domain.

### Run

```bash
pnpm install
pnpm dev                     # http://127.0.0.1:5194, relays to the demo server
TIX_GW=http://127.0.0.1:3000 pnpm dev   # relays to a local X2 instead
pnpm test                    # the box office's decisions and recovery
scripts/itest.sh             # the whole sale on a separate X2 of the pinned image
scripts/setup.sh             # prepare a server; a second run changes nothing
scripts/deploy.sh            # check, build and publish the page and the box office
node scripts/shot.mjs https://tix.2-29-187-39.sslip.io/ docs/hall-desktop.png 1440 900
SHOT_URL=$(ssh root@2.29.187.39 tix oplink) node scripts/shot.mjs env:SHOT_URL docs/operator.png 1600 950 3000 sel:.ops-btn.play 45000
```

On the server, `tix` runs the operator's commands:

```bash
ssh root@2.29.187.39 tix reset                   # open a new sale: every seat goes back on sale
ssh root@2.29.187.39 tix sim -nmsg:600 -rate:60  # 600 robots for the best free seat
ssh root@2.29.187.39 tix count                   # seats sold since the reset, and sold twice
ssh root@2.29.187.39 tix log                     # follow the box office
ssh root@2.29.187.39 tix oplink                  # the operator's link (holds the ops token)
ssh root@2.29.187.39 tix crash                   # crash the box office; systemd restarts it
```

### License

The page and `vendor/x2sdk/` come from AlgoX2's x2sdk under the Apache License 2.0;
each file keeps its header.
