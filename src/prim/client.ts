/**
 * PRIM API client: one place for the key, timeouts, caching and the daily quotas.
 *
 * - Every response is cached for the TTL the caller gives; identical requests in flight share one call.
 * - Expired entries are kept a while longer: when PRIM is down or the quota is used up, the last answer is
 *   served instead, marked stale with its age.
 * - Texts are asked for in French (without Accept-Language the gateway may answer in English).
 * - Each PRIM API has its own daily counter, read from the X-RateLimit-* headers. Once one is at zero (or a
 *   429 came back) that API is not called again until the counter resets, so the quota is never hammered.
 */
import type { Logger } from '../log.js';

export type PrimErrorKind = 'no_key' | 'auth' | 'quota' | 'not_found' | 'bad_request' | 'unavailable';

export class PrimError extends Error {
  constructor(
    readonly kind: PrimErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'PrimError';
  }
}

export interface QuotaState {
  limit: number | undefined;
  remaining: number | undefined;
  /** Unix ms when the counter starts again. */
  resetsAt: number | undefined;
  /** Unix ms of the last response that carried the headers. */
  seenAt: number;
}

export interface Fetched<T> {
  data: T;
  /** Unix ms when PRIM answered. */
  fetchedAt: number;
  /** True when this is an expired copy served because PRIM could not be called. */
  stale: boolean;
}

export interface PrimClientOptions {
  apiKey: string | undefined;
  baseUrl: string;
  log: Logger;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Most entries kept in the cache (largest responses are around 1.5 MB). */
  maxEntries?: number;
  /** How long an expired entry may still be served as stale. */
  staleForMs?: number;
}

interface Entry {
  data: unknown;
  fetchedAt: number;
  expiresAt: number;
}

/** Which quota counter a path draws from (the gateway counts each API separately). */
export function quotaBucket(path: string): string {
  const p = path.replace(/^\/+/, '');
  if (p.startsWith('v2/navitia/')) return /(^|\/)line_reports(\/|$|\?)/.test(p) ? 'navitia-line-reports' : 'navitia';
  return p.split(/[/?]/)[0] ?? p;
}

const BUCKET_LABELS: Record<string, string> = {
  'stop-monitoring': 'prochains passages',
  'general-message': 'messages info trafic',
  'estimated-timetable': 'horaires estimés',
  disruptions_bulk: 'perturbations',
  navitia: 'calculateur d’itinéraires',
  'navitia-line-reports': 'rapports de lignes',
  velib: 'Vélib’',
};

export function bucketLabel(bucket: string): string {
  return BUCKET_LABELS[bucket] ?? bucket;
}

export class PrimClient {
  private readonly cache = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<Fetched<unknown>>>();
  readonly quotas = new Map<string, QuotaState>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly opts: PrimClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  get configured(): boolean {
    return Boolean(this.opts.apiKey);
  }

  /** GET a PRIM path (relative to the marketplace base) as JSON, cached for ttlSeconds. */
  async get<T>(path: string, params: Record<string, string | number | string[] | undefined>, ttlSeconds: number): Promise<Fetched<T>> {
    const url = this.url(path, params);
    const at = this.now();
    const hit = this.cache.get(url);
    if (hit && hit.expiresAt > at) return { data: hit.data as T, fetchedAt: hit.fetchedAt, stale: false };
    const running = this.inflight.get(url);
    if (running) return running as Promise<Fetched<T>>;
    const p = this.fetchFresh(url, path, ttlSeconds).catch((err: unknown) => {
      const old = this.cache.get(url);
      const staleFor = this.opts.staleForMs ?? 30 * 60_000;
      if (old && err instanceof PrimError && (err.kind === 'quota' || err.kind === 'unavailable') && this.now() - old.fetchedAt < staleFor) {
        this.opts.log.info('prim stale answer served', { bucket: quotaBucket(path), reason: err.kind });
        return { data: old.data, fetchedAt: old.fetchedAt, stale: true };
      }
      throw err;
    });
    this.inflight.set(url, p);
    try {
      return (await p) as Fetched<T>;
    } finally {
      this.inflight.delete(url);
    }
  }

