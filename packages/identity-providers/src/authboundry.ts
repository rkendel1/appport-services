/**
 * The mapping from an IdentityAssertion to AuthBoundry's documented connector result.
 *
 * Source: `@authboundry/core` 1.20.0, docs/PR_6D_EXTERNAL_IDENTITY_ARCHITECTURE_SPECIFICATION.md (published in the npm
 * package): a connector returns `ExternalIdentity { connector, subject, attributes: BTreeMap<String, String> }`, the
 * runtime resolves the identity by (connector, subject), never by e-mail, and attributes are policy inputs, never
 * authority. That type is Rust, inside AuthBoundry's native runtime; this is its JSON shape, for a bridge or a port.
 * It is not an AuthBoundry API call: AuthBoundry exposes no published way to register an external connector.
 */
import type { IdentityAssertion } from "./contract.js";

export interface AuthBoundryExternalIdentity {
  /** AuthBoundry's connector id. One connector per issuer, so (connector, subject) = (issuer, subject). */
  readonly connector: string;
  readonly subject: string;
  readonly attributes: Readonly<Record<string, string>>;
}

export function toAuthBoundryExternalIdentity(assertion: IdentityAssertion): AuthBoundryExternalIdentity {
  const p = assertion.provider;
  const attributes: Record<string, string> = {
    [`${p}.issuer`]: assertion.issuer,
    [`${p}.authenticated_at`]: assertion.authenticatedAt,
    [`${p}.verification_policy`]: assertion.evidence.policy
  };
  if (assertion.email) {
    attributes[`${p}.email`] = assertion.email.address;
    attributes[`${p}.email_verified`] = String(assertion.email.verified);
    if (assertion.email.privateRelay) attributes[`${p}.email_private_relay`] = "true";
  }
  if (assertion.profile?.name) attributes[`${p}.name`] = assertion.profile.name;
  if (assertion.profile) attributes[`${p}.profile_source`] = assertion.profile.source;
  for (const [key, value] of Object.entries(assertion.attributes)) attributes[key] = value;
  return Object.freeze({ connector: p, subject: assertion.subject, attributes: Object.freeze(attributes) });
}
