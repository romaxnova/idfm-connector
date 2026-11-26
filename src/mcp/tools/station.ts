/**
 * station_status: is the station served, what affects it (closed stops, works), lifts out of order,
 * and the state of each rail/metro/tram line calling there.
 */
import { fetchStationReports, type NavitiaDisruption } from '../../prim/idfm.js';
import { PrimError } from '../../prim/client.js';
import { shorten } from '../../prim/text.js';
import { defineTool, textResult } from '../registry.js';
import { freshness, resolveStation, shortLineLabel, stopParam } from './common.js';
import { disruptionText, lineDisruptions, type LineDisruption } from './lines.js';

/** "Châtelet Les Halles Panne de l'ascenseur…" → "Panne de l'ascenseur…" (the station is already named). */
export function withoutStationName(text: string, name: string): string {
  const words = name.split(/[\s\-–—'’]+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return text.replace(new RegExp(`^\\s*${words.join('[\\s\\-–—\'’]*')}[\\s:,-]*`, 'i'), '').replace(/^./, (c) => c.toUpperCase());
}

export const stationStatus = defineTool({
  name: 'station_status',
  title: 'Station status',
  description:
    'Is an Île-de-France station open and served, and what affects it: stops not served or closed, works, lifts out of order, and the state of the lines calling there. Without a stop, uses the home station.',
  inputSchema: { stop: stopParam('Station') },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  async handler(args, ctx) {
    const ref = await ctx.referential.get();
    const { station } = await resolveStation(ctx, args.stop);
    const now = ctx.now();
    const soon = new Date(now.getTime() + 24 * 3_600_000);
    const [bulk, reports] = await Promise.all([
      ctx.bulk.get(),
      fetchStationReports(ctx.prim, ctx.config.cache, station.id).catch((err: unknown) => {
        if (err instanceof PrimError && err.kind !== 'no_key' && err.kind !== 'auth') return undefined;
        throw err;
      }),
    ]);

    // Disruptions naming this station's stops, per line.
    const atStation: { line: string; x: LineDisruption }[] = [];
    const lineStates: string[] = [];
    for (const line of ref.linesOf(station)) {
      const all = lineDisruptions(bulk.data, line, now, soon, now);
      const objects = bulk.data.lines.get(line.id) ?? [];
      const here = new Set(objects.filter((o) => o.type !== 'line' && ref.stationOfStop(o.id)?.id === station.id).flatMap((o) => o.disruptionIds));
      for (const x of all) if (here.has(x.d.id)) atStation.push({ line: shortLineLabel(line), x });
      if (line.mode !== 'bus') {
        const active = all.filter((x) => x.active);
        lineStates.push(active.length ? `${shortLineLabel(line)} perturbé (${shorten(active[0]!.d.title, 70)}${active.length > 1 ? ` +${active.length - 1}` : ''})` : `${shortLineLabel(line)} normal`);
      }
    }
    const closedNow = atStation.filter((s) => s.x.active && s.x.d.severity === 'BLOQUANTE');

    // Lifts and other equipment, from Navitia: one entry per distinct message.
    const lifts = new Map<string, NavitiaDisruption>();
    const otherReports: NavitiaDisruption[] = [];
    for (const d of reports?.data ?? []) {
      if (d.status && d.status !== 'active') continue;
      if (d.tags.some((t) => /ascenseur|escalator|escalier/i.test(t)) || /ascenseur|escalator/i.test(d.title ?? '')) {
        const key = d.text.replace(/\s+/g, ' ').toLowerCase();
        if (!lifts.has(key)) lifts.set(key, d);
      } else otherReports.push(d);
    }

    const out: string[] = [];
    const stale = freshness(bulk, now);
    out.push(
      closedNow.length
        ? `${station.name}${stale} : desserte modifiée en ce moment (${closedNow.map((s) => s.line).filter((v, i, a) => a.indexOf(v) === i).join(', ')}).`
        : `${station.name}${stale} : aucune fermeture signalée, la station est desservie.`,
    );
    if (atStation.length) {
      out.push('Concerne cette station :');
      for (const s of atStation.slice(0, 5)) out.push(`- ${s.line} : ${disruptionText(s.x, now, 0)}`);
      if (atStation.length > 5) out.push(`(+${atStation.length - 5} autres)`);
    }
    if (lifts.size) {
      out.push(`Ascenseurs / escaliers mécaniques en panne (${lifts.size}) :`);
      for (const d of [...lifts.values()].slice(0, 5)) out.push(`- ${shorten(withoutStationName(d.text, station.name), 160)}`);
    } else if (reports) out.push('Aucune panne d’ascenseur signalée.');
    else out.push('État des ascenseurs indisponible pour le moment.');
    for (const d of otherReports.slice(0, 3)) out.push(`- ${shorten(d.title ? `${d.title} : ${d.text}` : d.text, 180)}`);
    if (lineStates.length) out.push(`Lignes : ${lineStates.join(' ; ')}.`);
    return textResult(out.join('\n'));
  },
});
