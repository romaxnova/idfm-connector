/**
 * Browser routes: the landing page (what is left to set up), owner sign-in (ADMIN_PASSWORD), the consent
 * screen for Claude, and the admin page (PRIM key and quotas, stops data, home station, Claude's access).
 */
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { Config } from '../config.js';
import type { AuthStore } from '../auth/store.js';
import type { ConnectorOAuthProvider } from '../auth/provider.js';
import type { ClientRegistry } from '../auth/clients.js';
import { attachSession, clearSessionCookie, requireSameOrigin, setSessionCookie } from '../auth/session.js';
import { constantTimeEqual, sha256Hex } from '../crypto.js';
import type { Logger } from '../log.js';
import { bucketLabel, type PrimClient } from '../prim/client.js';
import type { ReferentialStore } from '../prim/referential.js';
import { esc, fmtTime, page } from './html.js';
import { memoryReport } from '../memory.js';

export interface WebDeps {
  config: Config;
  store: AuthStore;
  clients: ClientRegistry;
  provider: ConnectorOAuthProvider;
  log: Logger;
  prim: PrimClient;
  referential: ReferentialStore;
}

/** Who approved Claude: there is one owner, signed in with the admin password. */
export const OWNER = 'owner';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Only relative paths on this site may be used as a post-login destination. */
export function safeNext(v: unknown): string {
  const s = str(v);
  return /^\/(?!\/)[\w\-./?=&%+]*$/.test(s) && s.length < 512 ? s : '/admin';
}

export function passwordMatches(given: string, expected: string): boolean {
  // Hashing first keeps the comparison constant-time whatever the lengths.
  return constantTimeEqual(sha256Hex(given), sha256Hex(expected));
}

