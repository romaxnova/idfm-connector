import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, defaultRoutes, fixture, RECORDED_AT, testContext, type Route } from '../../test-support.js';
import { findStop, nextDepartures } from './stops.js';
import { lineStatus, plannedWorks } from './lines.js';
import { stationStatus, withoutStationName } from './station.js';
import { journey } from './journey.js';

const prim = (ctx: { calls: URL[] }) => ctx.calls.filter((u) => u.pathname.includes('/marketplace/'));

test('next_departures: home station by default, Paris times, platform, mission; one PRIM call cached', async () => {
  const ctx = testContext();
  const r = await call(nextDepartures, {}, ctx);
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /^Fontenay-aux-Roses, à 23:30 :/);
  assert.match(r.text, /RER B → Châtelet Les Halles : 23:38 \(9 min\), à l’heure \(voie 2B, MITA39\)/);
  assert.match(r.text, /RER B → Robinson : 23:41/);
  assert.equal(r.text.split('\n').length, 7); // header + 6 departures
  await call(nextDepartures, { direction: 'Robinson' }, ctx);
  assert.equal(prim(ctx).filter((u) => u.pathname.endsWith('/stop-monitoring')).length, 1, 'second answer comes from the cache');
});

test('next_departures: direction filter, and the destinations when nothing matches', async () => {
  const ctx = testContext();
  const r = await call(nextDepartures, { direction: 'robinson' }, ctx);
  assert.doesNotMatch(r.text, /Châtelet Les Halles :/);
  const none = await call(nextDepartures, { stop: 'Fontenay aux roses', direction: 'Massy' }, ctx);
  assert.match(none.text, /aucun départ vers « Massy ».*Destinations annoncées : Châtelet Les Halles, Robinson/);
});

test('next_departures: a line at a big station asks only its zone, and flags delays', async () => {
  const ctx = testContext();
  const r = await call(nextDepartures, { stop: 'Chatelet les halles', line: 'RER A' }, ctx);
  assert.match(r.text, /^Châtelet - Les Halles — RER A/);
  assert.match(r.text, /RER A → Poissy : 00:15 \(46 min\), retard 2 min \(prévu 00:13\)/);
  const sm = prim(ctx).filter((u) => u.pathname.endsWith('/stop-monitoring'));
  assert.deepEqual(sm.map((u) => [u.searchParams.get('MonitoringRef'), u.searchParams.get('LineRef')]), [['STIF:StopArea:SP:45102:', 'STIF:Line::C01742:']]);
});

test('next_departures: cancelled and delayed trains are said so', async () => {
  const body = fixture('siri-stop-monitoring-fontenay.json') as { Siri: { ServiceDelivery: { StopMonitoringDelivery: { MonitoredStopVisit: { MonitoredVehicleJourney: { MonitoredCall: Record<string, unknown> } }[] }[] } } };
  const visits = body.Siri.ServiceDelivery.StopMonitoringDelivery[0]!.MonitoredStopVisit;
  visits[0]!.MonitoredVehicleJourney.MonitoredCall['DepartureStatus'] = 'cancelled';
  const second = visits[1]!.MonitoredVehicleJourney.MonitoredCall;
  second['ExpectedDepartureTime'] = new Date(new Date(second['AimedDepartureTime'] as string).getTime() + 7 * 60_000).toISOString();
  const routes: Route[] = [{ match: (u) => u.pathname.endsWith('/stop-monitoring'), body }, ...defaultRoutes()];
  const r = await call(nextDepartures, {}, testContext({ routes }));
  assert.match(r.text, /23:38 supprimé/);
  assert.match(r.text, /retard 7 min/);
});

test('next_departures: unknown station suggests the closest ones; a line not calling there is refused', async () => {
  const ctx = testContext();
  const typo = await call(nextDepartures, { stop: 'Fontaine aux Rozes' }, ctx);
  assert.equal(typo.isError, true);
  assert.match(typo.text, /Je ne trouve pas d’arrêt « Fontaine aux Rozes ». Voulais-tu dire : Fontenay-aux-Roses — RER B/);
  const nowhere = await call(nextDepartures, { stop: 'Zzzyx' }, ctx);
  assert.match(nowhere.text, /Je ne trouve pas d’arrêt « Zzzyx »/);
  const wrongLine = await call(nextDepartures, { stop: 'Fontenay-aux-Roses', line: 'Métro 4' }, ctx);
  assert.match(wrongLine.text, /Métro 4 ne dessert pas Fontenay-aux-Roses/);
  assert.equal(prim(ctx).length, 0, 'nothing asked of PRIM for a bad request');
});

