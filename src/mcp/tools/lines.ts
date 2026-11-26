/**
 * line_status and planned_works, both from the info trafic bulk feed (one PRIM call for the whole network).
 */
import * as z from 'zod';
import { relevantPeriods, type Bulk, type Disruption, type Period } from '../../prim/idfm.js';
import type { Line } from '../../prim/referential.js';
import { dayKey, dayLabel, hhmm, parseUserDate, shorten, whenLabel } from '../../prim/text.js';
import { defineTool, textResult, ToolInputError } from '../registry.js';
import { freshness, lineParam, resolveLine, shortLineLabel } from './common.js';

const CAUSE: Record<string, string> = { TRAVAUX: 'Travaux', PERTURBATION: 'Perturbation', INFORMATION: 'Info' };
const SEVERITY: Record<string, string> = { BLOQUANTE: 'trafic interrompu ou arrêts non desservis', PERTURBEE: 'trafic perturbé' };

export interface LineDisruption {
  d: Disruption;
  periods: Period[];
  active: boolean;
  /** "Aulnay-sous-Bois ↔ Aéroport CDG 2" or the stops hit. */
  where: string | undefined;
}

/** Disruptions of one line whose periods touch [from, until], active ones first. */
export function lineDisruptions(bulk: Bulk, line: Line, from: Date, until: Date, now: Date): LineDisruption[] {
  const objects = bulk.lines.get(line.id) ?? [];
  const ids = new Set(objects.flatMap((o) => o.disruptionIds));
  const out: LineDisruption[] = [];
  for (const id of ids) {
    const d = bulk.disruptions.get(id);
    if (!d) continue;
    const periods = relevantPeriods(d, from, until);
    if (!periods.length) continue;
    const active = periods.some((p) => p.begin <= now && (!p.end || p.end > now));
    const town = (n: string) => n.replace(/\s*\([^)]*\)\s*$/, '');
    const pairs = new Map<string, string>();
    for (const sec of d.sections.filter((x) => !x.lineId || x.lineId === line.id)) {
      const [a, b] = [town(sec.from), town(sec.to)];
      const key = [a, b].sort().join('|');
      if (!pairs.has(key)) pairs.set(key, `${a} ↔ ${b}`);
    }
    const sections = [...pairs.values()];
    const stops = [...new Set(objects.filter((o) => o.type !== 'line' && o.disruptionIds.includes(id)).map((o) => o.name))];
    const where = sections.length ? sections.slice(0, 2).join(' ; ') : stops.length ? `arrêts : ${stops.slice(0, 6).join(', ')}${stops.length > 6 ? ` (+${stops.length - 6})` : ''}` : undefined;
    out.push({ d, periods, active, where });
  }
  const weight = (x: LineDisruption) => (x.active ? 0 : 10) + (x.d.severity === 'BLOQUANTE' ? 0 : x.d.severity === 'PERTURBEE' ? 1 : 2);
  return out.sort((a, b) => weight(a) - weight(b) || a.periods[0]!.begin.getTime() - b.periods[0]!.begin.getTime());
}

/** "du lun. 14 déc. 22:45 au mar. 15 déc. 03:00", or for nightly works "5 nuits du lun. 14 au ven. 18 déc., 22:45 → 03:00". */
export function rangeText(periods: Period[], now: Date): string {
  const first = periods[0]!;
  const last = periods[periods.length - 1]!;
  if (periods.length === 1) {
    if (first.begin <= now) return first.end ? `jusqu’au ${whenLabel(first.end, now)}` : 'jusqu’à nouvel ordre';
    return `du ${whenLabel(first.begin, now)}${first.end ? ` au ${whenLabel(first.end, now)}` : ''}`;
  }
  const sameHours = periods.every((p) => hhmm(p.begin) === hhmm(first.begin) && (!p.end || !first.end || hhmm(p.end) === hhmm(first.end)));
  const days = new Set(periods.map((p) => dayKey(p.begin))).size;
  const night = first.end && dayKey(first.end) !== dayKey(first.begin);
  const span = `du ${dayLabel(first.begin)} au ${dayLabel(last.begin)}`;
  if (sameHours) return `${days} ${night ? 'nuits' : 'jours'} ${span}, ${hhmm(first.begin)} → ${first.end ? hhmm(first.end) : '?'}`;
  return `${periods.length} périodes ${span}${last.end ? ` (fin ${whenLabel(last.end, now)})` : ''}`;
}

/** The period that matters now (current, else next) and how many follow: "ce soir 22:45 → 03:00, puis 27 autres nuits jusqu’au jeu. 31 déc.". */
export function nowText(x: LineDisruption, now: Date): string {
  const all = x.d.periods;
  const current = x.periods.find((p) => p.begin <= now && (!p.end || p.end > now)) ?? x.periods[0]!;
  const head = current.begin <= now ? (current.end ? `en cours jusqu’à ${whenLabel(current.end, now)}` : 'en cours, sans date de fin') : `${whenLabel(current.begin, now)}${current.end ? ` → ${dayKey(current.end) === dayKey(current.begin) || (current.end.getTime() - current.begin.getTime() < 86_400_000) ? hhmm(current.end) : whenLabel(current.end, now)}` : ''}`;
  const later = all.filter((p) => p.begin > current.begin);
  if (!later.length) return head;
  const last = later[later.length - 1]!;
  const night = current.end && dayKey(current.end) !== dayKey(current.begin);
  return `${head}, puis ${later.length} autre${later.length > 1 ? 's' : ''} ${night ? 'nuit' : 'période'}${later.length > 1 ? 's' : ''} jusqu’au ${dayLabel(last.end ?? last.begin)}`;
}

