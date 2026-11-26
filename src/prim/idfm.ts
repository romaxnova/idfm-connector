/**
 * The PRIM calls the tools need, each turned into a small plain shape. Field names and paths are the
 * ones recorded in docs/API_NOTES.md (§4); test fixtures are real responses.
 */
import type { CacheTtls } from '../config.js';
import type { Fetched, PrimClient } from './client.js';
import { htmlToText, parseLocal } from './text.js';

// ---------- next departures (SIRI Lite stop-monitoring) ----------

export type CallStatus = 'onTime' | 'delayed' | 'cancelled' | 'early' | 'arrived' | 'missed' | 'noReport' | 'notExpected' | string;

export interface Departure {
  lineId: string;
  destination: string;
  /** "Aller" / "Retour" in IDFM data. */
  direction: string | undefined;
  mission: string | undefined;
  aimed: Date | undefined;
  expected: Date | undefined;
  status: CallStatus | undefined;
  platform: string | undefined;
  atStop: boolean;
  /** "shortTrain" / "longTrain" when given. */
  train: string | undefined;
  zoneId: string;
}

type Val = { value?: string } | undefined;
const v = (x: Val | Val[] | undefined): string | undefined => {
  const one = Array.isArray(x) ? x[0] : x;
  const s = one?.value?.trim();
  return s ? s : undefined;
};
const date = (s: unknown): Date | undefined => {
  if (typeof s !== 'string' || !s) return undefined;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d;
};

interface SiriStopVisit {
  MonitoringRef?: Val;
  MonitoredVehicleJourney?: {
    LineRef?: Val;
    DirectionRef?: Val;
    DestinationName?: Val[];
    VehicleJourneyName?: Val[];
    JourneyNote?: Val[];
    VehicleFeatureRef?: string[];
    MonitoredCall?: {
      StopPointName?: Val[];
      DestinationDisplay?: Val[];
      VehicleAtStop?: boolean;
      AimedDepartureTime?: string;
      ExpectedDepartureTime?: string;
      AimedArrivalTime?: string;
      ExpectedArrivalTime?: string;
      DepartureStatus?: string;
      ArrivalStatus?: string;
      DeparturePlatformName?: Val;
      ArrivalPlatformName?: Val;
    };
  };
}

export function parseStopMonitoring(body: unknown, zoneId: string): Departure[] {
  const deliveries = (body as { Siri?: { ServiceDelivery?: { StopMonitoringDelivery?: { MonitoredStopVisit?: SiriStopVisit[] }[] } } })?.Siri?.ServiceDelivery?.StopMonitoringDelivery ?? [];
  const out: Departure[] = [];
  for (const d of deliveries) {
    for (const visit of d.MonitoredStopVisit ?? []) {
      const j = visit.MonitoredVehicleJourney;
      const c = j?.MonitoredCall;
      if (!j || !c) continue;
      const aimed = date(c.AimedDepartureTime) ?? date(c.AimedArrivalTime);
      const expected = date(c.ExpectedDepartureTime) ?? date(c.ExpectedArrivalTime);
      out.push({
        lineId: v(j.LineRef) ?? '',
        destination: v(c.DestinationDisplay) ?? v(j.DestinationName) ?? '',
        direction: v(j.DirectionRef),
        mission: v(j.VehicleJourneyName) ?? v(j.JourneyNote),
        aimed,
        expected,
        status: c.DepartureStatus ?? c.ArrivalStatus,
        platform: v(c.DeparturePlatformName) ?? v(c.ArrivalPlatformName),
        atStop: Boolean(c.VehicleAtStop),
        train: j.VehicleFeatureRef?.[0],
        zoneId,
      });
    }
  }
  return out;
}

export async function fetchDepartures(prim: PrimClient, ttl: CacheTtls, zoneId: string, lineId?: string): Promise<Fetched<Departure[]>> {
  const r = await prim.get<unknown>('stop-monitoring', { MonitoringRef: `STIF:StopArea:SP:${zoneId}:`, LineRef: lineId ? `STIF:Line::${lineId}:` : undefined }, ttl.departuresSeconds);
  return { ...r, data: parseStopMonitoring(r.data, zoneId) };
}

