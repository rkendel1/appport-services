/** A real broker with accounts, and the example's own pump. */
import { Broker, DEVICE_CREDENTIAL, PROVIDER_CREDENTIAL } from "../../../dist/test/support/broker.js";
import { startPump } from "../devices/pump.mjs";

export { Broker };
export const plantEnv = (broker) => ({ PLANT_URL: `mqtt://127.0.0.1:${broker.port}`, FELTKIT_CREDENTIAL_PLANT: PROVIDER_CREDENTIAL });
export const pumpOn = (broker) => startPump(`mqtt://127.0.0.1:${broker.port}`, DEVICE_CREDENTIAL, { everyMs: 300 });