export function disruptionText(x: LineDisruption, now: Date, maxChars = 180, mode: 'now' | 'range' = 'now'): string {
  const kind = CAUSE[x.d.cause] ?? x.d.cause;
  const sev = SEVERITY[x.d.severity];
  const body = maxChars > 0 && x.d.text && x.d.text !== x.d.title ? shorten(x.d.text, maxChars) : '';
  const parts = [`[${kind}${sev ? `, ${sev}` : ''}] ${x.d.title}`, mode === 'now' ? nowText(x, now) : rangeText(x.periods, now), x.where ? `Section : ${x.where}` : '', body];
  return parts.filter(Boolean).join(' — ');
}

export const lineStatus = defineTool({
  name: 'line_status',
  title: 'Line status (info trafic)',
  description:
    'Current disruptions and works on an Île-de-France line ("RER B", "Métro 4", "Transilien N", "T3a", "bus 128"), from IDFM info trafic: what happens, start/end (Europe/Paris) and the affected section. Without a line, uses the home line. Includes what starts within `hours` (default 24).',
  inputSchema: {
    line: lineParam,
    hours: z.number().int().min(1).max(24 * 14).optional().describe('Also show what starts within this many hours (default 24).'),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  async handler(args, ctx) {
    const line = (await resolveLine(ctx, args.line))!;
    const bulk = await ctx.bulk.get();
    const now = ctx.now();
    const list = lineDisruptions(bulk.data, line, now, new Date(now.getTime() + (args.hours ?? 24) * 3_600_000), now);
    const name = shortLineLabel(line);
    const stale = freshness(bulk, now);
    if (!list.length) return textResult(`${name} : trafic normal, aucune perturbation ni travaux signalés${args.hours ? ` dans les ${args.hours} h` : ' pour les prochaines 24 h'}${stale}.`);
    const active = list.filter((x) => x.active);
    const soon = list.filter((x) => !x.active);
    const out: string[] = [`${name}${stale} : ${active.length ? `${active.length} perturbation${active.length > 1 ? 's' : ''} en cours` : 'pas de perturbation en cours'}${soon.length ? `, ${soon.length} à venir` : ''}.`];
    const MAX = 6;
    if (active.length) out.push('En cours :', ...active.slice(0, MAX).map((x) => `- ${disruptionText(x, now)}`));
    if (soon.length) out.push('À venir :', ...soon.slice(0, Math.max(2, MAX - active.length)).map((x) => `- ${disruptionText(x, now, 120)}`));
    const hidden = list.length - Math.min(active.length, MAX) - Math.min(soon.length, Math.max(2, MAX - active.length));
    if (hidden > 0) out.push(`(+${hidden} autres : demande planned_works pour les travaux à une date donnée.)`);
    return textResult(out.join('\n'));
  },
});

export const plannedWorks = defineTool({
  name: 'planned_works',
  title: 'Planned works on a line',
  description:
    'Planned works (travaux) on an Île-de-France line between two dates, night by night: for "is the RER B running tonight / this weekend?". Dates as YYYY-MM-DD (Europe/Paris); default from now for 7 days.',
  inputSchema: {
    line: lineParam,
    from_date: z.string().max(20).optional().describe('First day, YYYY-MM-DD (default today).'),
    to_date: z.string().max(20).optional().describe('Last day included, YYYY-MM-DD (default 7 days after from_date).'),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  async handler(args, ctx) {
    const line = (await resolveLine(ctx, args.line))!;
    const now = ctx.now();
    const from = args.from_date ? parseUserDate(args.from_date, now) : now;
    if (!from) throw new ToolInputError('from_date : format attendu YYYY-MM-DD.');
    const toDay = args.to_date ? parseUserDate(args.to_date, now) : new Date(from.getTime() + 7 * 86_400_000);
    if (!toDay) throw new ToolInputError('to_date : format attendu YYYY-MM-DD.');
    const until = args.to_date ? new Date(toDay.getTime() + 86_400_000) : toDay;
    if (until <= from) throw new ToolInputError('to_date doit être après from_date.');
    const bulk = await ctx.bulk.get();
    const works = lineDisruptions(bulk.data, line, from, until, now).filter((x) => x.d.cause === 'TRAVAUX');
    const name = shortLineLabel(line);
    const range = `du ${dayLabel(from)} au ${dayLabel(new Date(until.getTime() - 1))}`;
    if (!works.length) return textResult(`${name} : aucun travaux annoncé ${range}${freshness(bulk, now)}.`);
    works.sort((a, b) => a.periods[0]!.begin.getTime() - b.periods[0]!.begin.getTime());
    const rows = works.slice(0, 10).map((x) => `- ${disruptionText(x, now, 140, 'range')}`);
    return textResult(`${name}, travaux ${range}${freshness(bulk, now)} :\n${rows.join('\n')}${works.length > 10 ? `\n(+${works.length - 10} autres)` : ''}`);
  },
});
