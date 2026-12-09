/**
 * Deterministic stand-ins for Google's and Apple's OpenID Connect endpoints, for tests and local development. They are
 * simulators, not Google or Apple: tests against them prove behavior under what they model, from the providers'
 * documentation. Keys are real (RS256, generated per simulator) and tokens are really signed (jose), so verification
 * is exercised end to end.
 *
 *   Google  discovery, /o/oauth2/v2/auth (consent), oauth2.googleapis.com/token (client_secret_post, PKCE S256,
 *           single-use codes bound to client, redirect URI and nonce), www.googleapis.com/oauth2/v3/certs with
 *           Cache-Control max-age, auth_time when max_age was requested, `hd`, e-mail claims.
 *   Apple   /auth/authorize (form_post callback with `user` JSON on the first authorization only), /auth/token
 *           (client_secret verified as an ES256 JWT with the team's registered public key: iss, sub, aud, exp, kid),
 *           /auth/keys, /auth/revoke, refresh tokens, private relay e-mail, string-valued boolean claims.
 *   Faults  `tamperNext` (claims or header of the next ID token, or signing with an unpublished key), `rotateKeys`
 *           (new signing key, old one published or retired), `failNext` (token endpoint error).
 */
import { createHash, createHmac, randomBytes } from "node:crypto";

import { exportJWK, generateKeyPair, importSPKI, jwtVerify, SignJWT, type CryptoKey, type JWK } from "jose";

type Obj = Record<string, any>;

export interface SimulatedAccount {
  readonly sub: string;
  readonly email?: string;
  readonly emailVerified?: boolean;
  readonly name?: string;
  readonly givenName?: string;
  readonly familyName?: string;
  /** Google Workspace domain (`hd`). */
  readonly hd?: string;
  /** Apple: the person chose "Hide My Email". */
  readonly privateRelay?: boolean;
}

export interface TokenTamper {
  claims?: (claims: Obj) => void;
  header?: (header: Obj) => void;
  /** Sign with a key the JWKS does not publish (same kid): the signature fails. */
  unpublishedKey?: boolean;
}

interface Code { clientId: string; redirectUri: string; nonce?: string; challenge?: string; account: SimulatedAccount; authTime: number; maxAgeRequested: boolean; used: boolean; expiresAt: number }
interface SigningKey { kid: string; privateKey: CryptoKey; publicJwk: JWK; published: boolean }

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export interface ProviderSimulatorOptions {
  readonly clientId: string;
  readonly now: () => number;
  /** Google: the OAuth client secret. */
  readonly clientSecret?: string;
  /** Apple: team id, and the public key (SPKI PEM) matching the team's Sign in with Apple private key. */
  readonly teamId?: string;
  readonly appleKeyId?: string;
  readonly applePublicKey?: string;
  readonly jwksMaxAgeSeconds?: number;
  readonly idTokenLifetimeSeconds?: number;
}

export class ProviderSimulator {
  readonly kind: "google" | "apple";
  readonly issuer: string;
  readonly options: ProviderSimulatorOptions;
  readonly requests: { url: string; status: number }[] = [];
  readonly #keys: SigningKey[] = [];
  readonly #codes = new Map<string, Code>();
  readonly #refreshTokens = new Map<string, { sub: string; revoked: boolean }>();
  readonly #authorizedBefore = new Set<string>();
  #tamper: TokenTamper | null = null;
  #failNext: { status: number; error: string } | null = null;
  #rogue: CryptoKey | null = null;
  #keySeq = 0;

  private constructor(kind: "google" | "apple", options: ProviderSimulatorOptions) {
    this.kind = kind;
    this.issuer = kind === "google" ? "https://accounts.google.com" : "https://appleid.apple.com";
    this.options = options;
  }

  static async google(options: ProviderSimulatorOptions): Promise<ProviderSimulator> {
    const simulator = new ProviderSimulator("google", options);
    await simulator.rotateKeys({ retireOld: false });
    return simulator;
  }

  static async apple(options: ProviderSimulatorOptions): Promise<ProviderSimulator> {
    const simulator = new ProviderSimulator("apple", options);
    await simulator.rotateKeys({ retireOld: false });
    return simulator;
  }

