/**
 * The authentication flow: begin (state, nonce, PKCE, browser binding) and complete (single-use transaction, code
 * exchange, ID token verification, then exactly one authority call chosen by the transaction's purpose).
 *
 * The transaction is the only source of tenant, purpose, redirect URI and (for link / reauthenticate) the session: a
 * callback cannot choose them. The state value is never stored, only its digest; nonce and PKCE verifier live in the
 * transaction store, which the authority owns (durable, in its custody boundary).
 */
import { createHash, randomBytes } from "node:crypto";

import {
  IdentityError,
  type AuthenticationPurpose,
  type AuthorityLinkResult,
  type AuthoritySessionResult,
  type CallbackParameters,
  type IdentityAssertion,
  type IdentityAuthority,
  type IdentityProviderAdapter
} from "./contract.js";

const random = (bytes = 32) => randomBytes(bytes).toString("base64url");
export const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("base64url");
export const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier, "ascii").digest("base64url");

export interface IdentityTransaction {
  /** sha256(state): the store key. */
  readonly id: string;
  readonly provider: string;
  readonly tenantId: string;
  readonly purpose: AuthenticationPurpose;
  readonly redirectUri: string;
  readonly nonce: string;
  readonly codeVerifier?: string;
  /** sha256 of the browser binding (a random value in a short-lived HttpOnly cookie set at begin). */
  readonly bindingDigest: string;
  /** For link / reauthenticate: sha256 of the session that started it. */
  readonly sessionDigest?: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** Durable, single-use transaction storage. `consume` must be atomic: of two concurrent consumers, one wins. */
export interface TransactionStore {
  put(transaction: IdentityTransaction): Promise<void>;
  /** The transaction, removed; `used` when it was consumed before; `null` when unknown. */
  consume(id: string): Promise<IdentityTransaction | "used" | null>;
}

export class MemoryTransactionStore implements TransactionStore {
  readonly #live = new Map<string, IdentityTransaction>();
  readonly #used = new Set<string>();
  async put(transaction: IdentityTransaction): Promise<void> {
    if (this.#live.has(transaction.id) || this.#used.has(transaction.id)) throw new IdentityError("invalid_request", "Transaction id collision");
    this.#live.set(transaction.id, transaction);
  }
  async consume(id: string): Promise<IdentityTransaction | "used" | null> {
    const found = this.#live.get(id);
    if (found) {
      this.#live.delete(id);
      this.#used.add(id);
      return found;
    }
    return this.#used.has(id) ? "used" : null;
  }
}

export interface IdentityEvidence {
  readonly type: "identity.flow.begun" | "identity.flow.verified" | "identity.flow.refused";
  readonly at: string;
  readonly provider: string;
  readonly tenantId: string | null;
  readonly purpose: AuthenticationPurpose | null;
  readonly transactionId: string | null;
  readonly code?: string;
  readonly issuer?: string;
  readonly subjectDigest?: string;
  readonly tokenDigest?: string;
  readonly policy?: string;
  readonly keyId?: string | null;
}

export interface IdentityFlowOptions {
  readonly providers: readonly IdentityProviderAdapter[];
  readonly transactions: TransactionStore;
  readonly authority: IdentityAuthority;
  /** Which providers each tenant may use. Default deny: a tenant not listed may use none. */
  readonly enabled: (tenantId: string) => readonly string[];
  readonly now?: () => number;
  /** Default 10 minutes. */
  readonly transactionTtlMs?: number;
  readonly evidence?: (event: IdentityEvidence) => void | Promise<void>;
}

export interface BeginInput {
  readonly provider: string;
  readonly tenantId: string;
  readonly purpose?: AuthenticationPurpose;
  readonly redirectUri: string;
  /** For link / reauthenticate: the authority session the person is signed in with. */
  readonly sessionId?: string;
  readonly loginHint?: string;
}

export interface BeginResult {
  /** Send the browser here. */
  readonly authorizationUrl: string;
  /** Put in a short-lived, HttpOnly, Secure, SameSite=Lax cookie; present it at completion. */
  readonly binding: string;
  readonly expiresAt: string;
}

export type CompleteResult =
  | { readonly purpose: "sign_in"; readonly result: AuthoritySessionResult }
  | { readonly purpose: "reauthenticate"; readonly result: AuthoritySessionResult }
  | { readonly purpose: "link"; readonly result: AuthorityLinkResult };

export class IdentityFlow {
  readonly #providers = new Map<string, IdentityProviderAdapter>();
  readonly #options: IdentityFlowOptions;
  readonly #now: () => number;

