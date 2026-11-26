/**
 * Stops and lines of Île-de-France, from IDFM's open data (no key, no PRIM quota): downloaded once a
 * day, kept on the data volume so a restart needs no download, and indexed for name search.
 *
 * Identifiers (see docs/API_NOTES.md §3):
 *   station  = zone de correspondance (ZdC)  → Navitia stop_area:IDFM:<zdc>
 *   zone     = zone d'arrêt (ZdA), one mode  → SIRI STIF:StopArea:SP:<zda>:
 *   line     = C01743                        → SIRI STIF:Line::C01743:, Navitia line:IDFM:C01743
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Logger } from '../log.js';
import { PrimError } from './client.js';
import { matchScore, normalize } from './text.js';

export type LineMode = 'rer' | 'transilien' | 'ter' | 'metro' | 'tram' | 'bus' | 'shuttle' | 'cable' | 'other';

export interface Line {
  id: string;
  code: string;
  name: string;
  mode: LineMode;
  network: string | undefined;
  /** "RER B", "Métro 4", "Tram T3a", "Bus 128 (Rive Gauche)". */
  label: string;
}

export type ZoneType = 'rail' | 'metro' | 'tram' | 'bus' | 'other';

export interface Zone {
  id: string;
  name: string;
  type: ZoneType;
  stationId: string;
  town: string;
  lineIds: string[];
}

export interface Station {
  id: string;
  name: string;
  town: string;
  zones: Zone[];
  lineIds: string[];
  /** rail 3, metro 2, tram 1, bus 0: breaks ties in searches towards the bigger station. */
  rank: number;
  keys: string[];
}

/** Rows as kept on disk (compact arrays, field order fixed). */
interface RawData {
  version: 1;
  fetchedAt: number;
  /** [zdaid, name, zdcid, zdatype, town] */
  zones: [string, string, string, string, string][];
  /** [arrid, zdaid] */
  stops: [string, string][];
  /** [stop_id, line id] from arrets-lignes */
  stopLines: [string, string][];
  /** [id_line, shortname, name, transportmode, transportsubmode, networkname] */
  lines: [string, string, string, string, string, string][];
}

const ZONE_TYPES: Record<string, ZoneType> = { railStation: 'rail', metroStation: 'metro', onstreetTram: 'tram', onstreetBus: 'bus' };
const ZONE_RANK: Record<ZoneType, number> = { rail: 3, metro: 2, tram: 1, bus: 0, other: 0 };
export const MODE_ORDER: LineMode[] = ['rer', 'transilien', 'metro', 'tram', 'ter', 'shuttle', 'cable', 'bus', 'other'];

export function lineMode(transportmode: string, submode: string, network: string): LineMode {
  if (transportmode === 'metro') return 'metro';
  if (transportmode === 'tram') return 'tram';
  if (transportmode === 'bus') return 'bus';
  if (transportmode === 'cableway' || transportmode === 'funicular') return 'cable';
  if (transportmode === 'rail') {
    if (network === 'RER' || submode === 'local') return 'rer';
    if (network === 'Transilien' || submode === 'suburbanRailway') return 'transilien';
    if (network === 'TER' || submode === 'regionalRail') return 'ter';
    if (submode === 'railShuttle') return 'shuttle';
  }
  return 'other';
}

export function lineLabel(mode: LineMode, code: string, name: string, network: string | undefined): string {
  switch (mode) {
    case 'rer':
      return `RER ${code}`;
    case 'transilien':
      return `Transilien ${code}`;
    case 'metro':
      return `Métro ${code}`;
    case 'tram':
      return `Tram ${code}`;
    case 'ter':
      return name;
    case 'bus':
      return network ? `Bus ${code} (${network})` : `Bus ${code}`;
    default:
      return name || code;
  }
}

/** "IDFM:C01743", "line:IDFM:C01743", "STIF:Line::C01743:" → "C01743". */
export function bareLineId(id: string): string {
  const m = /(C\d{5})/.exec(id);
  return m ? m[1]! : id;
}

export interface StationMatch {
  station: Station;
  score: number;
}