  private url(path: string, params: Record<string, string | number | string[] | undefined>): string {
    const u = new URL(`${this.opts.baseUrl}/${path.replace(/^\/+/, '')}`);
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) for (const item of v) u.searchParams.append(k, item);
      else u.searchParams.set(k, String(v));
    }
    return u.href;
  }

  private exhausted(bucket: string): QuotaState | undefined {
    const q = this.quotas.get(bucket);
    if (!q || q.remaining === undefined || q.remaining > 0) return undefined;
    if (q.resetsAt !== undefined && this.now() >= q.resetsAt) return undefined;
    return q;
  }

  private async fetchFresh(url: string, path: string, ttlSeconds: number): Promise<Fetched<unknown>> {
    if (!this.opts.apiKey) throw new PrimError('no_key', 'Aucune clé PRIM n’est configurée sur ce serveur (variable PRIM_API_KEY). Crée un jeton gratuit sur prim.iledefrance-mobilites.fr → Mon compte → Mes jetons d’API.');
    const bucket = quotaBucket(path);
    const out = this.exhausted(bucket);
    if (out) throw quotaError(bucket, out.resetsAt);
    const started = this.now();
    let res: Response;
    try {
      res = await this.fetchImpl(url, { headers: { apikey: this.opts.apiKey, accept: 'application/json', 'accept-language': 'fr-FR,fr;q=0.9' }, signal: AbortSignal.timeout(this.opts.timeoutMs ?? 20_000) });
    } catch (err) {
      this.opts.log.warn('prim unreachable', { bucket, error: err instanceof Error ? err.name : 'error' });
      throw new PrimError('unavailable', 'PRIM (Île-de-France Mobilités) ne répond pas pour le moment. Réessaie dans une minute.');
    }
    this.readQuota(bucket, res.headers);
    this.opts.log.info('prim call', { bucket, status: res.status, ms: this.now() - started, remaining: this.quotas.get(bucket)?.remaining });
    if (res.status === 429) {
      const q = this.quotas.get(bucket) ?? { limit: undefined, remaining: 0, resetsAt: undefined, seenAt: this.now() };
      q.remaining = 0;
      q.resetsAt ??= nextMidnightUtc(this.now());
      this.quotas.set(bucket, q);
      throw quotaError(bucket, q.resetsAt);
    }
    if (res.status === 401 || res.status === 403) {
      const body = await res.text().catch(() => '');
      // Unknown paths come back as a 403 HTML page from the gateway's firewall, not as a key problem.
      if (res.status === 403 && /<html/i.test(body)) throw new PrimError('not_found', 'Cette donnée n’existe pas sur PRIM.');
      throw new PrimError('auth', 'PRIM refuse la clé API (jeton invalide ou régénéré). Mets à jour PRIM_API_KEY avec le jeton actuel de ton compte PRIM.');
    }
    if (res.status === 404) throw new PrimError('not_found', 'PRIM ne connaît pas cet objet (arrêt, ligne ou itinéraire introuvable).');
    if (res.status === 400) {
      const msg = await res.text().catch(() => '');
      throw new PrimError('bad_request', `PRIM refuse la requête${msg ? `: ${msg.slice(0, 200)}` : ''}.`);
    }
    if (!res.ok) throw new PrimError('unavailable', `PRIM a répondu ${res.status}. Réessaie dans une minute.`);
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new PrimError('unavailable', 'PRIM a renvoyé une réponse illisible. Réessaie dans une minute.');
    }
    const fetchedAt = this.now();
    if (ttlSeconds > 0) this.store(url, { data, fetchedAt, expiresAt: fetchedAt + ttlSeconds * 1000 });
    return { data, fetchedAt, stale: false };
  }

  private store(url: string, entry: Entry): void {
    this.cache.delete(url);
    this.cache.set(url, entry);
    const max = this.opts.maxEntries ?? 300;
    while (this.cache.size > max) this.cache.delete(this.cache.keys().next().value!);
  }

  private readQuota(bucket: string, h: Headers): void {
    const num = (name: string) => {
      const v = h.get(name);
      const n = v === null ? NaN : Number(v);
      return Number.isFinite(n) ? n : undefined;
    };
    const remaining = num('x-ratelimit-remaining-day') ?? num('ratelimit-remaining');
    const limit = num('x-ratelimit-limit-day') ?? num('ratelimit-limit');
    if (remaining === undefined && limit === undefined) return;
    const reset = num('ratelimit-reset');
    this.quotas.set(bucket, { limit, remaining, resetsAt: reset !== undefined ? this.now() + reset * 1000 : nextMidnightUtc(this.now()), seenAt: this.now() });
  }

  /** Drops cached answers (tests, or after the key changed). */
  clear(): void {
    this.cache.clear();
  }
}

function nextMidnightUtc(at: number): number {
  const d = new Date(at);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

function quotaError(bucket: string, resetsAt: number | undefined): PrimError {
  const when = resetsAt
    ? new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' }).format(new Date(resetsAt))
    : undefined;
  return new PrimError('quota', `Quota PRIM du jour épuisé pour les ${bucketLabel(bucket)}${when ? ` ; il repart à ${when}` : ''}. On peut demander un quota plus élevé sur prim.iledefrance-mobilites.fr (Ma consommation API).`);
}
