# Facility

One FeltKit application, three things to try. Nothing in `feltkit/` or `src/` names a protocol.

| | Look at | Test |
|---|---|---|
| **A labelled asset**: register a ladder, print its QR code, scan it, see its history, ask for maintenance | `feltkit/assets.ts`, `maintenance.ts` | `tests/asset.test.mjs` |
| **Connected equipment**: a pump's readings and alarms, and changing its speed with an answer that belongs to the request | `feltkit/equipment.ts`, `ingest.ts`, `ingest/component.ts` | `tests/equipment.test.mjs` |
| **A room**: what is in it, what of that is connected, what it can do, what needs doing | `feltkit/spaces.ts` | `tests/space.test.mjs` |

`tests/appboundry.test.mjs` runs [`../rounds`](../rounds), an AppBoundry artifact that uses this one's pump.

## Run it

Build the provider first (`npm ci && npm run build` in `providers/physical`), then here, with a broker of your own:

```bash
npm ci
```

```bash
mosquitto -p 1883
```

```bash
npm run devices
```

```bash
FELTKIT_CREDENTIAL_PLANT=any:thing npm run dev
```

Sign in as Tariq to register the pump ("Connected as: Feed pump") and make its label. Open the label's address and
switch to Olga to change the speed. Above 2500 rpm it raises an alarm. Stop the pump and see what is said of it.

`plant.ts` is the operator's part. `PLANT_URL=http://…` switches the pump to an HTTP gateway; that is the only change.

## Who does what

FeltDB holds which asset a label is on, the maintenance history, what happened and who asked the pump for what. The
provider holds the connection and what the pump said last. An agent signed in with the operator's permissions can look at
the pump and is refused its speed, because the pump's configuration does not open that to agents.