export interface LineMatch {
  line: Line;
  score: number;
}

/** The indexed referential. */
export class Referential {
  readonly stations = new Map<string, Station>();
  readonly zones = new Map<string, Zone>();
  readonly lines = new Map<string, Line>();
  /** arrid → zdaid, for disruptions that name a stop point. */
  readonly stopZone = new Map<string, string>();

  constructor(readonly raw: RawData) {
    for (const [id, code, name, tm, sub, net] of raw.lines) {
      const mode = lineMode(tm, sub, net);
      const network = net || undefined;
      this.lines.set(id, { id, code: code || name, name: name || code, mode, network, label: lineLabel(mode, code || name, name, network) });
    }
    for (const [arr, zda] of raw.stops) this.stopZone.set(arr, zda);
    const zoneLines = new Map<string, Set<string>>();
    for (const [stopId, lineId] of raw.stopLines) {
      const n = /(\d+)$/.exec(stopId)?.[1];
      if (!n) continue;
      const zda = stopId.includes('monomodalStopPlace') ? n : this.stopZone.get(n);
      if (!zda) continue;
      let set = zoneLines.get(zda);
      if (!set) zoneLines.set(zda, (set = new Set()));
      set.add(bareLineId(lineId));
    }
    for (const [id, name, zdc, type, town] of raw.zones) {
      const zone: Zone = { id, name, type: ZONE_TYPES[type] ?? 'other', stationId: zdc, town, lineIds: [...(zoneLines.get(id) ?? [])] };
      this.zones.set(id, zone);
      let st = this.stations.get(zdc);
      if (!st) this.stations.set(zdc, (st = { id: zdc, name, town, zones: [], lineIds: [], rank: -1, keys: [] }));
      st.zones.push(zone);
    }
    for (const st of this.stations.values()) {
      st.zones.sort((a, b) => ZONE_RANK[b.type] - ZONE_RANK[a.type] || b.lineIds.length - a.lineIds.length);
      const main = st.zones[0]!;
      st.name = main.name;
      st.town = main.town;
      st.rank = ZONE_RANK[main.type];
      st.lineIds = [...new Set(st.zones.flatMap((z) => z.lineIds))].sort((a, b) => this.lineOrder(a) - this.lineOrder(b));
      const keys = new Set<string>();
      for (const z of st.zones) keys.add(normalize(z.name));
      st.keys = [...keys];
    }
  }

  private lineOrder(id: string): number {
    const l = this.lines.get(id);
    return l ? MODE_ORDER.indexOf(l.mode) * 10_000 + (Number.parseInt(l.code.replace(/\D/g, ''), 10) || 0) : 999_999;
  }

  get fetchedAt(): number {
    return this.raw.fetchedAt;
  }

  /** Stations whose name best matches the query, best first. */
  searchStations(query: string, limit = 5): StationMatch[] {
    const q = normalize(query);
    if (!q) return [];
    const out: StationMatch[] = [];
    for (const st of this.stations.values()) {
      if (!st.lineIds.length) continue;
      let best = 0;
      for (const k of st.keys) {
        best = Math.max(best, matchScore(q, k));
        // "Fontenay-aux-Roses RER" asked as "fontenay aux roses" or with its town.
        const withTown = `${k} ${normalize(st.town)}`;
        if (withTown !== k) best = Math.max(best, matchScore(q, withTown) - 0.02);
      }
      if (best > 0.45) out.push({ station: st, score: best });
    }
    out.sort((a, b) => b.score - a.score || b.station.rank - a.station.rank || b.station.lineIds.length - a.station.lineIds.length);
    return out.slice(0, limit);
  }

  linesOf(station: Station): Line[] {
    return station.lineIds.map((id) => this.lines.get(id)).filter((l): l is Line => l !== undefined);
  }