// ---------- info trafic (disruptions bulk) ----------

export type Cause = 'TRAVAUX' | 'PERTURBATION' | 'INFORMATION' | string;
export type Severity = 'BLOQUANTE' | 'PERTURBEE' | 'INFORMATION' | string;

export interface Period {
  begin: Date;
  end: Date | undefined;
}

export interface Disruption {
  id: string;
  title: string;
  short: string | undefined;
  text: string;
  cause: Cause;
  severity: Severity;
  periods: Period[];
  updated: Date | undefined;
  tags: string[];
  /** Affected sections, per line. */
  sections: { lineId: string; from: string; to: string }[];
}

export interface ImpactedObject {
  type: string;
  id: string;
  name: string;
  disruptionIds: string[];
}

export interface Bulk {
  disruptions: Map<string, Disruption>;
  /** line id (C01743) → objects of that line hit by a disruption */
  lines: Map<string, ImpactedObject[]>;
  updated: Date | undefined;
}

export function parsePeriods(periods: { begin?: string; end?: string }[] | undefined): Period[] {
  return (periods ?? [])
    .map((p) => ({ begin: parseLocal(p.begin ?? ''), end: p.end ? parseLocal(p.end) : undefined }))
    .filter((p): p is Period => p.begin !== undefined)
    .sort((a, b) => a.begin.getTime() - b.begin.getTime());
}

export function parseBulk(body: unknown): Bulk {
  type D = { id?: string; title?: string; shortMessage?: string; message?: string; cause?: string; severity?: string; tags?: string[]; applicationPeriods?: { begin?: string; end?: string }[]; lastUpdate?: string; impactedSections?: { lineId?: string; from?: { name?: string }; to?: { name?: string } }[] };
  type L = { id?: string; impactedObjects?: { type?: string; id?: string; name?: string; disruptionIds?: string[] }[] };
  const b = (body ?? {}) as { disruptions?: D[]; lines?: L[]; lastUpdatedDate?: string };
  const disruptions = new Map<string, Disruption>();
  for (const d of b.disruptions ?? []) {
    if (!d.id) continue;
    disruptions.set(d.id, {
      id: d.id,
      title: htmlToText(d.title ?? ''),
      short: d.shortMessage ? htmlToText(d.shortMessage) : undefined,
      text: htmlToText(d.message ?? ''),
      cause: d.cause ?? 'INFORMATION',
      severity: d.severity ?? 'INFORMATION',
      periods: parsePeriods(d.applicationPeriods),
      updated: d.lastUpdate ? parseLocal(d.lastUpdate) : undefined,
      tags: d.tags ?? [],
      sections: (d.impactedSections ?? []).map((s) => ({ lineId: (s.lineId ?? '').replace(/^.*?(C\d{5}).*$/, '$1'), from: s.from?.name ?? '', to: s.to?.name ?? '' })),
    });
  }
  const lines = new Map<string, ImpactedObject[]>();
  for (const l of b.lines ?? []) {
    const id = /(C\d{5})/.exec(l.id ?? '')?.[1];
    if (!id) continue;
    lines.set(
      id,
      (l.impactedObjects ?? []).map((o) => ({ type: o.type ?? '', id: o.id ?? '', name: o.name ?? '', disruptionIds: o.disruptionIds ?? [] })),
    );
  }
  return { disruptions, lines, updated: date(b.lastUpdatedDate) };
}

/** The whole network's info trafic: one call, kept for the disruptions TTL, parsed once per fetch. */
export class BulkFeed {
  private parsed: { fetchedAt: number; bulk: Bulk } | undefined;

  constructor(
    private readonly prim: PrimClient,
    private readonly ttl: CacheTtls,
  ) {}

