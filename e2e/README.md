# DKG Mini end-to-end suite

Black-box tests of the built product: real daemon processes, real HTTP, WebSocket and MCP, and the
built UI in Chromium. No product source is imported.

## Run

```bash
pnpm install --frozen-lockfile
pnpm --filter @dkg-mini/e2e exec playwright install --with-deps chromium   # once
pnpm e2e                         # build, then everything on the stand-in relay
pnpm --filter @dkg-mini/e2e run e2e delivery        # one suite: meta transport delivery api ui
pnpm --filter @dkg-mini/e2e run e2e ui -t offline   # extra arguments go to vitest
```

A suite on its own does not build first: run `pnpm build` (and
`pnpm --filter @dkg-mini/auth-worker build` for `api`) after changing product code.

### Real DKG node (optional)

```bash
e2e/scripts/dkg-node.sh start /tmp/my-dkg 19200 19201
DKG_NODE_URLS=http://127.0.0.1:19200 DKG_NODE_TOKEN_FILE=/tmp/my-dkg/home/auth.token pnpm e2e
e2e/scripts/dkg-node.sh stop /tmp/my-dkg
```

- It runs the `meta`, `transport` and `delivery` suites, one file at a time.
- `DKG_NODE_URLS` takes a comma list; machines are spread over the nodes in turn. Tokens:
  `DKG_NODE_TOKENS` or `DKG_NODE_TOKEN_FILE` in the same order. With more than one node you must
  invite and subscribe them to each other yourself (#95); the suite does not.
- Each test file creates a throwaway local context graph (never registered on chain).
- Rows that inject faults or stop the node are skipped.

In CI the `e2e` job runs the stand-in suite on every pull request. `e2e-real-dkg` runs on manual
dispatch, or always once the repository variable `E2E_REAL_DKG` is `true`.

## What the stand-in does and does not prove

`src/transport/stand-in.ts` **is not a DKG node**. A passing delivery row on it proves the daemon's
own logic. It speaks the request shape the daemon sent at `9cade45` (which a real node does not
act on: #80, #81) and a copy of the real 10.1.3 calls, including SPARQL through the same Oxigraph
version the node uses. `tests/transport/conformance.test.ts` compares both with answers recorded
from a real node, for the calls listed there only. A fix that uses other node calls must extend the
stand-in and that script in the same pull request, and should be confirmed on a real node.

## Expected failures

Every row states the **correct** behaviour. Rows that fail today are listed in
`known-failures.json`, one per line, with the issue they wait on.

- A listed row is tolerated only when an assertion inside `r.expect()` fails. A broken set-up step,
  crash, timeout or any other error still fails the run.
- **A listed row that passes fails the run** (`NOW PASSING`). Fixing an issue therefore means
  deleting its lines in the same pull request; the rows then guard the fix.
- `dkgTransport` (#80, #81) applies to delivery rows on a real node. Empty it once real-node
  delivery works.
- A full run also fails if an entry names a row that did not run.

A row can fail for a new reason while it is listed, as long as the same assertion fails. The
"Failed on" column of the summary shows each message; read it when you review a change.

## Output

`e2e/artifacts/`: `summary.md`, `rows.json`, `vitest.json`, `delivery/matrix.json` (every message,
received or not), `ui/<viewport>/NN-step.png` (a screenshot per step, also on failure) and
`daemon-logs/`.

## Ports and hosts

Ports come from the OS. On a shared host with an assigned range set `E2E_PORT_BASE` (and optionally
`E2E_PORT_SPAN`, default 100). 43110 and 9200 are never used. Every daemon gets its own empty
data directory, HOME and random device token, no `.env`, and a preload that refuses any request off
this machine. Accounts use the repo's auth worker locally; production services are never contacted.
`E2E_CHROMIUM_PATH` overrides the browser. `E2E_MACHINES` changes the size of the 1:1 matrix
(default 5, up to 8); the group, handoff and sync files always use five.

## Not covered

The desktop (Tauri) shell and installer, install/upgrade/uninstall (#123), real devices and phones
(#126), production auth and mail (#124), real AI providers (#125; a fake OpenCode server stands in),
voice, real screen capture and OS drag-and-drop (#127), a running DKG-Wiki (#128), VM anchoring on
chain (#94), two-node gossip (#95), Umanitek Blackbox (#82, #96, #97), access control against
hostile web origins (#4, #5, #48: the UI proxy supplies the token and drops `Origin`).