  /** The station a SIRI/Navitia stop reference belongs to: a ZdA, a stop point or a ZdC id. */
  stationOfStop(ref: string): Station | undefined {
    const n = /(\d+):?$/.exec(ref)?.[1];
    if (!n) return undefined;
    if (/stop_area/.test(ref)) return this.stations.get(n);
    const zda = this.zones.has(n) && /monomodalStopPlace|StopArea/.test(ref) ? n : (this.stopZone.get(n) ?? (this.zones.has(n) ? n : undefined));
    return zda ? this.stations.get(this.zones.get(zda)!.stationId) : undefined;
  }

  /** Lines matching what people say: "RER B", "B", "Métro 4", "M4", "ligne 13", "T3a", "Transilien N", "bus 128", "C01743". */
  findLines(query: string): LineMatch[] {
    const raw = query.trim();
    const id = /C\d{5}/i.exec(raw)?.[0]?.toUpperCase();
    if (id && this.lines.has(id)) return [{ line: this.lines.get(id)!, score: 1 }];
    const q = normalize(raw);
    const all = [...this.lines.values()];
    const byCode = (modes: LineMode[], code: string) => all.filter((l) => modes.includes(l.mode) && normalize(l.code) === code);
    const pick = (lines: Line[]) => lines.map((line) => ({ line, score: 1 }));

    let m = /^(?:le |la |ligne )?(?:rer)\s*([a-e])$/.exec(q);
    if (m) return pick(byCode(['rer'], m[1]!));
    m = /^(?:ligne |train |transilien )\s*([a-z])$/.exec(q) ?? /^(?:transilien|train)\s*([a-z])$/.exec(q);
    if (m) return pick(byCode(['rer', 'transilien'], m[1]!));
    m = /^(?:metro|m)\s*(\d{1,2}\s?b?)$/.exec(q);
    if (m) return pick(byCode(['metro'], m[1]!.replace(/\s/g, '')));
    m = /^(?:tram|tramway|t)\s*(\d{1,2}\s?[ab]?)$/.exec(q);
    if (m) return pick(byCode(['tram'], `t${m[1]!.replace(/\s/g, '')}`));
    m = /^(?:bus|noctilien|ligne de bus)\s*(.+)$/.exec(q);
    if (m) return pick(byCode(['bus'], m[1]!.replace(/\s/g, '')));
    m = /^(?:ligne\s*)?(\d{1,2}\s?b?)$/.exec(q);
    if (m) {
      const metro = byCode(['metro'], m[1]!.replace(/\s/g, ''));
      if (metro.length) return pick(metro);
    }
    if (/^[a-z]$/.test(q)) return pick(byCode(['rer', 'transilien'], q));
    const exact = all.filter((l) => normalize(l.code) === q || normalize(l.name) === q || normalize(l.label) === q);
    if (exact.length) return pick(exact);
    return all
      .map((line) => ({ line, score: Math.max(matchScore(q, normalize(line.label)), matchScore(q, normalize(line.name))) }))
      .filter((x) => x.score > 0.6)
      .sort((a, b) => b.score - a.score || MODE_ORDER.indexOf(a.line.mode) - MODE_ORDER.indexOf(b.line.mode))
      .slice(0, 5);
  }
}

const DATASETS = {
  zones: { id: 'zones-d-arrets', select: 'zdaid,zdaname,zdcid,zdatype,zdatown' },
  stops: { id: 'arrets', select: 'arrid,zdaid' },
  stopLines: { id: 'arrets-lignes', select: 'stop_id,id' },
  lines: { id: 'referentiel-des-lignes', select: 'id_line,shortname_line,name_line,transportmode,transportsubmode,networkname' },
} as const;

export interface ReferentialStoreOptions {
  baseUrl: string;
  /** Where the downloaded copy is kept (gzip JSON); undefined keeps it in memory only. */
  cachePath: string | undefined;
  refreshHours: number;
  log: Logger;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** Loads the referential (disk copy first, then download), refreshes it in the background, and serves it. */
export class ReferentialStore {
  private current: Referential | undefined;
  private loading: Promise<Referential> | undefined;
  private lastFailure = 0;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly opts: ReferentialStoreOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  get ready(): boolean {
    return this.current !== undefined;
  }

  get loadedAt(): number | undefined {
    return this.current?.fetchedAt;
  }