  async get(): Promise<Fetched<Bulk>> {
    const r = await this.prim.get<unknown>('disruptions_bulk/disruptions/v2', {}, this.ttl.disruptionsSeconds);
    if (!this.parsed || this.parsed.fetchedAt !== r.fetchedAt) this.parsed = { fetchedAt: r.fetchedAt, bulk: parseBulk(r.data) };
    return { data: this.parsed.bulk, fetchedAt: r.fetchedAt, stale: r.stale };
  }
}

/** Active now, or starting before `until`; ended ones dropped. */
export function relevantPeriods(d: Disruption, from: Date, until: Date): Period[] {
  return d.periods.filter((p) => (p.end === undefined || p.end > from) && p.begin < until);
}

// ---------- Navitia ----------

export interface NavitiaMessage {
  text: string;
  channel: string[];
}

export interface NavitiaDisruption {
  id: string;
  status: string;
  tags: string[];
  cause: string;
  effect: string | undefined;
  severity: string | undefined;
  title: string | undefined;
  text: string;
  periods: Period[];
  impacted: { type: string; id: string; name: string }[];
}

export function parseNavitiaDisruptions(list: unknown): NavitiaDisruption[] {
  type M = { text?: string; channel?: { types?: string[]; content_type?: string } };
  type D = { id?: string; disruption_id?: string; status?: string; tags?: string[]; cause?: string; severity?: { name?: string; effect?: string }; messages?: M[]; application_periods?: { begin?: string; end?: string }[]; impacted_objects?: { pt_object?: { id?: string; name?: string; embedded_type?: string } }[] };
  return ((list as D[] | undefined) ?? []).map((d) => {
    const msgs = d.messages ?? [];
    const pick = (type: string) => msgs.find((m) => m.channel?.types?.includes(type))?.text;
    const body = pick('web') ?? pick('mobile') ?? pick('sms') ?? pick('email') ?? msgs[0]?.text ?? '';
    return {
      id: d.disruption_id ?? d.id ?? '',
      status: d.status ?? '',
      tags: d.tags ?? [],
      cause: d.cause ?? '',
      effect: d.severity?.effect,
      severity: d.severity?.name,
      title: pick('title'),
      text: htmlToText(body),
      periods: parsePeriods(d.application_periods),
      impacted: (d.impacted_objects ?? []).map((o) => ({ type: o.pt_object?.embedded_type ?? '', id: o.pt_object?.id ?? '', name: o.pt_object?.name ?? '' })),
    };
  });
}

/** Disruptions Navitia attaches to a station (lifts, closures) — the line-wide ones are left to the bulk feed. */
export async function fetchStationReports(prim: PrimClient, ttl: CacheTtls, stationId: string): Promise<Fetched<NavitiaDisruption[]>> {
  const r = await prim.get<{ disruptions?: unknown }>(`v2/navitia/stop_areas/stop_area:IDFM:${stationId}/line_reports`, { depth: 0, disable_geojson: 'true', count: 100 }, ttl.disruptionsSeconds);
  const all = parseNavitiaDisruptions(r.data.disruptions);
  return { ...r, data: all.filter((d) => d.impacted.some((o) => o.type === 'stop_area' || o.type === 'stop_point')) };
}

export interface Place {
  id: string;
  name: string;
  type: string;
}

export async function fetchPlaces(prim: PrimClient, ttl: CacheTtls, q: string): Promise<Place[]> {
  type P = { id?: string; name?: string; embedded_type?: string };
  const r = await prim.get<{ places?: P[] }>('v2/navitia/places', { q, count: 5, depth: 0, disable_geojson: 'true' }, Math.max(ttl.journeySeconds, 3600));
  return (r.data.places ?? []).filter((p) => p.id && p.name).map((p) => ({ id: p.id!, name: p.name!, type: p.embedded_type ?? '' }));
}

export interface Leg {
  kind: 'transit' | 'walk' | 'transfer' | 'wait' | 'other';
  /** "RER B", "Métro 4"… built from display_informations. */
  line: string | undefined;
  lineCode: string | undefined;
  mode: string | undefined;
  direction: string | undefined;
  from: string;
  to: string;
  departure: Date | undefined;
  arrival: Date | undefined;
  seconds: number;
  disruptionIds: string[];
}

