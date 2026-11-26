import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from './app.js';
import { openDatabase } from './db.js';
import { AuthStore } from './auth/store.js';
import { ClientRegistry } from './auth/clients.js';
import { ConnectorOAuthProvider } from './auth/provider.js';
import { silentLogger } from './log.js';
import { allTools } from './mcp/tools/index.js';
import { testConfig, testContext } from './test-support.js';

async function start(env: Record<string, string> = {}) {
  const config = testConfig({ BASE_URL: 'http://localhost', ...env });
  const db = openDatabase(':memory:');
  const store = new AuthStore(db);
  const clients = new ClientRegistry(store, { allowedRedirectUris: config.allowedRedirectUris, cimdAllowedHosts: config.cimdAllowedHosts, dcrEnabled: true }, silentLogger);
  const provider = new ConnectorOAuthProvider(store, clients, { mcpUrl: config.mcpUrl, consentPath: '/consent', accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 86400 }, silentLogger);
  const ctx = testContext({ env });
  const app = createApp({ config, log: silentLogger, store, clients, provider, tools: allTools, prim: ctx.prim, referential: ctx.referential, bulk: ctx.bulk, now: ctx.now });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, store, close: () => server.close() };
}

test('MCP needs a bearer token; the home page shows the URL to add; the admin needs the password', async () => {
  const s = await start({ PRIM_API_KEY: '' });
  try {
    assert.equal(await (await fetch(`${s.base}/healthz`)).text(), 'ok');
    const mcp = await fetch(`${s.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(mcp.status, 401);
    assert.match(mcp.headers.get('www-authenticate') ?? '', /resource_metadata/);
    const meta = await (await fetch(`${s.base}/.well-known/oauth-authorization-server`)).json() as { client_id_metadata_document_supported?: boolean };
    assert.equal(meta.client_id_metadata_document_supported, true);
    const home = await (await fetch(`${s.base}/`)).text();
    assert.match(home, /http:\/\/localhost\/mcp/);
    assert.match(home, /PRIM_API_KEY/);
    assert.equal((await fetch(`${s.base}/admin`, { redirect: 'manual' })).status, 302);
    const wrong = await fetch(`${s.base}/admin/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://localhost' }, body: new URLSearchParams({ password: 'nope', next: '/admin' }) });
    assert.equal(wrong.status, 401);
    const login = await fetch(`${s.base}/admin/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://localhost' }, body: new URLSearchParams({ password: 'correct horse battery staple', next: '/admin' }) });
    assert.equal(login.status, 302);
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const admin = await (await fetch(`${s.base}/admin`, { headers: { cookie } })).text();
    assert.match(admin, /no key/);
    assert.match(admin, /Fontenay-aux-Roses/);
  } finally {
    s.close();
  }
});

test('tools/list over MCP with a token lists the six tools', async () => {
  const s = await start();
  try {
    const token = s.store.issueTokenPair({ clientId: 'test', subjectEmail: 'owner', scope: '', resource: 'http://localhost/mcp', accessTtlSeconds: 3600, refreshTtlSeconds: 86400 }).accessToken;
    const res = await fetch(`${s.base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const text = await res.text();
    for (const name of ['next_departures', 'line_status', 'station_status', 'journey', 'planned_works', 'find_stop']) assert.match(text, new RegExp(`"${name}"`));
  } finally {
    s.close();
  }
});
