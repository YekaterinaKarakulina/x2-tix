## x2-tix - a concert box office that sells each seat once, on X2

x2-tix is the hall page of the Tickets demo of [X2](https://github.com/algox2/x2sdk)
as an app of its own.  A fan opens the page, clicks a seat, and the page writes a
request to the X2 stream `/public/tix/req`.  The box office, `samp_tix -serve`, runs
on the X2 server as a user process, reads the requests in stream order, sells each
seat to the first request that names it free, and writes one reply per request to
`/public/tix/reply`.  The page reads the replies and colors each seat by who holds
it.  Two fans who click one seat at once get one seat and one refusal, since the
stream puts one request first.

Live: https://tix.2-29-187-39.sslip.io

![The hall after 600 robots rushed for the best free seat: it fills from the stage outward](docs/hall-desktop.png)

A fan presses Best free seat and gets the free seat nearest the stage, in yellow;
the counters show 601 seats sold and none sold twice:

![A fan buys the best free seat](docs/hall-buy.png)

<img src="docs/hall-mobile.png" width="260" alt="The hall on a phone; a seat another fan bought shows in green">

### Layout

| Path                 | What it holds                                                      |
|----------------------|--------------------------------------------------------------------|
| `src/`               | the hall page: the seat map, the X2 service, the view              |
| `vendor/x2sdk/`      | the X2 TypeScript client and generated message types, SDK 0.2.1    |
| `scripts/setup.sh`   | creates the streams, ACLs and the box office on the X2 server      |
| `scripts/deploy.sh`  | builds the page and copies it to the server                        |
| `deploy/Caddyfile`   | TLS, the static page, and the relay of `/.well-known/x2` to X2     |
| `scripts/shot.mjs`   | screenshots the live page in headless Chrome once it connects      |
| `docs/`              | the screenshots this README shows                                  |

- `vendor/x2sdk/` is a copy of `ts/lib_x2cli` and `ts/gen` of the x2sdk 0.2.1 image,
  the version the server runs.  The SDK has no npm package yet; replace the copy when
  the server moves to a new SDK.
- The page dials X2 at its own origin, `/.well-known/x2`, so the page and the relay
  share one host name.

### The server

One Hetzner CPX32 (4 vCPU, 8 GB, Ubuntu 24.04) runs `ghcr.io/algox2/x2sdk:0.2.1` in
podman as the systemd service `x2`.  The podman volume `x2temp` holds the instance
directory, and the container starts X2 with `x2sup -temp -reusefs`, so streams and
the box office survive a restart and a reboot.  X2 listens on `127.0.0.1:3000` alone;
Caddy serves the console at https://2-29-187-39.sslip.io and the page at
https://tix.2-29-187-39.sslip.io.

### Run

```bash
pnpm install
pnpm dev                     # http://127.0.0.1:5194, relays to the demo server
TIX_GW=http://127.0.0.1:3000 pnpm dev   # relays to a local X2 instead
scripts/setup.sh -reset      # open a new sale: every seat goes back on sale
scripts/deploy.sh            # build and publish the page
node scripts/shot.mjs https://tix.2-29-187-39.sslip.io/ docs/hall-desktop.png 1440 900
```

Send 600 robots for the best free seat, on the server:

```bash
ssh root@2.29.187.39 "podman exec x2 bash -c 'samp_tix -sim -nmsg:600 -rate:60 -client:bot | x2write -r -q -payload:x2msg /public/tix/req'"
```

### License

The page and `vendor/x2sdk/` come from AlgoX2's x2sdk under the Apache License 2.0;
each file keeps its header.
