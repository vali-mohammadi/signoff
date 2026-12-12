import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { CAN, type Desk, type Proposal } from './desk.js';
import { diffStats, lineDiff } from './diff.js';
import { DeskError } from './errors.js';
import type { Identity, Role } from './identity.js';
import { type OidcClient, OidcError, type PendingLogin } from './oidc.js';

/**
 * The human review screen: a small server-rendered page with the pending
 * queue, a diff for each proposal, and approve / reject. It calls the same
 * desk as the MCP server, so the same rules and the same audit log apply.
 */

export type ReviewAuth =
  /** Token mode: whoever opens the page acts as this identity. Local use only. */
  | { mode: 'token'; identity: Identity }
  /** Sign-in mode: OpenID Connect, then verified email to role. */
  | { mode: 'oidc'; client: OidcClient; reviewers: Record<string, Role>; secureCookies: boolean };

interface Session {
  identity: Identity;
  csrf: string;
  expires: number;
  flash?: { kind: 'ok' | 'error'; text: string };
}

const SESSION_COOKIE = 'signoff_session';
const LOGIN_COOKIE = 'signoff_login';
const SESSION_MS = 8 * 60 * 60 * 1000;
const LOGIN_MS = 10 * 60 * 1000;

const token = () => randomBytes(32).toString('base64url');

const esc = (value: unknown): string =>
  String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  );

function readCookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return undefined;
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64_000) throw new Error('form too large');
    chunks.push(chunk as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

export function createReviewServer(desk: Desk, auth: ReviewAuth): Server {
  const sessions = new Map<string, Session>();
  const logins = new Map<string, { pending: PendingLogin; expires: number }>();
  const localSession: Session | null =
    auth.mode === 'token'
      ? { identity: auth.identity, csrf: token(), expires: Number.POSITIVE_INFINITY }
      : null;

  const cookie = (name: string, value: string, maxAgeMs: number): string => {
    // httpOnly: page scripts cannot read it. SameSite=Lax: other sites cannot
    // send it with a POST. Lax, not Strict, because the provider's redirect
    // back to /auth/callback is a cross-site navigation and must carry it.
    const secure = auth.mode === 'oidc' && auth.secureCookies ? '; Secure' : '';
    return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure}`;
  };

  const sessionFor = (req: IncomingMessage): Session | null => {
    if (localSession) return localSession;
    const id = readCookie(req, SESSION_COOKIE);
    const session = id ? sessions.get(id) : undefined;
    if (!id || !session) return null;
    if (session.expires < Date.now()) {
      sessions.delete(id);
      return null;
    }
    return session;
  };

  const send = (
    res: ServerResponse,
    status: number,
    body: string,
    headers: Record<string, string | string[]> = {},
  ) => {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy':
        "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
      ...headers,
    });
    res.end(body);
  };
  const redirect = (
    res: ServerResponse,
    to: string,
    headers: Record<string, string | string[]> = {},
  ) => send(res, 303, '', { location: to, ...headers });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://local');
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /style.css') {
      res.writeHead(200, {
        'content-type': 'text/css; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(CSS);
      return;
    }

    if (auth.mode === 'oidc') {
      if (route === 'GET /login') {
        const { url: target, pending } = auth.client.startLogin();
        const id = token();
        for (const [key, value] of logins) if (value.expires < Date.now()) logins.delete(key);
        logins.set(id, { pending, expires: Date.now() + LOGIN_MS });
        redirect(res, target, { 'set-cookie': cookie(LOGIN_COOKIE, id, LOGIN_MS) });
        return;
      }
      if (route === 'GET /auth/callback') {
        const id = readCookie(req, LOGIN_COOKIE);
        const login = id ? logins.get(id) : undefined;
        if (id) logins.delete(id); // one use only
        const clear = cookie(LOGIN_COOKIE, '', 0);
        if (!login || login.expires < Date.now()) {
          desk.recordAccess(
            { id: 'unknown', role: 'none' },
            'sign_in',
            'PERMISSION_DENIED',
            'no login in progress for this browser',
          );
          send(res, 400, signedOutPage('That sign-in link is not valid any more. Start again.'), {
            'set-cookie': clear,
          });
          return;
        }
        try {
          const user = await auth.client.finishLogin(url.searchParams, login.pending);
          const role = auth.reviewers[user.email];
          if (!role) {
            desk.recordAccess(
              { id: user.email, role: 'none' },
              'sign_in',
              'PERMISSION_DENIED',
              'this email has no role',
            );
            send(
              res,
              403,
              signedOutPage(`${user.email} has no role on this desk. Ask an admin to add it.`),
              { 'set-cookie': clear },
            );
            return;
          }
          const sid = token();
          const identity = { id: user.email, role };
          sessions.set(sid, { identity, csrf: token(), expires: Date.now() + SESSION_MS });
          desk.recordAccess(identity, 'sign_in', 'ok');
          redirect(res, '/', { 'set-cookie': [clear, cookie(SESSION_COOKIE, sid, SESSION_MS)] });
        } catch (error) {
          if (!(error instanceof OidcError)) throw error;
          desk.recordAccess(
            { id: 'unknown', role: 'none' },
            'sign_in',
            'PERMISSION_DENIED',
            error.reason,
          );
          send(res, 400, signedOutPage(`Sign-in failed: ${error.message}.`), {
            'set-cookie': clear,
          });
        }
        return;
      }
    }

    const session = sessionFor(req);
    if (!session) {
      if (req.method === 'GET') send(res, 401, signedOutPage());
      else send(res, 401, signedOutPage('Your session has ended. Sign in again.'));
      return;
    }
    const who = session.identity;

    if (req.method === 'POST') {
      const form = await readForm(req);
      // CSRF: the form must carry the secret that only our own pages contain.
      const given = Buffer.from(form.get('csrf') ?? '');
      const expected = Buffer.from(session.csrf);
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        send(res, 403, signedOutPage('That form was not sent from this page.'));
        return;
      }
      if (url.pathname === '/logout' && auth.mode === 'oidc') {
        const sid = readCookie(req, SESSION_COOKIE);
        if (sid) sessions.delete(sid);
        redirect(res, '/', { 'set-cookie': cookie(SESSION_COOKIE, '', 0) });
        return;
      }
      const match = /^\/proposals\/(\d+)\/review$/.exec(url.pathname);
      const decision = form.get('decision');
      if (match && (decision === 'approve' || decision === 'reject')) {
        const proposalId = Number(match[1]);
        try {
          const result = desk.reviewProposal(who, {
            proposal_id: proposalId,
            decision,
            comment: form.get('comment') ?? '',
          });
          session.flash =
            result.status === 'approved'
              ? {
                  kind: 'ok',
                  text: `Approved proposal #${proposalId}. ${result.document_id} is now at version ${result.published_version}.`,
                }
              : {
                  kind: 'ok',
                  text: `Rejected proposal #${proposalId}. The document did not change.`,
                };
        } catch (error) {
          if (!(error instanceof DeskError)) throw error;
          session.flash = { kind: 'error', text: `${label(error.code)}: ${error.message}` };
        }
        redirect(res, '/');
        return;
      }
      send(res, 404, signedOutPage('Not found.'));
      return;
    }

    const flash = session.flash;
    session.flash = undefined;
    const signOut = auth.mode === 'oidc';
    if (route === 'GET /') {
      const pending = desk.listProposals(who, { status: 'pending', include_base: true });
      send(res, 200, queuePage(who, session.csrf, pending, flash, signOut));
      return;
    }
    if (route === 'GET /audit') {
      try {
        const entries = desk.getAuditLog(who, { limit: 100 });
        send(res, 200, auditPage(who, session.csrf, entries.reverse(), signOut));
      } catch (error) {
        if (!(error instanceof DeskError)) throw error;
        send(
          res,
          403,
          layout(
            who,
            session.csrf,
            'audit',
            `<p class="flash error">${esc(error.message)}</p>`,
            signOut,
          ),
        );
      }
      return;
    }
    send(res, 404, layout(who, session.csrf, '', '<p class="empty">Not found.</p>', signOut));
  }

  return createServer((req, res) => {
    handle(req, res).catch((error) => {
      console.error('signoff review:', error);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('Internal error');
    });
  });
}

const label = (code: string): string =>
  ({
    VERSION_CONFLICT: 'Version conflict',
    SELF_APPROVAL: 'Not allowed',
    PERMISSION_DENIED: 'Not allowed',
    NOT_PENDING: 'Already reviewed',
    NOT_FOUND: 'Not found',
    INVALID_INPUT: 'Invalid',
  })[code] ?? code;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
${body}
</body>
</html>`;
}

function signedOutPage(message?: string): string {
  return page(
    'signoff',
    `<main class="narrow">