export interface Journey {
  type: string;
  seconds: number;
  transfers: number;
  walkingSeconds: number;
  departure: Date | undefined;
  arrival: Date | undefined;
  status: string | undefined;
  legs: Leg[];
}

export interface JourneyResult {
  journeys: Journey[];
  disruptions: Map<string, NavitiaDisruption>;
}

const stripTown = (s: string) => s.replace(/\s*\([^)]*\)\s*$/, '').trim();

export function parseJourneys(body: unknown): JourneyResult {
  type S = { type?: string; mode?: string; duration?: number; from?: { name?: string }; to?: { name?: string }; departure_date_time?: string; arrival_date_time?: string; display_informations?: { commercial_mode?: string; code?: string; direction?: string; links?: { type?: string; id?: string }[] } };
  type J = { type?: string; duration?: number; nb_transfers?: number; departure_date_time?: string; arrival_date_time?: string; status?: string; durations?: { walking?: number }; sections?: S[] };
  const b = (body ?? {}) as { journeys?: J[]; disruptions?: unknown };
  const disruptions = new Map(parseNavitiaDisruptions(b.disruptions).map((d) => [d.id, d] as const));
  // Journey links point at impact ids; map those too.
  for (const raw of ((b.disruptions as { id?: string; disruption_id?: string }[] | undefined) ?? [])) {
    const d = raw.disruption_id ? disruptions.get(raw.disruption_id) : undefined;
    if (d && raw.id) disruptions.set(raw.id, d);
  }
  const journeys = (b.journeys ?? []).map((j) => {
    const legs: Leg[] = (j.sections ?? [])
      .filter((s) => !(s.type === 'crow_fly' && !s.duration))
      .map((s) => {
        const di = s.display_informations;
        const kind: Leg['kind'] = s.type === 'public_transport' || s.type === 'on_demand_transport' ? 'transit' : s.type === 'street_network' || s.type === 'crow_fly' ? 'walk' : s.type === 'transfer' ? 'transfer' : s.type === 'waiting' ? 'wait' : 'other';
        const mode = di?.commercial_mode;
        const code = di?.code;
        const line = kind === 'transit' ? [mode === 'Métro' || mode === 'Metro' ? 'Métro' : mode, code].filter(Boolean).join(' ') || undefined : undefined;
        return {
          kind,
          line,
          lineCode: code,
          mode,
          direction: di?.direction ? stripTown(di.direction) : undefined,
          from: stripTown(s.from?.name ?? ''),
          to: stripTown(s.to?.name ?? ''),
          departure: s.departure_date_time ? parseLocal(s.departure_date_time) : undefined,
          arrival: s.arrival_date_time ? parseLocal(s.arrival_date_time) : undefined,
          seconds: s.duration ?? 0,
          disruptionIds: (di?.links ?? []).filter((l) => l.type === 'disruption' && l.id).map((l) => l.id!),
        };
      });
    return {
      type: j.type ?? '',
      seconds: j.duration ?? 0,
      transfers: j.nb_transfers ?? 0,
      walkingSeconds: j.durations?.walking ?? 0,
      departure: j.departure_date_time ? parseLocal(j.departure_date_time) : undefined,
      arrival: j.arrival_date_time ? parseLocal(j.arrival_date_time) : undefined,
      status: j.status || undefined,
      legs,
    };
  });
  return { journeys, disruptions };
}

export async function fetchJourneys(
  prim: PrimClient,
  ttl: CacheTtls,
  q: { from: string; to: string; datetime?: string; arriveBy?: boolean; count?: number },
): Promise<Fetched<JourneyResult>> {
  const r = await prim.get<unknown>(
    'v2/navitia/journeys',
    { from: q.from, to: q.to, datetime: q.datetime, datetime_represents: q.arriveBy ? 'arrival' : undefined, count: q.count ?? 3, depth: 0, disable_geojson: 'true' },
    ttl.journeySeconds,
  );
  return { ...r, data: parseJourneys(r.data) };
}