export function createWebRouter(d: WebDeps): Router {
  const r = Router();
  const secure = d.config.baseUrl.protocol === 'https:';
  const form = express.urlencoded({ extended: false, limit: '16kb' });
  const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false });
  // Password guesses: a handful per quarter hour from one address.
  const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, skipSuccessfulRequests: true });

  r.use(attachSession(d.store));
  r.use(requireSameOrigin(d.config.baseUrl.origin));
  r.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const fail = (res: Response, status: number, message: string, signedIn = false) =>
    res.status(status).send(page({ title: status >= 500 ? 'Something went wrong' : 'Cannot continue', body: `<div class="alert error">${esc(message)}</div><p><a href="/admin">Back to admin</a></p>`, ...(signedIn ? { signedInAs: OWNER } : {}) }));

  const requireOwner = (req: Request, res: Response, next: NextFunction) => {
    if (req.session) return next();
    if (req.method === 'GET') {
      res.redirect(302, `/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
      return;
    }
    fail(res, 403, 'Your session has expired. Sign in again.');
  };

  r.get('/', (req, res) => {
    res.send(
      page({
        title: d.config.serverName,
        body: `${storageBanner()}${keyBanner()}<p>Live Île-de-France public transport for Claude: next departures, line status, works, lifts and itineraries, from Île-de-France Mobilités (PRIM).</p>
<div class="card"><h2>Add it to Claude</h2><p>Settings → Connectors → <strong>Add custom connector</strong>, and paste:</p><p><code>${esc(d.config.mcpUrl.href)}</code></p><p class="muted">Claude then opens a page here asking for this server's admin password, once.</p></div>
<p><a class="btn" href="/admin">Open admin</a></p><p class="muted"><a href="/privacy">Privacy</a></p>`,
        ...(req.session ? { signedInAs: OWNER } : {}),
      }),
    );
  });

  r.get('/privacy', (_req, res) => {
    res.send(
      page({
        title: 'Privacy',
        body: `<p>This server answers questions about public transport in Île-de-France. It calls Île-de-France Mobilités (PRIM, with the owner's API key) and IDFM's open-data portal, and nothing else. It stores no personal data: only the list of stops and lines, and what is needed to keep Claude connected (random tokens, stored as hashes). The stations and journeys asked about are not logged.</p>`,
      }),
    );
  });

  // ---- Owner sign-in ----
  r.get('/admin/login', limiter, (req, res) => {
    if (req.session) return res.redirect(302, safeNext(req.query['next']));
    const next = safeNext(req.query['next']);
    res.send(
      page({
        title: 'Sign in',
        body: `<form class="card" method="post" action="/admin/login"><input type="hidden" name="next" value="${esc(next)}">
<label>Admin password<br><input type="password" name="password" autocomplete="current-password" required autofocus></label>
<div class="row"><button class="primary" type="submit">Sign in</button></div>
<p class="muted">The password is the <code>ADMIN_PASSWORD</code> variable in this server's settings (on Railway: the service, then Variables).</p></form>`,
      }),
    );
  });

  r.post('/admin/login', loginLimiter, form, (req, res) => {
    const next = safeNext(req.body?.next);
    if (!passwordMatches(str(req.body?.password), d.config.adminPassword)) {
      d.log.warn('owner sign-in refused: wrong password');
      res.status(401).send(page({ title: 'Sign in', body: `<div class="alert error">Wrong password.</div><p><a href="/admin/login?next=${encodeURIComponent(next)}">Try again</a></p>` }));
      return;
    }
    const id = d.store.createSession(OWNER);
    setSessionCookie(res, id, secure);
    d.log.info('owner signed in');
    res.redirect(302, next);
  });

  r.post('/admin/logout', (req, res) => {
    if (req.session) d.store.revokeSession(req.session.id);
    clearSessionCookie(res, secure);
    res.redirect(302, '/');
  });

  // ---- Admin ----
  r.get('/admin', limiter, requireOwner, (req, res) => {
    res.send(
      page({
        title: d.config.serverName,
        signedInAs: OWNER,
        body: `${storageBanner()}${flash(str(req.query['done']))}${primCard()}${homeCard()}${referentialCard()}${claudeCard()}${serverCard()}`,
      }),
    );
  });

  r.post('/admin/revoke', limiter, requireOwner, form, (req, res) => {
    const family = str(req.body?.family);
    if (family) d.store.revokeFamily(family);
    res.redirect(303, '/admin?done=revoked');
  });

  r.post('/admin/referential', limiter, requireOwner, async (_req, res) => {
    try {
      await d.referential.refresh();
      res.redirect(303, '/admin?done=referential');
    } catch (err) {
      res.redirect(303, `/admin?done=${encodeURIComponent(`error:${err instanceof Error ? err.message : String(err)}`)}`);
    }
  });

  // ---- Consent for Claude (OAuth) ----
  r.get('/consent', limiter, requireOwner, async (req, res) => {
    const id = str(req.query['req']);
    const ar = id ? d.store.getAuthorizationRequest(id) : undefined;
    if (!ar) return fail(res, 400, 'This authorization request has expired. Go back to Claude and connect again.', true);
    const client = await d.clients.getClient(ar.clientId);
    const redirect = new URL(ar.redirectUri);
    const loopback = LOOPBACK_HOSTS.has(redirect.hostname);
    res.send(
      page({
        title: 'Authorize Claude',
        signedInAs: OWNER,
        body: `<div class="card"><p><strong>${esc(client?.client_name ?? 'An OAuth client')}</strong> wants to use ${esc(d.config.serverName)}: next departures, line status, works and itineraries in Île-de-France, with this server's PRIM key and quota.</p>
<p>After approval the browser is sent to <code>${esc(redirect.origin + redirect.pathname)}</code>.</p>
${loopback ? '<div class="alert warn">The redirect goes to a program on this computer (loopback address). Only approve if you just started this from Claude Code or another local MCP client.</div>' : ''}
<p class="muted">Client id: <code>${esc(ar.clientId)}</code></p>
<form method="post" action="/consent"><input type="hidden" name="req" value="${esc(ar.id)}">
<button class="primary" type="submit" name="decision" value="approve">Approve</button> <button type="submit" name="decision" value="deny">Deny</button></form></div>`,
      }),
    );
  });

  r.post('/consent', limiter, requireOwner, form, (req, res) => {
    const id = str(req.body?.req);
    const decision = str(req.body?.decision);
    const url = decision === 'approve' ? d.provider.approve(id, OWNER) : d.provider.deny(id);
    if (!url) return fail(res, 400, 'This authorization request has expired. Go back to Claude and connect again.', true);
    res.redirect(302, url);
  });

  // ---- page parts ----

  function flash(done: string): string {
    if (done === 'revoked') return '<div class="alert">Access revoked: that client must connect again.</div>';
    if (done === 'referential') return '<div class="alert">Stops and lines downloaded again.</div>';
    if (done.startsWith('error:')) return `<div class="alert error">${esc(done.slice(6, 400))}</div>`;
    return '';
  }

  function keyBanner(): string {
    return d.prim.configured
      ? ''
      : `<div class="alert warn">No PRIM key yet: set the <code>PRIM_API_KEY</code> variable. Create a free account on <a href="https://prim.iledefrance-mobilites.fr" rel="noreferrer">prim.iledefrance-mobilites.fr</a>, then generate a token under your account's API tokens (<em>Mes jetons d'API</em>) and paste it there.</div>`;
  }

  function primCard(): string {
    const rows = [...d.prim.quotas.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([bucket, q]) => `<tr><td>${esc(bucketLabel(bucket))}</td><td>${q.remaining ?? '?'} / ${q.limit ?? '?'}</td><td>${q.resetsAt ? esc(fmtTime(Math.floor(q.resetsAt / 1000))) : '—'}</td></tr>`)
      .join('');
    return `<div class="card"><h2>PRIM ${d.prim.configured ? '<span class="badge">key set</span>' : '<span class="badge warn">no key</span>'}</h2>${keyBanner()}
${rows ? `<table><tr><th>API</th><th>Left today</th><th>Resets</th></tr>${rows}</table>` : '<p class="muted">No call made since the server started: quotas show here after the first ones.</p>'}
<p class="muted">Each PRIM API has its own daily quota (1,000 calls a day for a new token). Answers are cached (departures ${d.config.cache.departuresSeconds} s, info trafic ${d.config.cache.disruptionsSeconds} s, itineraries ${d.config.cache.journeySeconds} s). Higher quotas can be requested on PRIM, under Ma consommation API.</p></div>`;
  }

  function homeCard(): string {
    return `<div class="card"><h2>Home</h2><p>Station: <strong>${esc(d.config.homeStop ?? 'not set')}</strong>${d.config.homeLine ? ` · line <strong>${esc(d.config.homeLine)}</strong>` : ''}</p><p class="muted">Used when Claude asks without naming a station or line. Change <code>HOME_STOP</code> and <code>HOME_LINE</code> in the server variables.</p></div>`;
  }

  function referentialCard(): string {
    const at = d.referential.loadedAt;
    return `<div class="card"><h2>Stops and lines</h2><p>${at ? `Downloaded ${esc(fmtTime(Math.floor(at / 1000)))} from IDFM open data; refreshed every ${d.config.cache.referentialHours} h.` : 'Not downloaded yet: it is fetched at the first question (about 20 seconds).'}</p>
<form method="post" action="/admin/referential"><button type="submit">Download again now</button></form></div>`;
  }

  function claudeCard(): string {
    const families = d.store.listTokenFamilies();
    const rows = families
      .map((f) => `<tr><td><code>${esc(f.clientId.slice(0, 48))}</code></td><td>${esc(fmtTime(f.createdAt))}</td><td><form method="post" action="/admin/revoke" class="inline"><input type="hidden" name="family" value="${esc(f.familyId)}"><button class="danger" type="submit">Revoke</button></form></td></tr>`)
      .join('');
    return `<div class="card"><h2>Claude</h2><p>In Claude: Settings → Connectors → <strong>Add custom connector</strong>, and paste <code>${esc(d.config.mcpUrl.href)}</code>. Claude then sends you here to approve it.</p>
${families.length ? `<table><tr><th>Connected client</th><th>Since</th><th></th></tr>${rows}</table>` : '<p class="muted">No client connected yet.</p>'}</div>`;
  }

  function serverCard(): string {
    const m = memoryReport();
    const hours = Math.floor(process.uptime() / 3600);
    const up = hours >= 48 ? `${Math.floor(hours / 24)} days` : hours >= 1 ? `${hours} h` : `${Math.max(1, Math.round(process.uptime() / 60))} min`;
    return `<div class="card muted">Memory: ${m.rssMb} MB${m.containerMb !== undefined ? ` (container ${m.containerMb} MB)` : ''} · running for ${up}</div>`;
  }

  function storageBanner(): string {
    return d.config.storageWarning ? `<div class="alert error">${esc(d.config.storageWarning)}</div>` : '';
  }

  return r;
}