test('line_status: home line, current works with section and end, upcoming ones', async () => {
  const ctx = testContext();
  const r = await call(lineStatus, {}, ctx);
  assert.match(r.text, /^RER B : 1 perturbation en cours, 1 à venir\./);
  assert.match(r.text, /\[Travaux, trafic perturbé\] RER B : Aéroport CDG2\/Mitry Châtelet Les H\. — en cours jusqu’à ven\. 27 nov\. 03:00, puis 24 autres nuits jusqu’au ven\. 1 janv\./);
  assert.match(r.text, /Section : Mitry - Claye ↔ Châtelet - Les Halles ; Aéroport CDG \(Terminal 2\) - TGV ↔ Châtelet - Les Halles/);
  assert.doesNotMatch(r.text, /<p>|&#/);
});

test('line_status: metro stop not served, quiet line, unknown line', async () => {
  const ctx = testContext();
  const m4 = await call(lineStatus, { line: 'M4' }, ctx);
  assert.match(m4.text, /Métro 4 : 1 perturbation en cours/);
  assert.match(m4.text, /arrêts non desservis.*arrêts : Saint-Michel/);
  const bus = await call(lineStatus, { line: 'bus 128' }, ctx);
  assert.match(bus.text, /^Bus 128 : trafic normal/);
  const bad = await call(lineStatus, { line: 'RER Z' }, ctx);
  assert.equal(bad.isError, true);
  assert.equal(prim(ctx).filter((u) => u.pathname.includes('disruptions_bulk')).length, 1, 'one bulk call serves every line');
});

test('planned_works: nights between two dates', async () => {
  const r = await call(plannedWorks, { line: 'RER B', from_date: '2026-12-14', to_date: '2026-12-18' }, testContext());
  assert.match(r.text, /^RER B, travaux du lun\. 14 déc\. au ven\. 18 déc\. :/);
  assert.match(r.text, /Aulnay-sous-Bois Aéroport CDG2 14-18\/12 — 5 nuits du lun\. 14 déc\. au ven\. 18 déc\., 22:45 → 03:00/);
  const none = await call(plannedWorks, { line: 'bus 128', from_date: '2026-12-14' }, testContext());
  assert.match(none.text, /aucun travaux annoncé/);
  const bad = await call(plannedWorks, { line: 'RER B', from_date: 'demain' }, testContext());
  assert.equal(bad.isError, true);
});

test('station_status: works at the station, lifts out of order (deduplicated), state of each line', async () => {
  const r = await call(stationStatus, { stop: 'Châtelet–Les Halles' }, testContext());
  assert.match(r.text, /^Châtelet - Les Halles : aucune fermeture signalée, la station est desservie\./);
  assert.match(r.text, /Ascenseurs \/ escaliers mécaniques en panne \(4\) :/);
  assert.match(r.text, /- Panne de l'ascenseur situé Salle d'accès <> Quai 3, direction RER D Nord/);
  assert.match(r.text, /Lignes : RER D perturbé .*RER A perturbé .*RER B perturbé/);
  assert.equal(withoutStationName('Châtelet Les Halles Panne ascenseur', 'Châtelet - Les Halles'), 'Panne ascenseur');
});

test('journey: from home, at a given time, direct RER B; walking-only option left out', async () => {
  const ctx = testContext();
  const r = await call(journey, { to: 'Châtelet - Les Halles', datetime: '2026-11-27T08:30' }, ctx);
  assert.match(r.text, /^Fontenay-aux-Roses → Châtelet - Les Halles, départ ven\. 27 nov\. 08:30 :/);
  assert.match(r.text, /1\) 08:31 → 08:55, 24 min, direct\./);
  assert.match(r.text, /RER B Fontenay-aux-Roses → Châtelet - Les Halles/);
  assert.doesNotMatch(r.text, /3 h|à pied 3/);
  const q = prim(ctx).find((u) => u.pathname.endsWith('/journeys'))!;
  assert.equal(q.searchParams.get('from'), 'stop_area:IDFM:70133');
  assert.equal(q.searchParams.get('to'), 'stop_area:IDFM:474151');
  assert.equal(q.searchParams.get('datetime'), '20261127T083000');
});

