import { exportPKCS8, exportSPKI, generateKeyPair } from "jose";

import { appleIdentityProvider, googleIdentityProvider, IdentityFlow, MemoryTransactionStore, type IdentityEvidence, type IdentityProviderAdapter } from "../src/index.js";
import { ProviderSimulator, ReferenceIdentityAuthority, type SimulatedAccount } from "../src/testing/index.js";

export const T0 = Date.parse("2026-12-01T09:00:00Z");
export const GOOGLE_CLIENT = "123-web.apps.googleusercontent.com";
export const APPLE_CLIENT = "com.example.app.web";
export const GOOGLE_REDIRECT = "https://app.example.com/auth/google/callback";
export const APPLE_REDIRECT = "https://app.example.com/auth/apple/callback";

export interface World {
  clock: { t: number; advance(seconds: number): void };
  now: () => number;
  google: ProviderSimulator;
  apple: ProviderSimulator;
  googleAdapter: IdentityProviderAdapter;
  appleAdapter: IdentityProviderAdapter;
  authority: ReferenceIdentityAuthority;
  flow: IdentityFlow;
  evidence: IdentityEvidence[];
  enabled: Map<string, string[]>;
  applePrivateKey: string;
}

export async function world(options: { registration?: "open" | "closed"; hostedDomain?: string; jwksMaxAgeSeconds?: number } = {}): Promise<World> {
  const clock = { t: T0, advance(seconds: number) { this.t += seconds * 1000; } };
  const now = () => clock.t;
  const appleKey = await generateKeyPair("ES256", { extractable: true });
  const applePrivateKey = await exportPKCS8(appleKey.privateKey);
  const google = await ProviderSimulator.google({ clientId: GOOGLE_CLIENT, clientSecret: "google-secret", now, ...(options.jwksMaxAgeSeconds ? { jwksMaxAgeSeconds: options.jwksMaxAgeSeconds } : {}) });
  const apple = await ProviderSimulator.apple({ clientId: APPLE_CLIENT, teamId: "TEAM123456", appleKeyId: "KEY1234567", applePublicKey: await exportSPKI(appleKey.publicKey), now, ...(options.jwksMaxAgeSeconds ? { jwksMaxAgeSeconds: options.jwksMaxAgeSeconds } : {}) });
  const googleAdapter = googleIdentityProvider({ clientId: GOOGLE_CLIENT, clientSecret: async () => "google-secret", redirectUris: [GOOGLE_REDIRECT], transport: google.fetch, now, ...(options.hostedDomain ? { hostedDomain: options.hostedDomain } : {}) });
  const appleAdapter = appleIdentityProvider({ teamId: "TEAM123456", clientId: APPLE_CLIENT, keyId: "KEY1234567", privateKey: async () => applePrivateKey, redirectUris: [APPLE_REDIRECT], transport: apple.fetch, now });
  const authority = new ReferenceIdentityAuthority({ now, registration: () => options.registration ?? "open", providers: [googleAdapter, appleAdapter] });
  const enabled = new Map<string, string[]>([["tenant-a", ["google", "apple"]], ["tenant-b", ["google", "apple"]]]);
  const evidence: IdentityEvidence[] = [];
  const flow = new IdentityFlow({ providers: [googleAdapter, appleAdapter], transactions: new MemoryTransactionStore(), authority, enabled: (tenant) => enabled.get(tenant) ?? [], now, evidence: (event) => { evidence.push(event); } });
  return { clock, now, google, apple, googleAdapter, appleAdapter, authority, flow, evidence, enabled, applePrivateKey };
}

/** Begin, consent at the simulator, and return what the browser brings back (without completing). */
export async function authorize(w: World, provider: "google" | "apple", account: SimulatedAccount, options: { tenantId?: string; purpose?: "sign_in" | "link" | "reauthenticate"; sessionId?: string; deny?: boolean } = {}) {
  const begun = await w.flow.begin({ provider, tenantId: options.tenantId ?? "tenant-a", redirectUri: provider === "google" ? GOOGLE_REDIRECT : APPLE_REDIRECT, ...(options.purpose ? { purpose: options.purpose } : {}), ...(options.sessionId ? { sessionId: options.sessionId } : {}) });
  const simulator = provider === "google" ? w.google : w.apple;
  const callback = simulator.consent(begun.authorizationUrl, account, options.deny ? { deny: true } : {});
  return { begun, callback };
}

/** The whole round trip. */
export async function signIn(w: World, provider: "google" | "apple", account: SimulatedAccount, options: { tenantId?: string; purpose?: "sign_in" | "link" | "reauthenticate"; sessionId?: string } = {}) {
  const { begun, callback } = await authorize(w, provider, account, options);
  return w.flow.complete({ provider, parameters: callback.parameters, binding: begun.binding, ...(options.sessionId ? { sessionId: options.sessionId } : {}) });
}

export const code = (expected: string) => (error: unknown) => {
  if ((error as { code?: string }).code !== expected) throw new Error(`expected ${expected}, got ${(error as { code?: string }).code ?? String(error)}`);
  return true;
};

export const alice: SimulatedAccount = { sub: "108234567890123456789", email: "alice@example.com", emailVerified: true, name: "Alice Doe", givenName: "Alice", familyName: "Doe" };
export const mallory = (): SimulatedAccount => ({ sub: "109999999999999999999", email: "mallory@example.net", emailVerified: true, name: "Mallory" });
export const appleAlice: SimulatedAccount = { sub: "001234.abcdef0123456789abcdef0123456789.1234", email: "alice@example.com", givenName: "Alice", familyName: "Doe" };