<h1 class="brand">signoff</h1>
${message ? `<p class="flash error">${esc(message)}</p>` : '<p class="muted">Sign in to review proposed changes.</p>'}
<p><a class="button primary" href="/login">Sign in</a></p>
</main>`,
  );
}

function layout(
  who: Identity,
  csrf: string,
  active: string,
  body: string,
  signOut: boolean,
): string {
  const tab = (href: string, name: string, text: string) =>
    `<a href="${href}"${active === name ? ' class="active"' : ''}>${text}</a>`;
  return page(
    'signoff review',
    `<header>
<span class="brand">signoff</span>
<nav>${tab('/', 'queue', 'Review queue')}${tab('/audit', 'audit', 'Audit log')}</nav>
<span class="who">${esc(who.id)} <span class="role">${esc(who.role)}</span></span>
${signOut ? `<form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="link">Sign out</button></form>` : ''}
</header>
<main>
${body}
</main>`,
  );
}

function queuePage(
  who: Identity,
  csrf: string,
  pending: Proposal[],
  flash: Session['flash'],
  signOut: boolean,
): string {
  const canReview = CAN.review_proposal.includes(who.role);
  const cards = pending.map((proposal) => {
    const lines = lineDiff(proposal.base_content ?? '', proposal.content);
    const stats = diffStats(lines);
    const stale = proposal.base_version !== proposal.live_version;
    const own = proposal.author === who.id;
    const rows = lines
      .map((line) =>
        line.kind === 'gap'
          ? '<div class="line gap"><span class="mark"></span><span>...</span></div>'
          : `<div class="line ${line.kind}"><span class="mark">${line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ''}</span><span>${esc(line.text) || '&nbsp;'}</span></div>`,
      )
      .join('\n');
    const actions = !canReview
      ? '<p class="muted small">Your role can read the queue but not review.</p>'
      : own
        ? '<p class="muted small">You wrote this proposal, so someone else has to review it.</p>'
        : `<form method="post" action="/proposals/${proposal.id}/review" class="actions">
<input type="hidden" name="csrf" value="${esc(csrf)}">
<input type="text" name="comment" placeholder="Comment (optional)" maxlength="500" aria-label="Comment">
<button class="button primary" name="decision" value="approve">Approve</button>
<button class="button" name="decision" value="reject">Reject</button>
</form>`;
    return `<article class="card" id="proposal-${proposal.id}">
<div class="card-head">
<h2><span class="num">#${proposal.id}</span> ${esc(proposal.document_id)}</h2>
<span class="chip ${stale ? 'warn' : ''}">based on v${proposal.base_version}${stale ? `, live is v${proposal.live_version}` : ''}</span>
<span class="stat"><span class="plus">+${stats.added}</span> <span class="minus">-${stats.removed}</span></span>
</div>
<p class="meta">Proposed by <strong>${esc(proposal.author)}</strong> <span class="role">${esc(proposal.author_role)}</span> at ${esc(proposal.created_at.slice(0, 16).replace('T', ' '))} UTC</p>
${proposal.note ? `<p class="note">${esc(proposal.note)}</p>` : ''}
<div class="diff">
${rows}
</div>
${actions}
</article>`;
  });
  const body = `${flash ? `<p class="flash ${flash.kind}">${esc(flash.text)}</p>` : ''}
<h1>Review queue <span class="count">${pending.length}</span></h1>
${cards.length ? cards.join('\n') : '<p class="empty">Nothing is waiting for review.</p>'}`;
  return layout(who, csrf, 'queue', body, signOut);
}

function auditPage(
  who: Identity,
  csrf: string,
  entries: Array<{
    id: number;
    at: string;
    actor: string;
    role: string;
    action: string;
    document_id: string | null;
    proposal_id: number | null;
    outcome: string;
  }>,
  signOut: boolean,
): string {
  const rows = entries
    .map(
      (entry) => `<tr>
<td class="mono">${esc(entry.at.slice(0, 19).replace('T', ' '))}</td>
<td>${esc(entry.actor)} <span class="role">${esc(entry.role)}</span></td>
<td class="mono">${esc(entry.action)}</td>
<td>${esc([entry.document_id, entry.proposal_id ? `#${entry.proposal_id}` : null].filter(Boolean).join(' '))}</td>
<td><span class="chip ${entry.outcome === 'ok' ? 'good' : 'warn'}">${esc(entry.outcome === 'ok' ? 'ok' : entry.outcome.toLowerCase().replaceAll('_', ' '))}</span></td>
</tr>`,
    )
    .join('\n');
  const body = `<h1>Audit log <span class="count">latest ${entries.length}</span></h1>
