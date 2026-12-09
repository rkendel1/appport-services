/**
 * ReferenceIdentityAuthority: a CONTRACT TEST DOUBLE for `IdentityAuthority`. It is not an identity authority for
 * production and nothing should use it as one: AuthBoundry is the authority (sessions, resolution, linking policy,
 * reauthentication, custody of provider grants). This class exists so the contract's rules can be stated as running
 * code and tested end to end with the provider adapters:
 *
 *   - identity is (tenant, issuer, subject); e-mail is an attribute and never resolves or merges anything
 *   - a new identity creates a new person (when the tenant's registration is open; default closed)
 *   - a verified e-mail already held by another person's identity is a security event, never a merge
 *   - linking is an authenticated operation on the session's own person, needs a recent authentication, and refuses
 *     an identity that belongs to someone else (takeover)
 *   - reauthentication must be by an identity of the session's own person, and issues a new session id
 *   - every sign-in issues a new random session id (no fixation); sessions are tenant-scoped and revocable
 *   - unlinking needs a recent authentication and never removes the last identity; the provider grant is revoked
 *   - provider grants stay here (custody), never in what an application receives
 */
import { createHash, randomBytes } from "node:crypto";

import {
  IdentityError,
  type AssertedEmail,
  type AssertedProfile,
  type AuthorityLinkResult,
  type AuthoritySessionResult,
  type IdentityAssertion,
  type IdentityAuthority,
  type IdentityProviderAdapter,
  type ProviderGrant
} from "../contract.js";

export interface ReferenceAuthorityOptions {
  readonly now: () => number;
  /** Whether a tenant admits new people on first sign-in. Default: closed for every tenant. */
  readonly registration?: (tenantId: string) => "open" | "closed";
  readonly sessionTtlMs?: number;
  /** Linking and unlinking need a session authenticated at most this long ago. Default 5 minutes. */
  readonly sensitiveOperationMaxAgeMs?: number;
  /** For revoking provider grants on unlink. */
  readonly providers?: readonly IdentityProviderAdapter[];
}

export interface StoredIdentity {
  readonly id: string;
  readonly personId: string;
  readonly tenantId: string;
  readonly provider: string;
  readonly issuer: string;
  readonly subject: string;
  email: AssertedEmail | null;
  /** Display information. Apple's first-authorization name is kept here when sent; later sign-ins without it keep it. */
  profile: AssertedProfile | null;
  readonly linkedAt: string;
  lastAuthenticatedAt: string;
}

interface StoredSession { id: string; personId: string; tenantId: string; identityId: string; authenticatedAt: number; expiresAt: number; revoked: boolean }

export interface AuthenticationRecord {
  readonly at: string;
  readonly tenantId: string;
  readonly personId: string;
  readonly identityId: string;
  readonly purpose: IdentityAssertion["purpose"];
  readonly provider: string;
  readonly tokenDigest: string;
  readonly policy: string;
  readonly sessionId: string | null;
}

export interface SecurityEvent {
  readonly at: string;
  readonly tenantId: string;
  readonly type: "email_collision" | "link_refused_linked_elsewhere" | "reauthentication_by_other_identity" | "registration_refused" | "session_tenant_mismatch" | "identity_unlinked" | "sessions_revoked";
  readonly personId?: string;
  readonly otherPersonId?: string;
  readonly identityId?: string;
}

const id = (prefix: string) => `${prefix}_${randomBytes(16).toString("base64url")}`;
const key = (tenantId: string, issuer: string, subject: string) => createHash("sha256").update(`${tenantId}\u0000${issuer}\u0000${subject}`).digest("base64url");

export class ReferenceIdentityAuthority implements IdentityAuthority {
  readonly #options: ReferenceAuthorityOptions;
  readonly #people = new Map<string, { id: string; tenantId: string; createdAt: string }>();
  readonly #identities = new Map<string, StoredIdentity>();
  readonly #sessions = new Map<string, StoredSession>();
  /** Custody of provider grants, by identity id. Never returned to callers. */
  readonly #grants = new Map<string, ProviderGrant>();
  readonly #history: AuthenticationRecord[] = [];
  readonly #security: SecurityEvent[] = [];

  constructor(options: ReferenceAuthorityOptions) {
    this.#options = options;
  }

