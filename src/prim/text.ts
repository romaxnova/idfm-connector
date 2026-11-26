/**
 * Text and time helpers: name matching that ignores accents, case and punctuation, plain text out of
 * the HTML that info trafic messages carry, and times in Europe/Paris.
 */

/** "Châtelet–Les Halles" → "chatelet les halles"; "St-Michel" → "saint michel". */
export function normalize(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/œ/g, 'oe')
    .replace(/æ/g, 'ae')
    .replace(/[’'`´"“”«»\-–—_/\\.,;:()[\]{}!?&+]+/g, ' ')
    .replace(/\b(st)\b/g, 'saint')
    .replace(/\b(ste)\b/g, 'sainte')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Levenshtein distance, two rows, stopping early above `max`. */
export function editDistance(a: string, b: string, max = Infinity): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = new Array<number>(b.length + 1);
  let cur = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      if (cur[j]! < rowMin) rowMin = cur[j]!;
    }
    if (rowMin > max) return max + 1;
    [prev, cur] = [cur, prev];
  }
  return prev[b.length]!;
}

/** Similarity of two normalized strings between 0 and 1 (1 = identical). */
export function similarity(a: string, b: string): number {
  const len = Math.max(a.length, b.length);
  if (!len) return 1;
  return 1 - editDistance(a, b, len) / len;
}

/**
 * How well a normalized query matches a normalized name, 0..1. Exact beats prefix beats "every word
 * of the query starts a word of the name" beats typo distance, so "fontenay" finds "Fontenay-aux-Roses"
 * and "chatlet" still finds "Châtelet".
 */
export function matchScore(query: string, name: string): number {
  if (!query || !name) return 0;
  if (query === name) return 1;
  if (name.startsWith(`${query} `) || name.startsWith(query)) return 0.92 - Math.min(0.1, (name.length - query.length) / 200);
  const qt = query.split(' ');
  const nt = name.split(' ');
  const covered = qt.every((q) => nt.some((n) => n.startsWith(q)));
  if (covered) return 0.82 - Math.min(0.1, (nt.length - qt.length) / 40);
  // Typos: each query word against its best name word, and the whole string.
  let words = 0;
  for (const q of qt) {
    let best = 0;
    for (const n of nt) best = Math.max(best, similarity(q, n.slice(0, Math.max(q.length, n.length))));
    words += best;
  }
  const wordScore = (words / qt.length) * 0.78;
  return Math.max(wordScore, similarity(query, name) * 0.8);
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', eacute: 'é', egrave: 'è', ecirc: 'ê', agrave: 'à', acirc: 'â', ccedil: 'ç', ocirc: 'ô', ucirc: 'û', ugrave: 'ù', icirc: 'î', iuml: 'ï', euml: 'ë', rsquo: '’', lsquo: '‘', laquo: '«', raquo: '»', hellip: '…', ndash: '–', mdash: '—', oelig: 'œ', Eacute: 'É', Agrave: 'À' };

/** Plain text from the small HTML fragments of info trafic messages. */
export function htmlToText(html: string): string {
  return html
    .replace(/<\s*(br|\/p|\/li|\/div|\/h\d)\s*\/?>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, name: string) => ENTITIES[name] ?? m)
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/** At most `max` characters, cut at a word boundary with an ellipsis. */
export function shorten(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.–-]+$/, '')}…`;
}

/** Navitia and disruption times ("20261214T224500", Paris local time) as a Date. */
export function parseLocal(value: string, timeZone = 'Europe/Paris'): Date | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(value);
  if (!m) return undefined;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  // The offset of that wall-clock time in the zone, found by formatting a first guess there.
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const offset = zoneOffsetMs(guess, timeZone);
  let t = guess - offset;
  const offset2 = zoneOffsetMs(t, timeZone);
  if (offset2 !== offset) t = guess - offset2;
  return new Date(t);
}

function zoneOffsetMs(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(at));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(at / 1000) * 1000;
}

/** A Date as Navitia's local "YYYYMMDDTHHMMSS". */
export function toLocalStamp(date: Date, timeZone = 'Europe/Paris'): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return `${get('year')}${get('month')}${get('day')}T${get('hour')}${get('minute')}${get('second')}`;
}

/** "22:38" in the zone. */
export function hhmm(date: Date, timeZone = 'Europe/Paris'): string {
  return new Intl.DateTimeFormat('fr-FR', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
}

/** "lun. 14 déc." in the zone. */
export function dayLabel(date: Date, timeZone = 'Europe/Paris'): string {
  return new Intl.DateTimeFormat('fr-FR', { timeZone, weekday: 'short', day: 'numeric', month: 'short' }).format(date);
}

/** Calendar day key "2026-12-14" in the zone. */
export function dayKey(date: Date, timeZone = 'Europe/Paris'): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/** "14 déc. 22:45" — or just "22:45" when it is today. */
export function whenLabel(date: Date, now: Date, timeZone = 'Europe/Paris'): string {
  return dayKey(date, timeZone) === dayKey(now, timeZone) ? hhmm(date, timeZone) : `${dayLabel(date, timeZone)} ${hhmm(date, timeZone)}`;
}

/** "28 min", "1 h 05". */
export function durationLabel(seconds: number): string {
  const min = Math.round(seconds / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`;
}

/** Parses a date or date-time the user gave ("2026-12-14", "2026-12-14T08:30", "08:30") as Paris time. */
export function parseUserDate(value: string, now: Date, timeZone = 'Europe/Paris'): Date | undefined {
  const v = value.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2}))?$/.exec(v);
  if (m) return parseLocal(`${m[1]}${m[2]}${m[3]}T${(m[4] ?? '00').padStart(2, '0')}${m[5] ?? '00'}00`, timeZone);
  m = /^(\d{1,2})[:h](\d{2})?$/.exec(v);
  if (m) {
    const day = dayKey(now, timeZone).replace(/-/g, '');
    return parseLocal(`${day}T${m[1]!.padStart(2, '0')}${m[2] ?? '00'}00`, timeZone);
  }
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(v)) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? undefined : d;
  }
  return undefined;
}
