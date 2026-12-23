# Facility Operations

Knows a facility: what it is made of, what was observed of it, what was asked of it and what came of that. People and the
organization's EVE read the same records, and either can ask for equipment to be run differently. Only a person can have it done.

Nothing in `feltkit/` or `src/` names a protocol, an address or a credential. It runs on FeltKit and, unchanged, as an
AppBoundry artifact; its equipment is reached through [`../plant`](../plant), over MQTT or HTTP.

| | Look at | Test |
|---|---|---|
| Facility, rooms, equipment, components; labels; a replaced controller; retirement | `feltkit/assets.ts` | `tests/assets.test.mjs` |
| Taking what happens, once, and catching up after a gap | `feltkit/observe.ts` | `tests/recovery.test.mjs` |
| Asking, approving, sending, and finding out whether it happened | `feltkit/operations.ts`, `_outcomes.ts` | `tests/operations.test.mjs`, `recovery.test.mjs` |
| What EVE may read, say and ask | `eve/connector.ts`, `feltkit/eve.ts` | `tests/eve.test.mjs` |
| As deployed: production AppBoundry, two tenants, a crash | | `tests/production.test.mjs` |
| Another application on the same pump: [`../rounds`](../rounds) | | `tests/rounds.test.mjs` |

What each part holds, the order in which authority is asked, and the limits:
[PHYSICAL_CONNECTIVITY.md §8](../../../../docs/integrations/PHYSICAL_CONNECTIVITY.md).

## See it

Build the provider (`npm ci && npm run build` in `providers/physical`), then `npm ci` in `../plant` and here. It needs
`mosquitto` on the PATH.

```bash
npm run demo
```

It prints an address. Sign in there as Olga: the feed pump runs hot, one operation waits for approval, and the fire pump is one the plant
lets nobody move.

## Tests

```bash
npm test
```

About four minutes: real broker, real processes, killed for real.

## Run it for real

1. The plant's operator starts `../plant` and gives each application its token.
2. The AppBoundry operator writes a bindings file: each `physical.*` capability, the plant's address, that token, a grant. See `tests/production.mjs`,
   which does exactly this.
3. Someone creates the service that observes (role `observer`), and it calls `observe:start` once. The overview says when nothing is observing.
4. For EVE: an administrator of the organization connects this application (`/eve/manifest.json`), authorizes the capabilities it may use, and
   puts the issued values in the component's credentials. An operator here then says for whom EVE may read or ask (`eve:allow`).

`FACILITY_VERIFY_SECONDS` (30) is how long a change may take to be seen, `FACILITY_STALE_SECONDS` (60) when a reading is old,
`FACILITY_SILENT_SECONDS` (45) when silence from the plant makes everything unknown.