  /** The referential, downloading it on first use; a stale copy is served while a fresh one downloads. */
  async get(): Promise<Referential> {
    if (!this.current) {
      const disk = this.readDisk();
      if (disk) this.current = new Referential(disk);
    }
    const fresh = this.current && this.now() - this.current.fetchedAt < this.opts.refreshHours * 3_600_000;
    if (this.current && fresh) return this.current;
    if (this.current) {
      // Stale: refresh in the background (at most every 10 minutes after a failure).
      if (!this.loading && this.now() - this.lastFailure > 10 * 60_000) void this.refresh().catch(() => undefined);
      return this.current;
    }
    return this.refresh();
  }

  /** Downloads every dataset now. */
  refresh(): Promise<Referential> {
    this.loading ??= this.download()
      .then((raw) => {
        this.current = new Referential(raw);
        this.writeDisk(raw);
        this.opts.log.info('referential loaded', { stations: this.current.stations.size, lines: this.current.lines.size });
        return this.current;
      })
      .catch((err: unknown) => {
        this.lastFailure = this.now();
        this.opts.log.warn('referential download failed', { error: err instanceof Error ? err.message.slice(0, 200) : 'error' });
        throw new PrimError('unavailable', 'Le référentiel des arrêts IDFM (data.iledefrance-mobilites.fr) est indisponible pour le moment. Réessaie dans quelques minutes.');
      })
      .finally(() => {
        this.loading = undefined;
      });
    return this.loading;
  }

  private async dataset(def: { id: string; select: string }): Promise<Record<string, unknown>[]> {
    const url = `${this.opts.baseUrl}/catalog/datasets/${def.id}/exports/json?select=${encodeURIComponent(def.select)}`;
    const res = await this.fetchImpl(url, { headers: { accept: 'application/json', 'accept-language': 'fr-FR,fr;q=0.9' }, signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`${def.id}: HTTP ${res.status}`);
    const rows = (await res.json()) as unknown;
    if (!Array.isArray(rows)) throw new Error(`${def.id}: not a list`);
    return rows as Record<string, unknown>[];
  }

  private async download(): Promise<RawData> {
    const s = (v: unknown) => (v === null || v === undefined ? '' : String(v));
    const [zones, stops, stopLines, lines] = await Promise.all([
      this.dataset(DATASETS.zones),
      this.dataset(DATASETS.stops),
      this.dataset(DATASETS.stopLines),
      this.dataset(DATASETS.lines),
    ]);
    if (!zones.length || !lines.length) throw new Error('empty referential');
    return {
      version: 1,
      fetchedAt: this.now(),
      zones: zones.map((r) => [s(r['zdaid']), s(r['zdaname']), s(r['zdcid']), s(r['zdatype']), s(r['zdatown'])]),
      stops: stops.map((r) => [s(r['arrid']), s(r['zdaid'])]),
      stopLines: stopLines.map((r) => [s(r['stop_id']), s(r['id'])]),
      lines: lines.map((r) => [s(r['id_line']), s(r['shortname_line']), s(r['name_line']), s(r['transportmode']), s(r['transportsubmode']), s(r['networkname'])]),
    };
  }

  private readDisk(): RawData | undefined {
    if (!this.opts.cachePath) return undefined;
    try {
      const raw = JSON.parse(gunzipSync(readFileSync(this.opts.cachePath)).toString('utf8')) as RawData;
      return raw.version === 1 && Array.isArray(raw.zones) ? raw : undefined;
    } catch {
      return undefined;
    }
  }

  private writeDisk(raw: RawData): void {
    if (!this.opts.cachePath) return;
    try {
      mkdirSync(dirname(this.opts.cachePath), { recursive: true });
      const tmp = `${this.opts.cachePath}.tmp`;
      writeFileSync(tmp, gzipSync(JSON.stringify(raw)));
      renameSync(tmp, this.opts.cachePath);
    } catch (err) {
      this.opts.log.warn('referential not saved to disk', { error: err instanceof Error ? err.message.slice(0, 120) : 'error' });
    }
  }
}
