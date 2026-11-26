/**
 * find_stop and next_departures.
 */
import * as z from 'zod';
import { fetchDepartures, type Departure } from '../../prim/idfm.js';
import type { Zone } from '../../prim/referential.js';
import { hhmm, matchScore, normalize } from '../../prim/text.js';
import { defineTool, textResult, ToolInputError } from '../registry.js';
import { freshness, lineLabelOf, lineParam, resolveLine, resolveStation, shortLineLabel, stationLabel, stopParam } from './common.js';

export const findStop = defineTool({
  name: 'find_stop',
  title: 'Find a station or stop',
  description:
    'Resolves a station or stop name of Île-de-France (accents, case and small typos ignored) to its lines and PRIM ids. The other tools already accept names, so call this only to check which station is meant or to get ids.',
  inputSchema: {
    query: z.string().min(1).max(120).describe('Station or stop name, e.g. "Fontenay-aux-Roses", "chatelet les halles", "gare de lyon".'),
    limit: z.number().int().min(1).max(10).optional().describe('How many matches (default 5).'),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async handler(args, ctx) {
    const ref = await ctx.referential.get();
    const matches = ref.searchStations(args.query, args.limit ?? 5);
    if (!matches.length) throw new ToolInputError(`Aucun arrêt ne ressemble à « ${args.query} ».`);
    const lines = matches.map(({ station: st, score }) => {
      const zones = st.zones
        .filter((z) => z.lineIds.length)
        .slice(0, 6)
        .map((z) => `${z.id} ${z.type}`)
        .join(', ');
      return `- ${stationLabel(ref, st, 8)}${score < 0.8 ? ' (approchant)' : ''}\n  station ${st.id} (Navitia stop_area:IDFM:${st.id}) ; zones ${zones} (SIRI STIF:StopArea:SP:<zone>:)`;
    });
    return textResult(lines.join('\n'));
  },
});

/** The stop zones to ask for departures: those serving the line, else rail/metro/tram ones, else buses (3 calls at most). */
export function zonesFor(zones: Zone[], lineId: string | undefined): Zone[] {
  const serving = zones.filter((z) => z.lineIds.length);
  if (lineId) return serving.filter((z) => z.lineIds.includes(lineId)).slice(0, 3);
  const heavy = serving.filter((z) => z.type === 'rail' || z.type === 'metro' || z.type === 'tram');
  return (heavy.length ? heavy : serving).slice(0, 3);
}

function statusText(d: Departure): string {
  if (d.status === 'cancelled') return 'supprimé';
  if (d.atStop) return 'à quai';
  if (d.aimed && d.expected) {
    const delay = Math.round((d.expected.getTime() - d.aimed.getTime()) / 60_000);
    if (delay >= 2) return `retard ${delay} min (prévu ${hhmm(d.aimed)})`;
    if (delay <= -2) return `en avance de ${-delay} min`;
  }
  if (d.status === 'delayed') return 'retardé';
  if (d.status === 'noReport') return 'horaire théorique';
  return 'à l’heure';
}

export const nextDepartures = defineTool({
  name: 'next_departures',
  title: 'Next departures at a station',
  description:
    'Real-time next departures at an Île-de-France station (RER, Transilien, métro, tram, bus), with delays and cancellations, in Europe/Paris time. Without a stop, uses the home station; filter by line and by direction (a destination such as "Paris", "Châtelet", "Robinson", "Saint-Rémy").',
  inputSchema: {
    stop: stopParam('Station'),
    line: lineParam,
    direction: z.string().max(80).optional().describe('Keep only departures whose destination contains this (e.g. "Châtelet", "Robinson", "Aéroport CDG").'),
    limit: z.number().int().min(1).max(15).optional().describe('How many departures (default 6).'),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  async handler(args, ctx) {
    const ref = await ctx.referential.get();
    const { station, alternatives } = await resolveStation(ctx, args.stop);
    const line = args.line ? await resolveLine(ctx, args.line, station) : undefined;
    if (line && !station.lineIds.includes(line.id)) {
      throw new ToolInputError(`${shortLineLabel(line)} ne dessert pas ${station.name}. Lignes ici : ${ref.linesOf(station).slice(0, 8).map(shortLineLabel).join(', ')}.`);
    }
    const zones = zonesFor(station.zones, line?.id);
    if (!zones.length) throw new ToolInputError(`Aucune ligne connue à ${station.name}.`);
    const results = await Promise.all(zones.map((z) => fetchDepartures(ctx.prim, ctx.config.cache, z.id, line?.id)));
    const now = ctx.now();
    let deps = results.flatMap((r) => r.data).filter((d) => !line || d.lineId.includes(line.id));
    deps = deps.filter((d) => {
      const t = d.expected ?? d.aimed;
      return !t || t.getTime() >= now.getTime() - 60_000 || d.atStop;
    });
    const destinations = [...new Set(deps.map((d) => d.destination).filter(Boolean))];
    if (args.direction) {
      const q = normalize(args.direction);
      deps = deps.filter((d) => {
        const dest = normalize(d.destination);
        return dest.includes(q) || matchScore(q, dest) >= 0.8;
      });
      if (!deps.length) {
        return textResult(`${station.name} : aucun départ vers « ${args.direction} » pour l’instant. Destinations annoncées : ${destinations.slice(0, 8).join(', ') || 'aucune'}.`);
      }
    }
    deps.sort((a, b) => ((a.expected ?? a.aimed)?.getTime() ?? 0) - ((b.expected ?? b.aimed)?.getTime() ?? 0));
    const shown = deps.slice(0, args.limit ?? 6);
    const stale = results.map((r) => freshness(r, now)).find(Boolean) ?? '';
    const head = `${station.name}${line ? ` — ${shortLineLabel(line)}` : ''}, à ${hhmm(now)}${stale} :`;
    if (!shown.length) return textResult(`${head} aucun départ annoncé pour le moment (fin de service, ou pas de temps réel sur cet arrêt).`);
    const rows = shown.map((d) => {
      const t = d.expected ?? d.aimed;
      const mins = t ? Math.max(0, Math.round((t.getTime() - now.getTime()) / 60_000)) : undefined;
      const when = t ? `${hhmm(t)}${mins !== undefined && mins <= 60 ? ` (${mins === 0 ? 'maintenant' : `${mins} min`})` : ''}` : '?';
      const extra = [d.platform ? `voie ${d.platform}` : '', d.mission ?? ''].filter(Boolean).join(', ');
      return `- ${lineLabelOf(ref, d.lineId)} → ${d.destination} : ${d.status === 'cancelled' ? `${t ? hhmm(t) : ''} supprimé` : `${when}, ${statusText(d)}`}${extra ? ` (${extra})` : ''}`;
    });
    const alt = alternatives.length ? `\nAutres arrêts possibles : ${alternatives.map((s) => stationLabel(ref, s, 2)).join(' ; ')}.` : '';
    return textResult(`${head}\n${rows.join('\n')}${alt}`);
  },
});