<table>
<thead><tr><th>When (UTC)</th><th>Who</th><th>Action</th><th>Target</th><th>Outcome</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`;
  return layout(who, csrf, 'audit', body, signOut);
}

const CSS = `
:root {
  --bg: #f6f5f1; --card: #ffffff; --ink: #1c1b18; --muted: #6d6a62; --line: #e4e1d8;
  --accent: #1f5f4a; --add-bg: #e3f4e7; --add-ink: #14532d; --del-bg: #fbe6e4; --del-ink: #8a1c13;
  --warn-bg: #fdf0d2; --warn-ink: #7a4b00;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
header { display: flex; align-items: center; gap: 24px; padding: 14px 32px; background: var(--card); border-bottom: 1px solid var(--line); }
.brand { font-weight: 700; font-size: 18px; letter-spacing: -0.01em; color: var(--accent); }
nav { display: flex; gap: 4px; flex: 1; }
nav a { padding: 6px 12px; border-radius: 6px; color: var(--muted); text-decoration: none; }
nav a.active { background: var(--bg); color: var(--ink); font-weight: 600; }
.who { color: var(--muted); }
.role { display: inline-block; padding: 0 7px; border: 1px solid var(--line); border-radius: 999px; font-size: 12px; color: var(--muted); }
main { max-width: 920px; margin: 0 auto; padding: 28px 32px 64px; }
main.narrow { max-width: 420px; padding-top: 96px; }
h1 { font-size: 22px; margin: 0 0 18px; letter-spacing: -0.01em; }
.count { font-size: 14px; font-weight: 500; color: var(--muted); margin-left: 6px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 18px 20px; margin-bottom: 18px; }
.card-head { display: flex; align-items: center; gap: 12px; }
.card-head h2 { font-size: 17px; margin: 0; flex: 1; }
.num { color: var(--muted); font-weight: 500; }
.meta { margin: 4px 0 0; color: var(--muted); font-size: 13px; }
.note { margin: 12px 0 0; padding-left: 12px; border-left: 3px solid var(--line); }
.chip { padding: 2px 9px; border-radius: 999px; font-size: 12px; background: var(--bg); color: var(--muted); white-space: nowrap; }
.chip.warn { background: var(--warn-bg); color: var(--warn-ink); }
.chip.good { background: var(--add-bg); color: var(--add-ink); }
.stat { font: 13px ui-monospace, SFMono-Regular, Menlo, monospace; }
.plus { color: var(--add-ink); } .minus { color: var(--del-ink); }
.diff { margin: 14px 0; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; font: 13px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace; }
.line { display: flex; white-space: pre-wrap; word-break: break-word; }
.line .mark { flex: 0 0 28px; text-align: center; color: var(--muted); user-select: none; }
.line.add { background: var(--add-bg); color: var(--add-ink); }
.line.del { background: var(--del-bg); color: var(--del-ink); }
.line.gap { color: var(--muted); background: var(--bg); }
.actions { display: flex; gap: 10px; }
.actions input[type=text] { flex: 1; padding: 8px 10px; border: 1px solid var(--line); border-radius: 7px; font: inherit; }
.button { display: inline-block; padding: 8px 16px; border: 1px solid var(--line); border-radius: 7px; background: var(--card); color: var(--ink); font: inherit; font-weight: 600; cursor: pointer; text-decoration: none; }
.button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.link { border: 0; background: none; color: var(--muted); font: inherit; cursor: pointer; text-decoration: underline; padding: 0; }
.flash { padding: 10px 14px; border-radius: 8px; margin: 0 0 20px; }
.flash.ok { background: var(--add-bg); color: var(--add-ink); }
.flash.error { background: var(--warn-bg); color: var(--warn-ink); }
.empty, .muted { color: var(--muted); }
.small { font-size: 13px; margin: 0; }
table { width: 100%; border-collapse: collapse; background: var(--card); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; font-size: 13px; }
th, td { text-align: left; padding: 8px 12px; border-bottom: 1px solid var(--line); }
th { color: var(--muted); font-weight: 600; background: var(--bg); }
tr:last-child td { border-bottom: 0; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
`;
