# Home Assistant fixtures

These are real WebSocket frames, as a **non-admin** user sees them, from:

- `ghcr.io/home-assistant/home-assistant:2025.1.4` (the planned minimum)
- `ghcr.io/home-assistant/home-assistant:2026.12.4` (current stable at capture time)

Both ran with the `demo` integration. They were recorded on 2026-12-28 by `test/support/homeassistant/capture.mjs`.

The adapter, the snapshot and the fake server are written against these files instead of against documentation. See `docs/integrations/HOME_ASSISTANT_ADAPTER_PLAN.md` §20 for what they settled.

## Recapture

Docker is required.

```bash
node test/support/homeassistant/capture.mjs <version> test/fixtures/homeassistant/<version>
```

The script runs these steps:

1. Starts the image with a throwaway configuration:
   - `default_config`
   - `demo`
   - `input_number.bounded` (0–10)
   - `input_boolean.bridge_online`
   - a template switch `switch.flaky_outlet` whose availability follows that boolean
2. Onboards an owner.
3. Creates the non-admin user `appport` in `system-users`.
4. Creates the label `AppPort` and puts it on every demo light (but one), switch, fan, cover, sensor and binary sensor, plus the flaky switch.
5. Creates a floor and assigns areas to it, places devices in areas, and gives one entity an area of its own.
6. Signs in as `appport` and makes a long-lived token.
7. Records everything as `appport`, on that token.

The owner's socket stays open only to cause changes during recording:

- remove an entity
- rename one

## Files

| File | What it holds |
|---|---|
| `setup.json` | HA version, label, floor, labelled entities, the unlabelled light, device placement, and the 2026.x refusal of an entity area without an entity name |
| `auth.json`, `auth-invalid.json` | `auth_required` / `auth_ok` (with `ha_version`), and the answer to a bad token. The client's `auth` frame is not recorded. |
| `long-lived-token.json` | The request and a result with the token **redacted** |
| `entity-registry.json`, `device-registry.json`, `area-registry.json`, `floor-registry.json`, `label-registry.json` | Registry lists, read as non-admin |
| `services.json` | `get_services` |
| `translations-services.json` | `frontend/get_translations` category `services`: names and descriptions, which 2026.x no longer puts in `get_services` |
| `states.json` | `get_states` |
| `ping.json` | `ping` / `pong` |
| `subscribe-entities.json` | The initial `a` batch for the labelled entities, then the change frames caused by the recorded actions: light on/off, switch toggle, fan percentage, cover moving, availability off/on (2026.12.4 only), and the removal of `removedEntity` |
| `call-service-success.json` | `call_service` results (`{context}`) for the actions above |
| `errors.json` | One frame per failure class (see the plan, §20) |
| `subscribe-events.json` | `state_changed` and `entity_registry_updated` subscriptions as non-admin, with an event of each |

## What is not in them

- **No credential.** Two layers protect this:
  - The script refuses to write a file containing any token it handled.
  - `redact.mjs` replaces credential-shaped values HA itself puts in state: a camera's `access_token` attribute, and `?token=` in an `entity_picture`. The script refuses a file that still holds one.
  - The first commit of these fixtures (`6e4b01d`) still carried those camera proxy tokens. They came from a container that was deleted after capture, rotate every few minutes, and granted access only to that container's demo camera images.
- **No availability change from 2025.1.4.** Its template integration does not accept the modern template `switch` the script declares. The frame format is the ordinary state diff, so the 2026.12.4 frames serve both versions.
- **No `lock`.** The demo integration has none in either version. Excluded-domain tests use `climate`, `valve` or `alarm_control_panel`, which it has.
- **No `home_assistant_error` from a device.** The demo raises none. The only `home_assistant_error` recorded is HA refusing a non-admin an admin service (`errors.adminService`).

User ids, context ids and timestamps come from throwaway containers and mean nothing outside them.
