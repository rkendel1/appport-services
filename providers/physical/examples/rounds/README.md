# Rounds

An inspector's rounds as an AppBoundry artifact: WebAssembly with no network and no credential. It names the
capabilities it needs in `feltkit/app.ts`; whoever runs it binds them:

```json
{ "bindings": [ { "capability": "physical.actuate", "version": 1, "credentialEnv": "PLANT_TOKEN",
                  "provider": { "applicationId": "plant", "url": "https://plant.example/appport" }, "grant": { "id": "plant" } } ] }
```

`../facility/tests/rounds.test.mjs` builds it, runs it on the published host beside the facility, and has both use one pump.
