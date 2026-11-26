/**
 * journey: itineraries from the IDFM journey planner (Navitia), with live disruptions on each leg.
 */
import * as z from 'zod';
import { fetchJourneys, fetchPlaces, type Journey, type JourneyResult } from '../../prim/idfm.js';
import { durationLabel, hhmm, parseUserDate, shorten, toLocalStamp, whenLabel } from '../../prim/text.js';
import { defineTool, textResult, ToolInputError, type ToolContext } from '../registry.js';
import { freshness, resolveStation, stopParam } from './common.js';

/** A Navitia place id for what the user typed: a station from the referential, else an address or place Navitia knows. */
async function placeFor(ctx: ToolContext, query: string | undefined, role: string): Promise<{ id: string; name: string }> {
  try {
    const { station } = await resolveStation(ctx, query, role);
    return { id: `stop_area:IDFM:${station.id}`, name: station.name };
  } catch (err) {
    if (!(err instanceof ToolInputError) || !query?.trim()) throw err;
    // Not a station: an address, a monument, a place ("Tour Eiffel", "10 rue de Rivoli Paris").
    const places = await fetchPlaces(ctx.prim, ctx.config.cache, query);
    const p = places[0];
    if (!p) throw err;
    return { id: p.id, name: p.name.replace(/\s*\([^)]*\)\s*$/, '') };
  }
}

function legText(j: Journey): string {
  const parts: string[] = [];
  for (const l of j.legs) {
    if (l.kind === 'transit') parts.push(`${l.line ?? 'transport'} ${l.from} → ${l.to}${l.direction ? ` (dir. ${l.direction})` : ''}${l.departure ? ` ${hhmm(l.departure)}` : ''}`);
    else if (l.kind === 'walk' && l.seconds >= 60) parts.push(`à pied ${durationLabel(l.seconds)}`);
    else if (l.kind === 'transfer' && l.seconds >= 60) parts.push(`correspondance ${durationLabel(l.seconds)}`);
  }
  return parts.join(', puis ');
}

/** Journeys worth reading out: walking-only ones only when short or alone, identical routes once. */
export function keepJourneys(journeys: Journey[], max: number): Journey[] {
  const transit = journeys.filter((j) => j.legs.some((l) => l.kind === 'transit'));
  const pool = journeys.filter((j) => j.legs.some((l) => l.kind === 'transit') || j.seconds <= 25 * 60 || !transit.length);
  const seen = new Set<string>();
  return pool
    .filter((j) => {
      const key = `${j.departure?.getTime()}|${j.legs.filter((l) => l.kind === 'transit').map((l) => `${l.line}:${l.from}:${l.to}`).join('/')}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, max);
}

function disruptionNotes(j: Journey, result: JourneyResult): string[] {
  const notes = new Map<string, string>();
  for (const l of j.legs) {
    for (const id of l.disruptionIds) {
      const d = result.disruptions.get(id);
      if (!d || (d.status && d.status !== 'active')) continue;
      if (d.tags.some((t) => /ascenseur/i.test(t))) continue;
      const text = shorten(d.title && !d.text.startsWith(d.title) ? `${d.title} : ${d.text}` : d.text, 160);
      notes.set(text, `⚠ ${l.line ?? 'ligne'} : ${text}`);
    }
  }
  return [...notes.values()].slice(0, 3);
}

export const journey = defineTool({
  name: 'journey',
  title: 'Plan a journey',
  description:
    'Itineraries in Île-de-France by public transport (IDFM journey planner): total duration, transfers, walking time, and live disruptions on the legs. Places can be stations, addresses or landmarks. Without `from`, starts at the home station. Times are Europe/Paris.',
  inputSchema: {
    from: stopParam('Start'),
    to: z.string().min(1).max(160).describe('Destination: station, address or landmark.'),
    datetime: z.string().max(25).optional().describe('When, Europe/Paris: "2026-12-14T08:30", "08:30" (today) or an ISO time. Default: now.'),
    arrive_by: z.boolean().optional().describe('True when datetime is the wished arrival time, not the departure.'),
    count: z.number().int().min(1).max(5).optional().describe('How many itineraries (default 3).'),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  async handler(args, ctx) {
    const now = ctx.now();
    let when: Date | undefined;
    if (args.datetime) {
      when = parseUserDate(args.datetime, now);
      if (!when) throw new ToolInputError('datetime : format attendu "2026-12-14T08:30" ou "08:30".');
    }
    const [from, to] = await Promise.all([placeFor(ctx, args.from, 'station de départ'), placeFor(ctx, args.to, 'destination')]);
    if (from.id === to.id) throw new ToolInputError(`Départ et arrivée sont le même arrêt (${from.name}).`);
    const r = await fetchJourneys(ctx.prim, ctx.config.cache, { from: from.id, to: to.id, datetime: when ? toLocalStamp(when) : undefined, arriveBy: args.arrive_by, count: (args.count ?? 3) + 1 });
    const list = keepJourneys(r.data.journeys, args.count ?? 3);
    const head = `${from.name} → ${to.name}${when ? `, ${args.arrive_by ? 'arrivée' : 'départ'} ${whenLabel(when, now)}` : ''}${freshness(r, now)}`;
    if (!list.length) return textResult(`${head} : aucun itinéraire trouvé.`);
    const rows = list.map((j, i) => {
      const transfers = j.transfers === 0 ? 'direct' : `${j.transfers} correspondance${j.transfers > 1 ? 's' : ''}`;
      const walk = j.walkingSeconds >= 60 ? `, ${durationLabel(j.walkingSeconds)} à pied` : '';
      const times = j.departure && j.arrival ? `${hhmm(j.departure)} → ${hhmm(j.arrival)}, ` : '';
      const notes = disruptionNotes(j, r.data);
      return [`${i + 1}) ${times}${durationLabel(j.seconds)}, ${transfers}${walk}.`, `   ${legText(j)}.`, ...notes.map((n) => `   ${n}`)].join('\n');
    });
    return textResult(`${head} :\n${rows.join('\n')}`);
  },
});
