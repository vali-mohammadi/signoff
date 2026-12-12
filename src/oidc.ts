import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from 'jose';

/**
 * Sign-in for the review screen: OAuth 2.0 authorization code flow with PKCE
 * and OpenID Connect. docs/sign-in.md walks through each step and check.
 */

export interface OidcSettings {
  /** For Google: https://accounts.google.com */
  issuer: string;
  clientId: string;
  /** Optional. Public clients rely on PKCE alone. */
  clientSecret?: string;
  /** Must match the redirect URI registered with the provider. */
  redirectUri: string;
}

/** What the browser's login attempt is bound to. Kept on the server. */
export interface PendingLogin {
  state: string;
  nonce: string;
  codeVerifier: string;
}

export interface VerifiedUser {
  email: string;
  subject: string;
  name?: string;
}

export type OidcFailure =
  | 'provider_error'
  | 'state_mismatch'
  | 'token_exchange_failed'
  | 'invalid_id_token'
  | 'nonce_mismatch'
  | 'email_not_verified';

export class OidcError extends Error {
  constructor(
    readonly reason: OidcFailure,
    message: string,
  ) {
    super(message);
    this.name = 'OidcError';
  }
}

const random = () => randomBytes(32).toString('base64url');

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export class OidcClient {
  private constructor(
    private readonly settings: OidcSettings,
    private readonly endpoints: { authorization: string; token: string },
    private readonly keys: JWTVerifyGetKey,
  ) {}

  /** Read the provider's discovery document and remember where its keys are. */
  static async discover(settings: OidcSettings): Promise<OidcClient> {
    const issuer = settings.issuer.replace(/\/$/, '');
    const response = await fetch(`${issuer}/.well-known/openid-configuration`);
    if (!response.ok) throw new Error(`OIDC discovery failed: HTTP ${response.status}`);
    const meta = (await response.json()) as Record<string, unknown>;
    // The document must describe the issuer we asked for, not some other one.
    if (String(meta.issuer).replace(/\/$/, '') !== issuer) {
      throw new Error(`OIDC discovery: issuer is ${meta.issuer}, expected ${issuer}`);
    }
    for (const key of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
      if (typeof meta[key] !== 'string') throw new Error(`OIDC discovery: ${key} is missing`);
    }
    return new OidcClient(
      { ...settings, issuer: String(meta.issuer) },
      { authorization: String(meta.authorization_endpoint), token: String(meta.token_endpoint) },
      createRemoteJWKSet(new URL(String(meta.jwks_uri))),
    );
  }

  /** Step 1: make fresh secrets and the URL to send the browser to. */
  startLogin(): { url: string; pending: PendingLogin } {
    const pending: PendingLogin = { state: random(), nonce: random(), codeVerifier: random() };
    const url = new URL(this.endpoints.authorization);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.settings.clientId,
      redirect_uri: this.settings.redirectUri,
      scope: 'openid email profile',
      state: pending.state,
      nonce: pending.nonce,
      // PKCE: the provider sees only the hash now and the verifier later.
      code_challenge: createHash('sha256').update(pending.codeVerifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString();
    return { url: url.href, pending };
  }

  /** Step 2: the browser came back. Check everything, then trust the email. */
  async finishLogin(query: URLSearchParams, pending: PendingLogin): Promise<VerifiedUser> {
    if (query.get('error')) {
      throw new OidcError('provider_error', `the provider returned "${query.get('error')}"`);
    }
    const code = query.get('code');
    if (!code || !same(query.get('state') ?? '', pending.state)) {
      throw new OidcError(
        'state_mismatch',
        'this response does not belong to the login you started',
      );
    }

    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.settings.redirectUri,
      client_id: this.settings.clientId,
      code_verifier: pending.codeVerifier,
    });
    if (this.settings.clientSecret) form.set('client_secret', this.settings.clientSecret);
    const response = await fetch(this.endpoints.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form,
    });
    const tokens = (await response.json().catch(() => ({}))) as { id_token?: unknown };
    if (!response.ok || typeof tokens.id_token !== 'string') {
      throw new OidcError(
        'token_exchange_failed',
        `token endpoint answered HTTP ${response.status}`,
      );
    }

    let claims: Record<string, unknown>;
    try {
      // Signature against the provider's published keys, plus issuer,
      // audience (this token was made for us) and expiry.
      const verified = await jwtVerify(tokens.id_token, this.keys, {
        issuer: this.settings.issuer,
        audience: this.settings.clientId,
        algorithms: ['RS256', 'ES256', 'PS256', 'EdDSA'],
        requiredClaims: ['sub', 'exp', 'iat'],
      });
      claims = verified.payload;
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new OidcError('invalid_id_token', `the id token did not verify: ${why}`);
    }
    if (typeof claims.nonce !== 'string' || !same(claims.nonce, pending.nonce)) {
      throw new OidcError('nonce_mismatch', 'the id token was not issued for this login');
    }
    if (typeof claims.email !== 'string' || claims.email_verified !== true) {
      throw new OidcError('email_not_verified', 'the provider did not vouch for an email address');
    }
    return {
      email: claims.email.toLowerCase(),
      subject: String(claims.sub),
      name: typeof claims.name === 'string' ? claims.name : undefined,
    };
  }
}
