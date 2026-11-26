import { test } from 'node:test';
import assert from 'node:assert/strict';
import { silentLogger } from '../log.js';
import { fakeFetch, fixture, testContext } from '../test-support.js';
import { PrimClient, quotaBucket } from './client.js';
import { parseBulk, parseJourneys, parseStopMonitoring } from './idfm.js';
import { htmlToText, matchScore, normalize, parseLocal, parseUserDate, shorten, toLocalStamp } from './text.js';

test('normalize ignores accents, case, dashes and expands St/Ste', () => {
  assert.equal(normalize('Châtelet–Les Halles'), 'chatelet les halles');
  assert.equal(normalize("St-Michel Notre-Dame"), 'saint michel notre dame');
  assert.equal(normalize('  Gare de l’Est '), 'gare de l est');
});

test('matchScore: exact > prefix > words > typos', () => {
  const exact = matchScore('fontenay aux roses', 'fontenay aux roses');
  const prefix = matchScore('fontenay', 'fontenay aux roses');
  const words = matchScore('roses fontenay', 'fontenay aux roses');
  const typo = matchScore('fontenay aux rose', 'fontenay aux roses');
  assert.ok(exact > prefix && prefix > words && words > 0.7 && typo > 0.7, `${exact} ${prefix} ${words} ${typo}`);
  assert.ok(matchScore('zzzyx', 'fontenay aux roses') < 0.4);
});

test('htmlToText and shorten make info trafic messages readable', () => {
  assert.equal(htmlToText('<p>P&#233;riode : en semaine<br>Le trafic est <strong>interrompu</strong>&nbsp;!</p><ul><li>Paul Bert</li></ul>'), 'Période : en semaine\nLe trafic est interrompu !\n- Paul Bert');
  assert.equal(shorten('un deux trois quatre cinq', 14), 'un deux trois…');
});

test('Paris local times both sides of the DST change', () => {
  assert.equal(parseLocal('20261214T224500')!.toISOString(), '2026-12-14T21:45:00.000Z');
  assert.equal(parseLocal('20260715T080000')!.toISOString(), '2026-07-15T06:00:00.000Z');
  assert.equal(toLocalStamp(new Date('2026-07-15T06:00:00Z')), '20260715T080000');
  const now = new Date('2026-11-26T22:30:00Z');
  assert.equal(parseUserDate('08:30', now)!.toISOString(), '2026-11-26T07:30:00.000Z');
  assert.equal(parseUserDate('2026-12-14', now)!.toISOString(), '2026-12-13T23:00:00.000Z');
  assert.equal(parseUserDate('demain', now), undefined);
});

test('quota buckets follow the gateway counters', () => {
  assert.equal(quotaBucket('stop-monitoring'), 'stop-monitoring');
  assert.equal(quotaBucket('v2/navitia/journeys'), 'navitia');
  assert.equal(quotaBucket('v2/navitia/stop_areas/stop_area:IDFM:1/line_reports'), 'navitia-line-reports');
  assert.equal(quotaBucket('disruptions_bulk/disruptions/v2'), 'disruptions_bulk');
});

test('PrimClient: sends the key and French, caches, shares a call in flight, reads quotas', async () => {
  const { impl, calls } = fakeFetch();
  let seenHeaders: Headers | undefined;
  const spy = (async (url: string, init?: RequestInit) => {
    seenHeaders = new Headers(init?.headers);
    return impl(url, init);
  }) as typeof fetch;
  const c = new PrimClient({ apiKey: 'test-key', baseUrl: 'https://prim.test/marketplace', log: silentLogger, fetchImpl: spy });
  const [a, b] = await Promise.all([c.get('disruptions_bulk/disruptions/v2', {}, 60), c.get('disruptions_bulk/disruptions/v2', {}, 60)]);
  await c.get('disruptions_bulk/disruptions/v2', {}, 60);
  assert.equal(calls.length, 1);
  assert.equal(a.fetchedAt, b.fetchedAt);
  assert.equal(seenHeaders!.get('apikey'), 'test-key');
  assert.match(seenHeaders!.get('accept-language')!, /^fr/);
  assert.deepEqual({ ...c.quotas.get('disruptions_bulk'), resetsAt: undefined, seenAt: undefined }, { limit: 1000, remaining: 999, resetsAt: undefined, seenAt: undefined });
});

