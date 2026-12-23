# The plant's host

One process that holds the connection to the pumps and offers them to applications over AppPort. An application gets its own token and
never the broker's address or credential. AuthBoundry decides each call, per application, device and operation.

- `config.mjs`: the devices, how each is reached, whose they are, and what each application may do. The only file that names a protocol.
- `authority.mjs`: those permissions as AuthBoundry grants. One that is revoked stays revoked across restarts.
- `host.mjs`: AppPort Services with `@appport/physical`, behind AppPort's server.
- `devices/`: simulated pumps, over MQTT and behind an HTTP gateway. They act once per command id, and can be told to stay silent, get stuck or drop off.

`npm run demo` in [`../facility`](../facility) starts all of it with an application. By itself, with a broker of yours:

```bash
PLANT_URL=mqtt://127.0.0.1:1883 PLANT_LOGIN=user:password PLANT_DIR=./state PORT=4800 npm start
```

It prints each application's token once, on the first start, and keeps only their hashes.