test('journey: arrive_by, and a place that is not a station goes through the planner search', async () => {
  const ctx = testContext();
  await call(journey, { from: 'Fontenay-aux-Roses', to: 'Châtelet', datetime: '09:00', arrive_by: true }, ctx);
  const q = prim(ctx).find((u) => u.pathname.endsWith('/journeys'))!;
  assert.equal(q.searchParams.get('datetime_represents'), 'arrival');
  assert.equal(q.searchParams.get('datetime'), '20261126T090000');
  const addr = await call(journey, { to: '10 rue de Rivoli' }, ctx);
  assert.equal(addr.isError, false, addr.text);
  assert.match(addr.text, /→ Champ de Mars Tour Eiffel/);
  assert.ok(prim(ctx).some((u) => u.pathname.endsWith('/places') && u.searchParams.get('q') === '10 rue de Rivoli'));
});

test('find_stop: fuzzy, accents ignored, with ids', async () => {
  const r = await call(findStop, { query: 'chatlet' }, testContext());
  assert.match(r.text, /Châtelet \(Paris 1er\) — Métro 1, Métro 4/);
  assert.match(r.text, /station 71264 \(Navitia stop_area:IDFM:71264\) ; zones 42587 metro/);
  const exact = await call(findStop, { query: 'FONTENAY AUX ROSES' }, testContext());
  assert.match(exact.text.split('\n')[0]!, /^- Fontenay-aux-Roses — RER B/);
});

test('quota used up: said plainly, and PRIM is not called again until it resets', async () => {
  const routes: Route[] = [{ match: (u) => u.pathname.endsWith('/stop-monitoring'), status: 429, body: { message: 'API rate limit exceeded' }, headers: { 'x-ratelimit-remaining-day': '0', 'x-ratelimit-limit-day': '1000', 'ratelimit-reset': '3600' } }, ...defaultRoutes()];
  const ctx = testContext({ routes });
  const r = await call(nextDepartures, {}, ctx);
  assert.equal(r.isError, true);
  assert.match(r.text, /Quota PRIM du jour épuisé pour les prochains passages ; il repart à 00:30/);
  await call(nextDepartures, { stop: 'Châtelet - Les Halles' }, ctx);
  assert.equal(prim(ctx).filter((u) => u.pathname.endsWith('/stop-monitoring')).length, 1);
  // Other APIs have their own counter.
  const status = await call(lineStatus, {}, ctx);
  assert.equal(status.isError, false);
});

test('no key or a refused key: the answer says how to fix it', async () => {
  const noKey = await call(lineStatus, {}, testContext({ env: { PRIM_API_KEY: '' } }));
  assert.match(noKey.text, /Aucune clé PRIM.*PRIM_API_KEY/);
  const wrong = await call(lineStatus, {}, testContext({ env: { PRIM_API_KEY: 'old-key' } }));
  assert.match(wrong.text, /PRIM refuse la clé API/);
});

test('stale copy served when PRIM fails after a first answer', async () => {
  let up = true;
  const routes: Route[] = [
    { match: (u) => !up && u.pathname.includes('/marketplace/'), status: 503, body: {} },
    ...defaultRoutes(),
  ];
  let at = RECORDED_AT.getTime();
  const ctx = testContext({ routes });
  // Move time forward past the cache TTL by swapping the clocks.
  (ctx.prim as unknown as { now: () => number }).now = () => at;
  ctx.now = () => new Date(at);
  await call(lineStatus, {}, ctx);
  up = false;
  at += 5 * 60_000;
  const r = await call(lineStatus, {}, ctx);
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /données d’il y a 5 min/);
});