  constructor(options: IdentityFlowOptions) {
    for (const provider of options.providers) {
      if (this.#providers.has(provider.id)) throw new TypeError(`Two identity providers are named ${provider.id}`);
      this.#providers.set(provider.id, provider);
    }
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  provider(id: string): IdentityProviderAdapter | undefined {
    return this.#providers.get(id);
  }

  async begin(input: BeginInput): Promise<BeginResult> {
    const purpose = input.purpose ?? "sign_in";
    const provider = this.#enabledProvider(input.provider, input.tenantId);
    if (!provider.redirectUris.includes(input.redirectUri)) throw new IdentityError("redirect_uri_not_allowed", "The redirect URI is not registered for this provider");
    if ((purpose === "link" || purpose === "reauthenticate") && !input.sessionId) throw new IdentityError("session_required", `${purpose} needs the session it is for`);
    if (purpose === "sign_in" && input.sessionId) throw new IdentityError("invalid_request", "Sign-in starts without a session (a new one is always issued)");
    const state = random();
    const binding = random();
    const nonce = random();
    const codeVerifier = provider.pkce ? random(48) : undefined;
    const now = this.#now();
    const transaction: IdentityTransaction = {
      id: digest(state), provider: provider.id, tenantId: input.tenantId, purpose, redirectUri: input.redirectUri, nonce,
      ...(codeVerifier ? { codeVerifier } : {}), bindingDigest: digest(binding), ...(input.sessionId ? { sessionDigest: digest(input.sessionId) } : {}),
      createdAt: now, expiresAt: now + (this.#options.transactionTtlMs ?? 600_000)
    };
    await this.#options.transactions.put(transaction);
    const authorizationUrl = provider.authorizationUrl({
      state, nonce, ...(codeVerifier ? { codeChallenge: pkceChallenge(codeVerifier) } : {}), redirectUri: input.redirectUri, purpose,
      ...(input.loginHint ? { loginHint: input.loginHint } : {})
    });
    await this.#evidence({ type: "identity.flow.begun", provider: provider.id, tenantId: input.tenantId, purpose, transactionId: transaction.id });
    return { authorizationUrl, binding, expiresAt: new Date(transaction.expiresAt).toISOString() };
  }

  /**
   * Completes a flow. `parameters` are what the provider sent to the redirect URI; `binding` is the cookie value from
   * `begin`; `sessionId` is the caller's current authority session (required for link / reauthenticate).
   */
  async complete(input: { readonly provider: string; readonly parameters: CallbackParameters; readonly binding: string | undefined; readonly sessionId?: string }): Promise<CompleteResult> {
    const provider = this.#providers.get(input.provider);
    if (!provider) throw new IdentityError("provider_not_enabled", "Unknown identity provider");
    let transaction: IdentityTransaction | null = null;
    try {
      const callback = provider.parseCallback(input.parameters);
      if (!callback.state) throw new IdentityError("state_unknown", "The callback carries no state");
      const consumed = await this.#options.transactions.consume(digest(callback.state));
      if (consumed === "used") throw new IdentityError("state_replayed", "This authorization response was already used");
      if (!consumed) throw new IdentityError("state_unknown", "The state does not belong to a flow started here");
      transaction = consumed;
      if (transaction.provider !== provider.id) throw new IdentityError("state_unknown", "The state belongs to another provider's flow");
      if (this.#now() > transaction.expiresAt) throw new IdentityError("state_expired", "The authorization took too long; start again");
      if (!input.binding || digest(input.binding) !== transaction.bindingDigest) throw new IdentityError("binding_mismatch", "The callback arrived in a different browser than the one that started it");
      if (transaction.sessionDigest && (!input.sessionId || digest(input.sessionId) !== transaction.sessionDigest)) throw new IdentityError("session_binding_mismatch", "The callback arrived with a different session than the one that started it");
      // Re-check the tenant's providers: a provider disabled mid-flow is refused.
      this.#enabledProvider(provider.id, transaction.tenantId);
      if (callback.error) throw new IdentityError("provider_denied", "The provider reported the authorization was not given", { providerError: callback.error });
      if (!callback.code) throw new IdentityError("invalid_request", "The callback carries no authorization code");

      const { idToken, grant } = await provider.exchangeCode({ code: callback.code, redirectUri: transaction.redirectUri, ...(transaction.codeVerifier ? { codeVerifier: transaction.codeVerifier } : {}) });
      const now = new Date(this.#now());
      const verified = await provider.verifyIdToken(idToken, { nonce: transaction.nonce, now });
      const claims = verified.claims;
      const authenticatedAt = typeof claims.auth_time === "number" ? claims.auth_time : Number(claims.iat);
      if ((transaction.purpose === "link" || transaction.purpose === "reauthenticate") && now.getTime() / 1000 - authenticatedAt > provider.policy.reauthenticationMaxAgeSeconds) {
        throw new IdentityError("reauthentication_required", "The provider did not authenticate the person recently enough");
      }
      const fields = provider.assertionFields(verified, callback);
      const assertion: IdentityAssertion = Object.freeze({
        contract: "boundry.identity.assertion/1",
        provider: provider.id,
        issuer: String(claims.iss),
        subject: String(claims.sub),
        audience: Array.isArray(claims.aud) ? String(claims.azp) : String(claims.aud),
        tenantId: transaction.tenantId,
        purpose: transaction.purpose,
        authenticatedAt: new Date(authenticatedAt * 1000).toISOString(),
        issuedAt: new Date(Number(claims.iat) * 1000).toISOString(),
        expiresAt: new Date(Number(claims.exp) * 1000).toISOString(),
        verifiedAt: now.toISOString(),
        ...fields,
        evidence: { policy: provider.policy.id, algorithm: verified.algorithm, keyId: verified.keyId, tokenDigest: verified.tokenDigest, nonceVerified: true as const, pkce: Boolean(transaction.codeVerifier), transactionId: transaction.id }
      });
      await this.#evidence({
        type: "identity.flow.verified", provider: provider.id, tenantId: transaction.tenantId, purpose: transaction.purpose, transactionId: transaction.id,
        issuer: assertion.issuer, subjectDigest: digest(`${assertion.issuer}\u0000${assertion.subject}`), tokenDigest: verified.tokenDigest, policy: provider.policy.id, keyId: verified.keyId
      });
      // Exactly one authority decision; the adapter never creates a session.
      switch (transaction.purpose) {
        case "sign_in": return { purpose: "sign_in", result: await this.#options.authority.signIn({ assertion, grant }) };
        case "reauthenticate": return { purpose: "reauthenticate", result: await this.#options.authority.reauthenticate({ sessionId: input.sessionId!, assertion }) };
        case "link": return { purpose: "link", result: await this.#options.authority.link({ sessionId: input.sessionId!, assertion, grant }) };
      }
    } catch (error) {
      const code = error instanceof IdentityError ? error.code : "provider_unavailable";
      await this.#evidence({ type: "identity.flow.refused", provider: provider.id, tenantId: transaction?.tenantId ?? null, purpose: transaction?.purpose ?? null, transactionId: transaction?.id ?? null, code });
      if (error instanceof IdentityError) throw error;
      throw new IdentityError("provider_unavailable", "The authentication could not be completed");
    }
  }

  #enabledProvider(id: string, tenantId: string): IdentityProviderAdapter {
    const provider = this.#providers.get(id);
    if (!provider || !this.#options.enabled(tenantId).includes(id)) throw new IdentityError("provider_not_enabled", `Identity provider ${id} is not enabled for this tenant`);
    return provider;
  }

  async #evidence(event: Omit<IdentityEvidence, "at">): Promise<void> {
    await this.#options.evidence?.({ ...event, at: new Date(this.#now()).toISOString() });
  }
}
