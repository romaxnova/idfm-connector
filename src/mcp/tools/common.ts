/**
 * What every tool shares: turning what the user said into a station or a line (with the home defaults
 * and "did you mean" answers), labels, and the freshness note of cached data.
 */
import * as z from 'zod';
import type { Fetched } from '../../prim/client.js';
import type { Line, Referential, Station } from '../../prim/referential.js';
import { normalize } from '../../prim/text.js';
import { ToolInputError, type ToolContext } from '../registry.js';

export const stopParam = (what: string) =>
  z.string().max(120).optional().describe(`${what}: station or stop name as the user says it (accents and typos are fine), or an id from find_stop. Leave empty for the home station.`);
export const lineParam = z
  .string()
  .max(60)
  .optional()
  .describe('Line as people say it: "RER B", "B", "Métro 4", "M4", "ligne 13", "T3a", "Transilien N", "bus 128", or a line id (C01743).');

export interface Resolved {
  station: Station;
  /** Other stations that matched almost as well (shown as "autres arrêts possibles"). */
  alternatives: Station[];
}

/** Station names as a short list for "did you mean". */
export function suggestionList(ref: Referential, stations: Station[]): string {
  return stations.map((s) => stationLabel(ref, s, 3)).join(' ; ');
}

/** "Fontenay-aux-Roses (Fontenay-aux-Roses) — RER B, Bus 128, Bus 194". */
export function stationLabel(ref: Referential, st: Station, maxLines = 4): string {
  const lines = ref.linesOf(st);
  const shown = lines.slice(0, maxLines).map(shortLineLabel);
  const more = lines.length > maxLines ? ` +${lines.length - maxLines}` : '';
  const town = st.town && normalize(st.town) !== normalize(st.name) ? ` (${st.town})` : '';
  return `${st.name}${town}${shown.length ? ` — ${shown.join(', ')}${more}` : ''}`;
}

/** "RER B", "Métro 4", "Bus 128" (no network in lists). */
export function shortLineLabel(l: Line): string {
  return l.mode === 'bus' ? `Bus ${l.code}` : l.label;
}

export function lineLabelOf(ref: Referential, lineId: string): string {
  const l = ref.lines.get(lineId.replace(/^.*?(C\d{5}).*$/, '$1'));
  return l ? shortLineLabel(l) : lineId;
}

/** A station from what the user typed, the home station when empty; an unknown name lists the closest ones. */
export async function resolveStation(ctx: ToolContext, query: string | undefined, role = 'station'): Promise<Resolved> {
  const ref = await ctx.referential.get();
  const q = query?.trim() || ctx.config.homeStop;
  if (!q) throw new ToolInputError(`Quelle ${role} ? Aucune station par défaut n’est configurée (variable HOME_STOP).`);
  const byId = /^(?:stop_area:IDFM:)?(\d{4,7})$/.exec(q)?.[1];
  if (byId) {
    const st = ref.stations.get(byId) ?? ref.stationOfStop(`STIF:StopArea:SP:${byId}:`);
    if (st) return { station: st, alternatives: [] };
  }
  const matches = ref.searchStations(q, 6);
  const top = matches[0];
  if (!top || top.score < 0.72) {
    const close = matches.length ? ` Voulais-tu dire : ${suggestionList(ref, matches.slice(0, 3).map((m) => m.station))} ?` : '';
    throw new ToolInputError(`Je ne trouve pas d’arrêt « ${q} ».${close}`);
  }
  const alternatives = matches
    .slice(1)
    .filter((m) => m.score >= top.score - 0.03 && m.station.name !== top.station.name)
    .map((m) => m.station)
    .slice(0, 3);
  return { station: top.station, alternatives };
}

/**
 * A line from what the user typed (or HOME_LINE). Several lines with that name (bus numbers repeat
 * across networks) are narrowed to those serving `station` when given, else listed.
 */
export async function resolveLine(ctx: ToolContext, query: string | undefined, station?: Station, required = true): Promise<Line | undefined> {
  const ref = await ctx.referential.get();
  const q = query?.trim() || (required ? ctx.config.homeLine : undefined);
  if (!q) {
    if (required) throw new ToolInputError('Quelle ligne ? Par exemple « RER B », « Métro 4 » ou « Transilien N ». (Aucune ligne par défaut : variable HOME_LINE.)');
    return undefined;
  }
  let matches = ref.findLines(q);
  if (station && matches.length > 1) {
    const here = matches.filter((m) => station.lineIds.includes(m.line.id));
    if (here.length) matches = here;
  }
  if (!matches.length) throw new ToolInputError(`Je ne connais pas la ligne « ${q} ». Exemples : RER B, Métro 4, Tram T3a, Transilien N, bus 128.`);
  const exact = matches.filter((m) => m.score === 1);
  if (exact.length > 1) {
    const list = exact.slice(0, 6).map((m) => `${m.line.label} [${m.line.id}]`).join(' ; ');
    throw new ToolInputError(`Plusieurs lignes s’appellent « ${q} » : ${list}. Précise le réseau ou donne l’id.`);
  }
  if (!exact.length && matches.length > 1 && matches[0]!.score - matches[1]!.score < 0.05) {
    throw new ToolInputError(`« ${q} » : voulais-tu dire ${matches.slice(0, 4).map((m) => m.line.label).join(', ')} ?`);
  }
  return matches[0]!.line;
}

/** "" when fresh; otherwise how old the data is, for answers built from a stale copy. */
export function freshness(f: Fetched<unknown>, now: Date): string {
  if (!f.stale) return '';
  const min = Math.max(1, Math.round((now.getTime() - f.fetchedAt) / 60_000));
  return ` (données d’il y a ${min} min : PRIM ne répond pas ou le quota du jour est atteint)`;
}
