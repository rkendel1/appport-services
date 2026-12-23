# Rounds

An inspector's rounds as an AppBoundry artifact: WebAssembly with no network and no credential. It names the
capabilities it needs in `feltkit/app.ts`; whoever runs it binds them:

```json
{ "bindings": [ { "capability": "physical.actuate", "version": 1, "credentialEnv": "FACILITY_TOKEN",
                  "provider": { "applicationId": "facility", "url": "https://facility.example/appport" }, "grant": { "id": "facility-equipment" } } ] }
```

`../facility/tests/appboundry.test.mjs` builds it, runs it on the published host and uses a pump through it.
