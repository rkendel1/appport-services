/**
 * `@appport/prodigi/testing`: the simulator and an in-process harness. For tests and local development only: the main
 * entry never imports this module.
 */
export { ProdigiSimulator, SANDBOX_PRODUCTS, type SimulatedProduct, type SimulatorFault, type SimulatorOptions, type SimulatorRequest } from "./simulator.js";
export { createProdigiHarness, simulatorConnection, ProdigiCallError, type ProdigiHarness } from "./harness.js";
export { serveSimulator, simulatedPrint, type ServedSimulator } from "./serve.js";