test('PrimClient: unknown path (firewall HTML) is "not found", not a key problem', async () => {
  const { impl } = fakeFetch([]);
  const c = new PrimClient({ apiKey: 'test-key', baseUrl: 'https://prim.test/marketplace', log: silentLogger, fetchImpl: impl });
  await assert.rejects(c.get('nope', {}, 60), (err: Error & { kind?: string }) => err.kind === 'not_found');
});

test('parsers read the recorded responses', () => {
  const deps = parseStopMonitoring(fixture('siri-stop-monitoring-fontenay.json'), '43125');
  assert.equal(deps.length, 9);
  assert.deepEqual(
    { line: deps[0]!.lineId, dest: deps[0]!.destination, platform: deps[0]!.platform, status: deps[0]!.status, dir: deps[0]!.direction },
    { line: 'STIF:Line::C01743:', dest: 'Châtelet Les Halles', platform: '2B', status: 'onTime', dir: 'Retour' },
  );
  assert.equal(parseStopMonitoring(fixture('siri-stop-monitoring-empty.json'), '1').length, 0);
  const bulk = parseBulk(fixture('disruptions-bulk.json'));
  const rerB = bulk.lines.get('C01743')!;
  assert.ok(rerB.some((o) => o.type === 'line'));
  const works = bulk.disruptions.get('89063746-a8b7-416d-8555-f652a1d106a2')!;
  assert.equal(works.cause, 'TRAVAUX');
  assert.equal(works.periods.length, 5);
  assert.equal(works.periods[0]!.begin.toISOString(), '2026-12-14T21:45:00.000Z');
  assert.doesNotMatch(works.text, /&#|<p>/);
  const j = parseJourneys(fixture('navitia-journeys.json'));
  assert.equal(j.journeys[0]!.legs.find((l) => l.kind === 'transit')!.line, 'RER B');
});

test('referential: stations by name, lines by what people say, stop ids to stations', async () => {
  const ref = await testContext().referential.get();
  assert.equal(ref.searchStations('fontenay aux rose')[0]!.station.id, '70133');
  assert.equal(ref.searchStations('Châtelet–Les Halles')[0]!.station.id, '474151');
  assert.equal(ref.searchStations('CHATELET')[0]!.station.id, '71264');
  const one = (q: string) => ref.findLines(q).map((m) => m.line.label);
  assert.deepEqual(one('RER B'), ['RER B']);
  assert.deepEqual(one('b'), ['RER B']);
  assert.deepEqual(one('Métro 4'), ['Métro 4']);
  assert.deepEqual(one('M4'), ['Métro 4']);
  assert.deepEqual(one('ligne 14'), ['Métro 14']);
  assert.deepEqual(one('T3a'), ['Tram T3a']);
  assert.deepEqual(one('Transilien N'), ['Transilien N']);
  assert.deepEqual(one('C01743'), ['RER B']);
  assert.match(one('bus 128')[0]!, /^Bus 128/);
  assert.equal(ref.stationOfStop('stop_point:IDFM:monomodalStopPlace:43125')?.id, '70133');
  assert.equal(ref.stationOfStop('STIF:StopArea:SP:45102:')?.id, '474151');
  assert.equal(ref.stationOfStop('stop_area:IDFM:474151')?.id, '474151');
  const fontenay = ref.stations.get('70133')!;
  assert.deepEqual(ref.linesOf(fontenay).map((l) => l.label)[0], 'RER B');
});
