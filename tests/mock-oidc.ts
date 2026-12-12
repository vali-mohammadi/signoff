import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type CryptoKey, exportJWK, generateKeyPair, type JWK, SignJWT } from 'jose';

/**
 * A small OpenID Connect provider for tests, in this process. It does what a
 * real one does (discovery, authorize, token with a PKCE check, JWKS) and can
 * be told to misbehave in one specific way.
 */
export interface MockProvider {
  issuer: string;
  /** Who "signs in" at the provider. */
  user: { email: string; email_verified: boolean; name: string };
  /** Make the next id token wrong in one way. */
  fault: null | 'nonce' | 'signature' | 'audience' | 'expired' | 'issuer';
  /** Query strings the provider saw at /authorize. */
  authorizeRequests: URLSearchParams[];
  close(): void;
}

export async function startMockProvider(): Promise<MockProvider> {
  const real = await generateKeyPair('RS256');
  const other = await generateKeyPair('RS256');
  const kid = 'test-key-1';
  const jwk: JWK = { ...(await exportJWK(real.publicKey)), kid, alg: 'RS256', use: 'sig' };
  const codes = new Map<
    string,
    { clientId: string; nonce: string; challenge: string; redirectUri: string }
  >();

  const provider: MockProvider = {
    issuer: '',
    user: { email: 'ada@example.com', email_verified: true, name: 'Ada' },
    fault: null,
    authorizeRequests: [],
    close: () => server.close(),
  };

  const json = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', provider.issuer);
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(res, 200, {
        issuer: provider.issuer,
        authorization_endpoint: `${provider.issuer}/authorize`,
        token_endpoint: `${provider.issuer}/token`,
        jwks_uri: `${provider.issuer}/jwks`,
      });
    }
    if (url.pathname === '/jwks') return json(res, 200, { keys: [jwk] });
    if (url.pathname === '/authorize') {
      const q = url.searchParams;
      provider.authorizeRequests.push(q);
      if (q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256') {
        return json(res, 400, { error: 'invalid_request' });
      }
      const code = randomBytes(16).toString('hex');
      codes.set(code, {
        clientId: String(q.get('client_id')),
        nonce: String(q.get('nonce')),
        challenge: String(q.get('code_challenge')),
        redirectUri: String(q.get('redirect_uri')),
      });
      const back = new URL(String(q.get('redirect_uri')));
      back.searchParams.set('code', code);
      back.searchParams.set('state', String(q.get('state')));
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const grant = codes.get(String(form.get('code')));
      codes.delete(String(form.get('code'))); // a code works once
      const verifier = String(form.get('code_verifier'));
      const pkceOk =
        grant && createHash('sha256').update(verifier).digest('base64url') === grant.challenge;
      if (
        !grant ||
        !pkceOk ||
        form.get('redirect_uri') !== grant.redirectUri ||
        form.get('client_id') !== grant.clientId
      ) {
        return json(res, 400, { error: 'invalid_grant' });
      }
      const fault = provider.fault;
      const key: CryptoKey = fault === 'signature' ? other.privateKey : real.privateKey;
      const now = Math.floor(Date.now() / 1000);
      const idToken = await new SignJWT({
        ...provider.user,
        nonce: fault === 'nonce' ? 'a-nonce-from-another-login' : grant.nonce,
      })
        .setProtectedHeader({ alg: 'RS256', kid })
        .setIssuer(fault === 'issuer' ? 'https://evil.example.test' : provider.issuer)
        .setAudience(fault === 'audience' ? 'some-other-app' : grant.clientId)
        .setSubject('user-123')
        .setIssuedAt(fault === 'expired' ? now - 7200 : now)
        .setExpirationTime(fault === 'expired' ? now - 3600 : now + 300)
        .sign(key);
      return json(res, 200, { access_token: 'unused', token_type: 'Bearer', id_token: idToken });
    }
    json(res, 404, { error: 'not_found' });
  });

  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  provider.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return provider;
}