  async signIn({ assertion, grant }: { assertion: IdentityAssertion; grant: ProviderGrant | null }): Promise<AuthoritySessionResult> {
    const now = this.#options.now();
    let identity = this.#identities.get(key(assertion.tenantId, assertion.issuer, assertion.subject));
    let personCreated = false;
    let identityCreated = false;
    if (!identity) {
      if ((this.#options.registration?.(assertion.tenantId) ?? "closed") !== "open") {
        this.#event({ tenantId: assertion.tenantId, type: "registration_refused" });
        throw new IdentityError("registration_closed", "This tenant does not admit new people by sign-in");
      }
      const person = { id: id("person"), tenantId: assertion.tenantId, createdAt: new Date(now).toISOString() };
      this.#people.set(person.id, person);
      personCreated = true;
      identity = this.#store(person.id, assertion);
      identityCreated = true;
    } else {
      this.#refresh(identity, assertion);
    }
    if (grant) this.#grants.set(identity.id, grant);
    const session = this.#openSession(identity, now);
    this.#record(assertion, identity, session.id);
    return this.#result(session, personCreated, identity, identityCreated);
  }

  async link({ sessionId, assertion, grant }: { sessionId: string; assertion: IdentityAssertion; grant: ProviderGrant | null }): Promise<AuthorityLinkResult> {
    const session = this.#liveSession(sessionId, assertion.tenantId);
    this.#requireRecent(session);
    const existing = this.#identities.get(key(assertion.tenantId, assertion.issuer, assertion.subject));
    if (existing) {
      if (existing.personId === session.personId) throw new IdentityError("identity_already_linked", "This identity is already linked to this account");
      this.#event({ tenantId: assertion.tenantId, type: "link_refused_linked_elsewhere", personId: session.personId, otherPersonId: existing.personId, identityId: existing.id });
      throw new IdentityError("identity_linked_elsewhere", "This identity belongs to another account");
    }
    const identity = this.#store(session.personId, assertion);
    if (grant) this.#grants.set(identity.id, grant);
    this.#record(assertion, identity, session.id);
    return { person: { id: session.personId }, identity: { id: identity.id, provider: identity.provider } };
  }

  async reauthenticate({ sessionId, assertion }: { sessionId: string; assertion: IdentityAssertion }): Promise<AuthoritySessionResult> {
    const session = this.#liveSession(sessionId, assertion.tenantId);
    const identity = this.#identities.get(key(assertion.tenantId, assertion.issuer, assertion.subject));
    if (!identity || identity.personId !== session.personId) {
      this.#event({ tenantId: assertion.tenantId, type: "reauthentication_by_other_identity", personId: session.personId, ...(identity ? { otherPersonId: identity.personId } : {}) });
      throw new IdentityError("different_person", "Reauthentication must be by an identity of the signed-in person");
    }
    this.#refresh(identity, assertion);
    // A new session id after reauthentication: the old one stops working (privilege change, no fixation).
    session.revoked = true;
    const next = this.#openSession(identity, this.#options.now());
    this.#record(assertion, identity, next.id);
    return this.#result(next, false, identity, false);
  }

  // ── Operations an application or control plane would ask the authority for ─────────────────────────

  /** The session, if live and in this tenant. Cross-tenant lookups find nothing. */
  session(sessionId: string, tenantId: string): { id: string; personId: string; tenantId: string; authenticatedAt: string; expiresAt: string } | null {
    const session = this.#sessions.get(sessionId);
    if (!session || session.revoked || session.expiresAt <= this.#options.now() || session.tenantId !== tenantId) return null;
    return this.#sessionView(session);
  }

  revokeSession(sessionId: string): void {
    const session = this.#sessions.get(sessionId);
    if (session) session.revoked = true;
  }

  revokeAllSessions(personId: string): number {
    let count = 0;
    for (const session of this.#sessions.values()) {
      if (session.personId === personId && !session.revoked) {
        session.revoked = true;
        count += 1;
      }
    }
    const person = this.#people.get(personId);
    if (person) this.#event({ tenantId: person.tenantId, type: "sessions_revoked", personId });
    return count;
  }

  /** Unlinks one of the session person's identities. Needs a recent authentication; never the last identity. */
  async unlink(input: { sessionId: string; tenantId: string; identityId: string }): Promise<{ disconnected: "revoked" | "not_supported" | "failed" }> {
    const session = this.#liveSession(input.sessionId, input.tenantId);
    this.#requireRecent(session);
    const identity = [...this.#identities.values()].find((candidate) => candidate.id === input.identityId);
    if (!identity || identity.personId !== session.personId) throw new IdentityError("identity_unknown", "No such identity on this account");
    if (this.identitiesOf(session.personId).length <= 1) throw new IdentityError("last_identity", "The last identity cannot be unlinked; the account would be unreachable");
    this.#identities.delete(key(identity.tenantId, identity.issuer, identity.subject));
    for (const s of this.#sessions.values()) if (s.identityId === identity.id) s.revoked = true;
    const grant = this.#grants.get(identity.id) ?? null;
    this.#grants.delete(identity.id);
    const adapter = this.#options.providers?.find((provider) => provider.id === identity.provider);
    const disconnected = adapter ? await adapter.disconnect(grant) : "not_supported";
    this.#event({ tenantId: identity.tenantId, type: "identity_unlinked", personId: session.personId, identityId: identity.id });
    return { disconnected };
  }

  /** Linked identities (control-plane view): no grants, no tokens. */
  identitiesOf(personId: string): readonly Readonly<StoredIdentity>[] {
    return [...this.#identities.values()].filter((identity) => identity.personId === personId).map((identity) => Object.freeze({ ...identity }));
  }

  people(tenantId: string): readonly string[] {
    return [...this.#people.values()].filter((person) => person.tenantId === tenantId).map((person) => person.id);
  }

  history(): readonly AuthenticationRecord[] {
    return [...this.#history];
  }

  securityEvents(): readonly SecurityEvent[] {
    return [...this.#security];
  }

  /** True when a grant is held for the identity (custody check for tests; the value is never exposed). */
  holdsGrant(identityId: string): boolean {
    return this.#grants.has(identityId);
  }

  // ── internals ───────────────────────────────────────────────────────────────────────────────────────

  #store(personId: string, assertion: IdentityAssertion): StoredIdentity {
    const identity: StoredIdentity = {
      id: id("identity"), personId, tenantId: assertion.tenantId, provider: assertion.provider, issuer: assertion.issuer, subject: assertion.subject,
      email: assertion.email, profile: assertion.profile, linkedAt: assertion.verifiedAt, lastAuthenticatedAt: assertion.authenticatedAt
    };
    // Same verified address on another person's identity: recorded, never merged.
    if (assertion.email?.verified) {
      for (const other of this.#identities.values()) {
        if (other.tenantId === assertion.tenantId && other.personId !== personId && other.email?.verified && other.email.address === assertion.email.address) {
          this.#event({ tenantId: assertion.tenantId, type: "email_collision", personId, otherPersonId: other.personId, identityId: identity.id });
        }
      }
    }
    this.#identities.set(key(assertion.tenantId, assertion.issuer, assertion.subject), identity);
    return identity;
  }

  #refresh(identity: StoredIdentity, assertion: IdentityAssertion): void {
    if (assertion.email) identity.email = assertion.email;
    // A signed profile replaces what is stored; Apple's unsigned name arrives once and is kept when later absent.
    if (assertion.profile) identity.profile = assertion.profile;
    identity.lastAuthenticatedAt = assertion.authenticatedAt;
  }

  #openSession(identity: StoredIdentity, now: number): StoredSession {
    const session: StoredSession = { id: id("session"), personId: identity.personId, tenantId: identity.tenantId, identityId: identity.id, authenticatedAt: now, expiresAt: now + (this.#options.sessionTtlMs ?? 8 * 3600_000), revoked: false };
    this.#sessions.set(session.id, session);
    return session;
  }

  #liveSession(sessionId: string, tenantId: string): StoredSession {
    const session = this.#sessions.get(sessionId);
    if (!session || session.revoked || session.expiresAt <= this.#options.now()) throw new IdentityError("session_invalid", "The session is not valid");
    if (session.tenantId !== tenantId) {
      this.#event({ tenantId, type: "session_tenant_mismatch", personId: session.personId });
      throw new IdentityError("tenant_mismatch", "The session belongs to another tenant");
    }
    return session;
  }

  #requireRecent(session: StoredSession): void {
    if (this.#options.now() - session.authenticatedAt > (this.#options.sensitiveOperationMaxAgeMs ?? 300_000)) {
      throw new IdentityError("reauthentication_required", "Reauthenticate before changing linked identities");
    }
  }

  #record(assertion: IdentityAssertion, identity: StoredIdentity, sessionId: string | null): void {
    this.#history.push(Object.freeze({
      at: new Date(this.#options.now()).toISOString(), tenantId: assertion.tenantId, personId: identity.personId, identityId: identity.id, purpose: assertion.purpose,
      provider: assertion.provider, tokenDigest: assertion.evidence.tokenDigest, policy: assertion.evidence.policy, sessionId
    }));
  }

  #event(event: Omit<SecurityEvent, "at">): void {
    this.#security.push(Object.freeze({ ...event, at: new Date(this.#options.now()).toISOString() }));
  }

  #sessionView(session: StoredSession) {
    return { id: session.id, personId: session.personId, tenantId: session.tenantId, authenticatedAt: new Date(session.authenticatedAt).toISOString(), expiresAt: new Date(session.expiresAt).toISOString() };
  }

  #result(session: StoredSession, personCreated: boolean, identity: StoredIdentity, identityCreated: boolean): AuthoritySessionResult {
    return Object.freeze({ session: this.#sessionView(session), person: { id: session.personId, created: personCreated }, identity: { id: identity.id, provider: identity.provider, created: identityCreated } });
  }
}