  /** A new signing key becomes current. `retireOld`: the previous keys leave the JWKS. */
  async rotateKeys(options: { retireOld: boolean }): Promise<string> {
    const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
    const kid = `${this.kind}-key-${++this.#keySeq}`;
    if (options.retireOld) for (const key of this.#keys) key.published = false;
    this.#keys.push({ kid, privateKey, publicJwk: { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" }, published: true });
    return kid;
  }

  get currentKeyId(): string {
    return this.#keys[this.#keys.length - 1]!.kid;
  }

  tamperNext(tamper: TokenTamper): void {
    this.#tamper = tamper;
  }

  failNext(status: number, error: string): void {
    this.#failNext = { status, error };
  }

  /** The person approves the request at `authorizationUrl`: answers what the provider sends to the redirect URI. */
  consent(authorizationUrl: string, account: SimulatedAccount, options: { deny?: boolean } = {}): { redirectUri: string; method: "GET" | "POST"; parameters: Record<string, string> } {
    const url = new URL(authorizationUrl);
    const expectedPath = this.kind === "google" ? "/o/oauth2/v2/auth" : "/auth/authorize";
    if (url.origin !== new URL(this.issuer).origin || url.pathname !== expectedPath) throw new Error("not this provider's authorization endpoint");
    if (url.searchParams.get("client_id") !== this.options.clientId) throw new Error("unknown client_id");
    const redirectUri = url.searchParams.get("redirect_uri")!;
    const state = url.searchParams.get("state") ?? "";
    const method = url.searchParams.get("response_mode") === "form_post" ? "POST" : "GET";
    if (options.deny) return { redirectUri, method, parameters: { state, error: this.kind === "apple" ? "user_cancelled_authorize" : "access_denied" } };
    const code = `c_${randomBytes(12).toString("hex")}`;
    this.#codes.set(code, {
      clientId: this.options.clientId, redirectUri, ...(url.searchParams.get("nonce") ? { nonce: url.searchParams.get("nonce")! } : {}),
      ...(url.searchParams.get("code_challenge") ? { challenge: url.searchParams.get("code_challenge")! } : {}),
      account, authTime: Math.floor(this.options.now() / 1000), maxAgeRequested: url.searchParams.has("max_age"), used: false, expiresAt: this.options.now() + 600_000
    });
    const parameters: Record<string, string> = { state, code };
    if (this.kind === "apple") {
      // Apple sends the person's name and e-mail as unsigned JSON on the first authorization of this app only.
      const scopes = (url.searchParams.get("scope") ?? "").split(" ");
      if (!this.#authorizedBefore.has(account.sub) && scopes.includes("name") && (account.givenName || account.familyName)) {
        parameters.user = JSON.stringify({ name: { firstName: account.givenName, lastName: account.familyName }, ...(account.email ? { email: this.#appleEmail(account) } : {}) });
      }
      this.#authorizedBefore.add(account.sub);
    }
    return { redirectUri, method, parameters };
  }

  /** The transport an adapter is given: answers requests to the provider's hosts. */
  readonly fetch = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> => {
    const response = await this.#route(new URL(url), (init.method ?? "GET").toUpperCase(), init.body ?? "");
    this.requests.push({ url, status: response.status });
    return response;
  };

  count(path: string): number {
    return this.requests.filter((request) => new URL(request.url).pathname === path).length;
  }

  refreshToken(value: string) {
    return this.#refreshTokens.get(value);
  }

  async #route(url: URL, method: string, body: string): Promise<Response> {
    const google = this.kind === "google";
    if (google && url.href === "https://accounts.google.com/.well-known/openid-configuration") {
      return json(200, { issuer: this.issuer, authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth", token_endpoint: "https://oauth2.googleapis.com/token", jwks_uri: "https://www.googleapis.com/oauth2/v3/certs", id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["plain", "S256"] });
    }
    if ((google && url.href === "https://www.googleapis.com/oauth2/v3/certs") || (!google && url.href === "https://appleid.apple.com/auth/keys")) {
      return json(200, { keys: this.#keys.filter((k) => k.published).map((k) => k.publicJwk) }, { "cache-control": `public, max-age=${this.options.jwksMaxAgeSeconds ?? 3600}` });
    }
    if (method === "POST" && ((google && url.href === "https://oauth2.googleapis.com/token") || (!google && url.href === "https://appleid.apple.com/auth/token"))) {
      return this.#token(new URLSearchParams(body));
    }
    if (method === "POST" && !google && url.href === "https://appleid.apple.com/auth/revoke") {
      const form = new URLSearchParams(body);
      if (!(await this.#clientAuthenticated(form))) return json(400, { error: "invalid_client" });
      const entry = this.#refreshTokens.get(form.get("token") ?? "");
      if (entry) entry.revoked = true;
      return new Response(null, { status: 200 });
    }
    return json(404, { error: "not_found" });
  }

  async #clientAuthenticated(form: URLSearchParams): Promise<boolean> {
    if (form.get("client_id") !== this.options.clientId) return false;
    const secret = form.get("client_secret") ?? "";
    if (this.kind === "google") return secret === this.options.clientSecret;
    try {
      const key = await importSPKI(this.options.applePublicKey!, "ES256");
      const { payload, protectedHeader } = await jwtVerify(secret, key, { algorithms: ["ES256"], issuer: this.options.teamId!, audience: this.issuer, subject: this.options.clientId, currentDate: new Date(this.options.now()) });
      return protectedHeader.kid === this.options.appleKeyId && typeof payload.exp === "number" && payload.exp - Number(payload.iat) <= 15_777_000;
    } catch {
      return false;
    }
  }

  async #token(form: URLSearchParams): Promise<Response> {
    if (this.#failNext) {
      const { status, error } = this.#failNext;
      this.#failNext = null;
      return json(status, { error });
    }
    if (!(await this.#clientAuthenticated(form))) return json(401, { error: "invalid_client" });
    if (form.get("grant_type") !== "authorization_code") return json(400, { error: "unsupported_grant_type" });
    const code = this.#codes.get(form.get("code") ?? "");
    if (!code || code.used || code.expiresAt <= this.options.now() || code.clientId !== form.get("client_id")) return json(400, { error: "invalid_grant" });
    if (code.redirectUri !== form.get("redirect_uri")) return json(400, { error: this.kind === "google" ? "redirect_uri_mismatch" : "invalid_grant" });
    if (code.challenge) {
      const verifier = form.get("code_verifier") ?? "";
      if (createHash("sha256").update(verifier).digest("base64url") !== code.challenge) return json(400, { error: "invalid_grant" });
    }
    code.used = true;
    const idToken = await this.#idToken(code);
    const answer: Obj = { access_token: `at_${randomBytes(8).toString("hex")}`, token_type: "Bearer", expires_in: 3600, id_token: idToken };
    if (this.kind === "apple") {
      const refresh = `rt_${randomBytes(12).toString("hex")}`;
      this.#refreshTokens.set(refresh, { sub: code.account.sub, revoked: false });
      answer.refresh_token = refresh;
    }
    return json(200, answer);
  }

  #appleEmail(account: SimulatedAccount): string {
    return account.privateRelay ? `${createHash("sha256").update(account.sub).digest("hex").slice(0, 10)}@privaterelay.appleid.com` : account.email!;
  }

  /** An ID token as the token endpoint would issue it (tamper rules apply), for verification-level tests. */
  issueIdToken(account: SimulatedAccount, options: { nonce?: string } = {}): Promise<string> {
    return this.#idToken({ clientId: this.options.clientId, redirectUri: "", ...(options.nonce ? { nonce: options.nonce } : {}), account, authTime: Math.floor(this.options.now() / 1000), maxAgeRequested: false, used: true, expiresAt: 0 });
  }

  async #idToken(code: Code): Promise<string> {
    const now = Math.floor(this.options.now() / 1000);
    const a = code.account;
    const claims: Obj = { iss: this.issuer, aud: this.options.clientId, sub: a.sub, iat: now, exp: now + (this.options.idTokenLifetimeSeconds ?? 3600), ...(code.nonce ? { nonce: code.nonce } : {}) };
    if (this.kind === "google") {
      claims.azp = this.options.clientId;
      if (code.maxAgeRequested) claims.auth_time = code.authTime;
      if (a.email) { claims.email = a.email; claims.email_verified = a.emailVerified ?? true; }
      if (a.name) claims.name = a.name;
      if (a.givenName) claims.given_name = a.givenName;
      if (a.familyName) claims.family_name = a.familyName;
      if (a.hd) claims.hd = a.hd;
    } else {
      claims.auth_time = code.authTime;
      claims.nonce_supported = true;
      claims.real_user_status = 2;
      if (a.email || a.privateRelay) {
        claims.email = this.#appleEmail(a);
        claims.email_verified = "true";
        claims.is_private_email = a.privateRelay ? "true" : "false";
      }
    }
    const header: Obj = { alg: "RS256", kid: this.currentKeyId, typ: "JWT" };
    const tamper = this.#tamper;
    this.#tamper = null;
    tamper?.claims?.(claims);
    tamper?.header?.(header);
    if (header.alg !== "RS256") {
      // Key-confusion forgery: an HMAC (or unsigned) token keyed with the issuer's PUBLIC key, as an attacker would.
      const input = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
      const signature = header.alg === "none" ? "" : createHmac("sha256", JSON.stringify(this.#keys[this.#keys.length - 1]!.publicJwk)).update(input).digest("base64url");
      return `${input}.${signature}`;
    }
    let key = this.#keys[this.#keys.length - 1]!.privateKey;
    if (tamper?.unpublishedKey) {
      this.#rogue ??= (await generateKeyPair("RS256")).privateKey;
      key = this.#rogue;
    }
    return new SignJWT(claims).setProtectedHeader(header as never).sign(key);
  }
}
