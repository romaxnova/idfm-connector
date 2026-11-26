/**
 * Test helpers: a fake PRIM / open-data server answering with recorded responses (test/fixtures), and a
 * ready-made ToolContext at the time those responses were recorded.
 */
import { readFileSync } from 'node:fs';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { loadConfig, type Config } from './config.js';
import { silentLogger } from './log.js';
import type { ToolContext, ToolDefinition } from './mcp/registry.js';
import { runTool } from './mcp/server.js';
import { PrimClient } from './prim/client.js';
import { BulkFeed } from './prim/idfm.js';
import { ReferentialStore } from './prim/referential.js';

/** When the fixtures were recorded (Thursday 26 November 2026, 23:30 in Paris). */
export const RECORDED_AT = new Date('2026-11-26T22:30:00Z');

export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../test/fixtures/${name}`, import.meta.url), 'utf8'));
}

export function testEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    BASE_URL: 'https://idfm.test',
    ADMIN_PASSWORD: 'correct horse battery staple',
    PRIM_API_KEY: 'test-key',
    HOME_STOP: 'Fontenay-aux-Roses',
    HOME_LINE: 'RER B',
    DB_PATH: ':memory:',
    LOG_LEVEL: 'error',
    ...overrides,
  };
}

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig(testEnv(overrides));
}

/** One recorded answer: which URL it serves (substring or test) and what comes back. */
export interface Route {
  match: (url: URL) => boolean;
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
}

/** The fixture each PRIM endpoint answers with, and the open-data referential. */
export function defaultRoutes(): Route[] {
  const ref = fixture('referential.json') as { zones: string[][]; stops: string[][]; stopLines: string[][]; lines: string[][] };
  const rows = (name: string): unknown[] => {
    if (name === 'zones-d-arrets') return ref.zones.map(([zdaid, zdaname, zdcid, zdatype, zdatown]) => ({ zdaid, zdaname, zdcid, zdatype, zdatown }));
    if (name === 'arrets') return ref.stops.map(([arrid, zdaid]) => ({ arrid, zdaid }));
    if (name === 'arrets-lignes') return ref.stopLines.map(([stop_id, id]) => ({ stop_id, id }));
    return ref.lines.map(([id_line, shortname_line, name_line, transportmode, transportsubmode, networkname]) => ({ id_line, shortname_line, name_line, transportmode, transportsubmode, networkname: networkname || null }));
  };
  const dataset = (url: URL) => /\/catalog\/datasets\/([^/]+)\/exports/.exec(url.pathname)?.[1];
  return [
    ...['zones-d-arrets', 'arrets', 'arrets-lignes', 'referentiel-des-lignes'].map((name) => ({ match: (u: URL) => dataset(u) === name, body: rows(name) })),
    { match: (u) => u.pathname.endsWith('/stop-monitoring') && u.searchParams.get('MonitoringRef') === 'STIF:StopArea:SP:43125:', body: fixture('siri-stop-monitoring-fontenay.json') },
    { match: (u) => u.pathname.endsWith('/stop-monitoring') && u.searchParams.get('MonitoringRef') === 'STIF:StopArea:SP:45102:', body: fixture('siri-stop-monitoring-chatelet-rer-a.json') },
    { match: (u) => u.pathname.endsWith('/stop-monitoring'), body: fixture('siri-stop-monitoring-empty.json') },
    { match: (u) => u.pathname.endsWith('/disruptions_bulk/disruptions/v2'), body: fixture('disruptions-bulk.json') },
    { match: (u) => u.pathname.includes('/v2/navitia/stop_areas/') && u.pathname.endsWith('/line_reports'), body: fixture('navitia-stop-area-line-reports.json') },
    { match: (u) => u.pathname.endsWith('/v2/navitia/journeys'), body: fixture('navitia-journeys.json') },
    { match: (u) => u.pathname.endsWith('/v2/navitia/places'), body: fixture('navitia-places-tour-eiffel.json') },
  ];
}

/** A fetch that serves routes and records every URL asked for. */
export function fakeFetch(routes: Route[] = defaultRoutes()) {
  const calls: URL[] = [];
  const remaining = new Map<string, number>();
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    calls.push(url);
    const route = routes.find((r) => r.match(url));
    if (!route) return new Response('<html>Attention Required! | Cloudflare</html>', { status: 403, headers: { 'content-type': 'text/html' } });
    const headers = new Headers({ 'content-type': 'application/json', ...route.headers });
    const isPrim = url.pathname.includes('/marketplace/');
    if (isPrim) {
      if (new Headers(init?.headers).get('apikey') !== 'test-key') return new Response('{"message":"Unauthorized"}', { status: 401 });
      const bucket = url.pathname.split('/marketplace/')[1]!.split('/')[0]!;
      const left = (remaining.get(bucket) ?? 1000) - 1;
      remaining.set(bucket, left);
      if (!headers.has('x-ratelimit-remaining-day')) {
        headers.set('x-ratelimit-limit-day', '1000');
        headers.set('x-ratelimit-remaining-day', String(left));
        headers.set('ratelimit-reset', '5400');
      }
    }
    return new Response(JSON.stringify(route.body), { status: route.status ?? 200, headers });
  }) as typeof fetch;
  return { impl, calls };
}

export function testContext(opts: { routes?: Route[]; env?: Record<string, string>; now?: Date } = {}): ToolContext & { calls: URL[] } {
  const config = testConfig(opts.env);
  const { impl, calls } = fakeFetch(opts.routes);
  const at = opts.now ?? RECORDED_AT;
  const prim = new PrimClient({ apiKey: config.primApiKey, baseUrl: config.primBaseUrl, log: silentLogger, fetchImpl: impl, now: () => at.getTime() });
  const referential = new ReferentialStore({ baseUrl: config.opendataBaseUrl, cachePath: undefined, refreshHours: 24, log: silentLogger, fetchImpl: impl, now: () => at.getTime() });
  return { config, log: silentLogger, prim, referential, bulk: new BulkFeed(prim, config.cache), now: () => at, calls };
}

/** Runs a tool as the MCP server would, and returns its text. */
export async function call(def: ToolDefinition<any>, args: Record<string, unknown>, ctx: ToolContext): Promise<{ text: string; isError: boolean; result: CallToolResult }> {
  const result = await runTool(def as ToolDefinition, args, ctx);
  const text = result.content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
  return { text, isError: Boolean(result.isError), result };
}
