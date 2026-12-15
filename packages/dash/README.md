# @avise/dash

The [avise](https://github.com/vivedly-labs/avise) dashboard: a loopback web
view of the coordination ledger.

```
npm i -g @avise/cli
avise dash --open
```

`avise status` prints once. `avise watch` redraws in the terminal. `avise dash`
puts the same ledger in a browser, which is the surface you want when you are
reading a long intent summary, when the terminal is busy running an agent, or
when the screen is not yours alone.

It shows conflicts that need attention first, then every agent and its state,
then every held scope with its lease counting down, then the activity feed and
the mission. A conflict can be resolved from the page: what you write is
recorded verbatim and shown to both agents.

## It does not leave your machine

The ledger names files, branches and intent summaries, so this is worth being
precise about.

- **Binds `127.0.0.1` only.** Never the wildcard address, so it is not on your
  network even for a moment.
- **Refuses any request not addressed to a loopback host.** This is the
  defence against DNS rebinding, where a page you are visiting resolves its
  own domain to `127.0.0.1` so the browser treats your dashboard as
  same-origin with it. An origin check cannot catch that — the origin really
  is theirs — so the `Host` header is checked instead.
- **Requires a token**, generated per server lifetime and sent in an
  `X-Avise-Token` header. A header, not a cookie, because a cookie rides along
  with forged cross-site requests, which is the thing being prevented. The
  token is in the URL `avise dash` prints: treat that link like a password.
- **Refuses a cross-origin caller** on top of that, and sends no CORS header
  that would let a foreign page read a response.
- **Sends nothing anywhere.** No telemetry, no analytics, no outbound request
  of any kind.

## API

The page is a client of a small JSON API, and so is the VS Code extension.

| Route | |
|---|---|
| `GET /api/snapshot` | the whole ledger, projected |
| `GET /api/stream` | the same, server-sent, pushed on change |
| `POST /api/arbitrate` | `{ conflictId, resolution }` — closes a conflict |
| `GET /healthz` | liveness; no token, no data |

Everything under `/api` needs the token.

## Using it as a library

```ts
import { openDash } from '@avise/dash';

const dash = await openDash({ port: 0 });
console.log(dash.url);        // includes the token
await dash.close();           // closes the server and the ledger
```

`project()` is exported separately and is pure — a `LedgerStatus` in, a plain
JSON snapshot out — so a different front end can reuse the projection without
reimplementing what `blocked` means.

## No build step

There is no bundler here and no framework. `assets/` holds the three files the
server sends, hand-written, and `tsc` alone builds the package. avise installs
with no compiler and nothing native, and a dashboard that needed a toolchain
would quietly make that false.

## Licence

Apache-2.0.
