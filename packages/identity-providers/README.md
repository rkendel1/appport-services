# @appport/identity-providers

Sign in with Google and Sign in with Apple as **provider adapters for an identity authority** (AuthBoundry). The
package verifies who signed in and hands a verified `IdentityAssertion` to the authority. It never creates sessions
and never grants API access.

Status: simulator-verified (55 tests); not yet verified against live Google or Apple. This package does not sign anyone
in on its own: an identity authority must implement `IdentityAuthority` (resolve the person, open the session). The
AuthBoundry integration is not released yet.

```bash
npm install @appport/identity-providers
```

## Use (the real API)

```ts
import { IdentityFlow, MemoryTransactionStore, googleIdentityProvider, appleIdentityProvider, type IdentityAuthority } from "@appport/identity-providers";

declare const authority: IdentityAuthority;            // the identity authority's implementation of the contract
declare const secrets: { get(name: string): Promise<string> }; // the authority's custody

const flow = new IdentityFlow({
  providers: [
    googleIdentityProvider({ clientId: "…apps.googleusercontent.com", clientSecret: () => secrets.get("google"), redirectUris: ["https://app.example.com/auth/google/callback"] }),
    appleIdentityProvider({ teamId: "TEAM123456", clientId: "com.example.web", keyId: "KEY1234567", privateKey: () => secrets.get("apple-p8"), redirectUris: ["https://app.example.com/auth/apple/callback"] })
  ],
  transactions: new MemoryTransactionStore(),            // production: a durable, atomic store owned by the authority
  authority,
  enabled: (tenantId) => (tenantId === "tenant-a" ? ["google", "apple"] : []) // default deny
});

// Sign-in: redirect the browser; keep `binding` in a short-lived HttpOnly cookie.
const { authorizationUrl, binding } = await flow.begin({ provider: "google", tenantId: "tenant-a", redirectUri: "https://app.example.com/auth/google/callback" });

// Callback (query for Google, form_post body for Apple):
const done = await flow.complete({ provider: "google", parameters: { state: "…", code: "…" }, binding });
// done.purpose === "sign_in": done.result.session / person / identity come from the authority.

// Linking and reauthentication pass the current session at both begin and complete:
await flow.begin({ provider: "apple", tenantId: "tenant-a", purpose: "link", sessionId: "…", redirectUri: "https://app.example.com/auth/apple/callback" });
```

Unlinking, session revocation and identity listings are authority operations. `ReferenceIdentityAuthority` in
`@appport/identity-providers/testing` shows the required rules; it is a test double, not an authority.

## Test

```bash
npm ci && npm test
```

Docs: [IDENTITY_ARCHITECTURE](https://github.com/rkendel1/appport-services/blob/main/docs/integrations/IDENTITY_ARCHITECTURE.md), [IDENTITY_PROVIDER_CONTRACT](https://github.com/rkendel1/appport-services/blob/main/docs/integrations/IDENTITY_PROVIDER_CONTRACT.md), [GOOGLE_IDENTITY](https://github.com/rkendel1/appport-services/blob/main/docs/integrations/GOOGLE_IDENTITY.md), [APPLE_IDENTITY](https://github.com/rkendel1/appport-services/blob/main/docs/integrations/APPLE_IDENTITY.md), [IDENTITY_SECURITY_MODEL](https://github.com/rkendel1/appport-services/blob/main/docs/integrations/IDENTITY_SECURITY_MODEL.md).
