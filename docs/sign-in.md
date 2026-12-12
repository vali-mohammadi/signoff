# Sign-in for the review screen

By default the review screen runs in token mode: you start it with `SIGNOFF_TOKEN`, and whoever opens the page on that machine acts as that identity. That is fine on your own laptop and for the demo.

For a shared review screen, signoff can ask people to sign in with Google or any other OpenID Connect provider. The provider says who the person is. signoff decides what that person may do.

## Set it up

1. Register a web application with your provider. Set the redirect URI to `http://localhost:4700/auth/callback` (or your own host).
2. Map emails to roles in `signoff.config.json`:

```json
{ "reviewers": { "maya@example.com": "editor", "sam@example.com": "admin" } }
```

3. Start the review screen with these variables:

```bash
export SIGNOFF_OIDC_ISSUER=https://accounts.google.com
export SIGNOFF_OIDC_CLIENT_ID=...            # from the provider
export SIGNOFF_OIDC_CLIENT_SECRET=...        # from the provider, if it gave you one
export SIGNOFF_OIDC_REDIRECT_URI=http://localhost:4700/auth/callback   # optional, this is the default
signoff review
```

No secret is stored in the repository or in the config file. Agents keep using tokens. Sign-in is for people.

## The flow

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as signoff
    participant P as Provider
    B->>S: GET /login
    S-->>B: redirect to provider (state, nonce, code_challenge) + login cookie
    B->>P: sign in
    P-->>B: redirect to /auth/callback?code=...&state=...
    B->>S: GET /auth/callback (with login cookie)
    S->>P: POST token endpoint (code, code_verifier)
    P-->>S: id token (signed JWT)
    S->>S: verify signature, issuer, audience, expiry, nonce, email
    S-->>B: session cookie, redirect to /
```

This is the OAuth 2.0 authorization code flow with PKCE, plus OpenID Connect for the identity part.

## Each check, and what it stops

**state.** signoff makes a random value, keeps it on the server under a short-lived cookie, and sends it to the provider. The provider sends it back. The callback is accepted only when the two match, in the browser that started the login, and only once.
Stops: an attacker who sends you a link to `/auth/callback?code=THEIR_CODE`. Without this check your browser would be signed in as the attacker, and what you do next would happen under their name (login CSRF).

**PKCE (code_verifier and code_challenge).** signoff makes a second random value, the verifier. It sends only the SHA-256 hash of it (the challenge) with the first redirect, and the verifier itself only when it swaps the code for tokens, server to server.
Stops: someone who steals the code from the redirect URL. The code is useless without the verifier, and the verifier never passed through the browser.

**The code is swapped server to server.** The browser only ever carries a one-time code. The id token travels from the provider to signoff directly.

**Signature, against the provider's JWKS.** The id token is a JWT signed with the provider's private key. signoff downloads the matching public keys from the provider's JWKS URL (found through the discovery document) and verifies the signature.
Stops: a forged token. Anyone can write JSON that says "email: maya@example.com". Only the provider can sign it.

**Issuer (`iss`).** Must be the provider signoff was configured with.
Stops: a valid token from a different provider.

**Audience (`aud`).** Must be signoff's own client id.
Stops: a real token that the same provider issued to another application. Without this check, any site where you "Sign in with Google" could reuse your token to get into signoff.

**Expiry (`exp`).** Stops an old token.

**nonce.** A third random value. signoff sends it with the first redirect, and the provider copies it into the id token.
Stops: a valid id token from a different login being replayed into this one. state protects the redirect. nonce ties the token itself to this login.

**email_verified.** Must be true.
Stops: an account at the provider that claims an email address its owner never confirmed.

**Email to role.** The verified email is looked up in `reviewers`. No entry, no session.
This is the line between authentication (the provider says who you are) and authorization (signoff says what you may do). A valid Google account is not a permission.

Every sign-in, accepted or refused, is written to the audit log with the reason.

## The session cookie

After a good sign-in signoff makes a random session id, keeps the session on the server, and sets the cookie:

- `HttpOnly`: scripts on the page cannot read it, so a script injection cannot steal the session.
- `SameSite=Lax`: other sites cannot make the browser send it with a POST. It is `Lax` and not `Strict` because the login cookie has to survive the redirect back from the provider, which is a cross-site navigation.
- `Secure` when the redirect URI is https.
- 8 hours, then sign in again.

Each form also carries a random CSRF token that is checked on every POST, and the pages are sent with a Content-Security-Policy that allows no scripts at all.

## What the tests cover

`tests/web.test.ts` runs the whole flow against a small OpenID Connect provider that lives in the test process (`tests/mock-oidc.ts`). It has discovery, an authorize endpoint, a token endpoint that enforces PKCE, and a JWKS endpoint, and it can be told to misbehave in one way at a time.

- happy path: sign in, session cookie is `HttpOnly` and `SameSite=Lax`, the session can approve a proposal, sign out ends it;
- the callback URL cannot be used twice;
- wrong state is refused;
- a callback in a browser that did not start the login is refused;
- an id token with a wrong nonce, a bad signature, a wrong audience, a wrong issuer, or past its expiry is refused;
- a verified email with no role is refused with 403;
- an unverified email is refused even when it has a role.

## Limits

- I tested against the mock provider only. I have not run it against Google or another real provider.
- Sessions are kept in memory. Restarting the review screen signs everyone out, and it runs as one process.
- There is no refresh token and no single sign-out. If someone is removed from `reviewers`, their open session lasts until it expires or the process restarts.
- I use the `jose` library for JWT and JWKS, and wrote the rest of the flow by hand so each step is visible in `src/oidc.ts`. For production I would use a certified client library such as `openid-client`.
