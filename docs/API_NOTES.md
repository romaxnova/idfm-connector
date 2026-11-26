# PRIM / Île-de-France Mobilités — API notes

What the idfm-connector can call with **one free PRIM API key**, and the open-data referentials it uses
without a key. Everything below was checked against the live services on 2026-11-23..26 (calls made with a
freshly created "new user" token); where a fact comes from documentation only, it says so.

- PRIM portal: <https://prim.iledefrance-mobilites.fr> (catalogue, account, token, "Ma consommation API").
  The website itself is behind a Cloudflare browser check; the API gateway is not.
- API gateway base: **`https://prim.iledefrance-mobilites.fr/marketplace`**
- Open-data portal (Opendatasoft, no key): **`https://data.iledefrance-mobilites.fr/api/explore/v2.1`**

## 1. Authentication

| | |
|---|---|
| Header | `apikey: <token>` (raw token, no prefix) |
| Where | PRIM account → *Mes jetons d'API* → generate. Generating a new token invalidates the previous one at once. |
| No header | `401 {"message":"No API key found in request"}` |
| Wrong/revoked key | `401 {"message":"Unauthorized"}`, `Www-Authenticate: Key` |
| Unknown path | `403` Cloudflare HTML page (not JSON) — treat as "endpoint does not exist" |
| Quota exceeded | `429` (Kong gateway; documented, not triggered in testing) |
| Language | Send `Accept-Language: fr-FR`. Node's fetch sends `*` by default, and then the disruptions bulk answers **in English** (titles and messages); curl (no header) gets French. |

The connector reads the key from `PRIM_API_KEY` only; it is never logged or committed.

## 2. Quotas (observed in response headers)

The gateway (Kong) returns, on **every** response:

```
RateLimit-Limit: 1000          RateLimit-Remaining: 999       RateLimit-Reset: 5482   (seconds to midnight UTC)
X-RateLimit-Limit-Day: 1000    X-RateLimit-Remaining-Day: 999
```

Each API has its **own** daily counter (calling stop-monitoring does not consume the Navitia quota).
Limits seen with a new token (created after 13 March 2024, "default" tier):

| API | Daily limit observed | Notes |
|---|---|---|
| SIRI Lite stop-monitoring | 1 000 | per token per day |
| SIRI Lite general-message | 1 000 | |
| SIRI Lite estimated-timetable | 1 000 | |
| Disruptions bulk (`disruptions_bulk`) | 1 000 | whole network in one call |
| Navitia v2 (places, journeys, departures, lines, traffic_reports, …) | 1 000 | shared by all Navitia endpoints except line_reports |
| Navitia v2 line_reports | 4 000 on `line_reports/lines/{line}/line_reports`, 1 000 on `stop_areas/{id}/line_reports` | counters separate from the rest of Navitia |
| Vélib' GBFS (`velib/…`) | 1 000 | |

PRIM documentation (API pages, via search snippets) states the default tier is 1 000/day and 5 req/s for
Navitia, and that higher quotas (e.g. 20 000/day, 10 req/s; 1 000 000/day for the unitary next-departures
request) can be requested from *Ma consommation API*. Consumption alerts can be configured there.

**Consequences for the connector**: cache every real-time call 30–60 s, cache referentials for a day, prefer
one bulk call over many per-line calls, read `X-RateLimit-Remaining-Day` and refuse politely (without calling)
below a safety margin, and report a 429 as "quota PRIM du jour épuisé".

## 3. Identifiers (how the referentials connect)

| Concept | Opendatasoft field | SIRI form | Navitia form | Example (Fontenay-aux-Roses) |
|---|---|---|---|---|
| Line | `id_line` / `id` | `STIF:Line::C01743:` | `line:IDFM:C01743` | RER B = `C01743` |
| Zone d'arrêt (ZdA, monomodal stop place) | `zdaid`, `arrets-lignes.stop_id` = `IDFM:monomodalStopPlace:43125` or `IDFM:43125` | `STIF:StopArea:SP:43125:` | — | 43125 |
| Zone de correspondance (ZdC, interchange) | `zdcid` | — | `stop_area:IDFM:70133` | 70133 |
| Arrêt / quai (stop point) | `arrid` | `STIF:StopPoint:Q:473953:` | `stop_point:IDFM:473953` | quay 2B |

- ZdA → ZdC: `zones-d-arrets` (`zdaid` → `zdcid`). One ZdC groups the ZdAs of all modes at a station
  (Châtelet–Les Halles = `stop_area:IDFM:474151`).
- SIRI stop-monitoring is best queried at **ZdA level** (`STIF:StopArea:SP:<zdaid>:`): it returns every
  line and direction. A single quay (`StopPoint:Q`) often returns nothing (other direction / other mode).

## 4. Real-time APIs (PRIM key)

### 4.1 Next departures — SIRI Lite StopMonitoring  ✅ real-time

`GET /marketplace/stop-monitoring?MonitoringRef=STIF:StopArea:SP:43125:`

Optional: `LineRef=STIF:Line::C01743:`. Response ~13 KB for a RER station.

```
Siri.ServiceDelivery.StopMonitoringDelivery[0].MonitoredStopVisit[]:
  MonitoredVehicleJourney:
    LineRef.value                      "STIF:Line::C01743:"
    DirectionRef.value                 "Aller" | "Retour"
    DestinationName[0].value           "Châtelet Les Halles"
    VehicleJourneyName[0].value        "MITA39"   (RER/Transilien mission code)
    VehicleFeatureRef[]                ["shortTrain"] | ["longTrain"]
    MonitoredCall:
      StopPointName[0].value, DestinationDisplay[0].value
      AimedDepartureTime / ExpectedDepartureTime      ISO UTC ("2026-11-26T22:38:49.000Z")
      AimedArrivalTime / ExpectedArrivalTime
      DepartureStatus / ArrivalStatus  onTime | delayed | cancelled | early | arrived | missed | noReport
      DeparturePlatformName.value      "2B"
      VehicleAtStop                    bool
      ExpectedQuayRef via DepartureStopAssignment
```

Delay = Expected − Aimed; cancellation = `DepartureStatus: "cancelled"`. Unknown/empty: `MonitoredStopVisit: []`.

Global variant (all stops in one call, documented as "requête globale", much lower quota on the default
tier): `GET /marketplace/stop-monitoring` without `MonitoringRef` — not used.

### 4.2 Traffic messages — SIRI Lite GeneralMessage  ✅ real-time

`GET /marketplace/general-message?LineRef=STIF:Line::C01743:` (also accepts `StopPointRef`; without
filter returns all messages, large).

```
Siri.ServiceDelivery.GeneralMessageDelivery[0].InfoMessage[]:
  InfoChannelRef.value     "Perturbation" | "Information" | "Commercial"
  RecordedAtTime, ValidUntilTime (ISO UTC)
  Content.LineRef[].value, Content.StopPointRef[].value
  Content.Message[]: { MessageType: "SHORT_MESSAGE" | "TEXT_ONLY", MessageText: { value, lang } }
```

These are the texts displayed on station screens (plain text, French). No start date, only `ValidUntilTime`.
Not used by the tools for now: the disruptions bulk carries the same information with dates and sections.

### 4.3 Estimated timetable — SIRI Lite EstimatedTimetable  ✅ real-time

`GET /marketplace/estimated-timetable?LineRef=STIF:Line::C01743:` → every running vehicle journey of the
line with all its calls (`EstimatedVehicleJourney[].EstimatedCalls`). ~190 KB for RER B late evening.
Not used by the first tools (stop-monitoring is lighter); useful later for "where is my train".

### 4.4 Disruptions bulk (Info trafic)  ✅ real-time + planned works

`GET /marketplace/disruptions_bulk/disruptions/v2` — the whole network in one call, ~1.3 MB, refreshed
continuously (`lastUpdatedDate`).

```
{ disruptions: [ {                      // ~840 items
    id, title, shortMessage, message (HTML, entities),
    cause:    TRAVAUX | PERTURBATION | INFORMATION,
    severity: BLOQUANTE | PERTURBEE | INFORMATION,
    tags: ["Actualité", …],
    applicationPeriods: [{ begin: "20261214T224500", end: "20261215T030000" }],   // local Paris time
    lastUpdate,
    impactedSections?: [{ lineId, from: {type,id,name}, to: {type,id,name} }]     // affected section
  } ],
  lines: [ {                             // ~800 items
    id: "line:IDFM:C01743", name, shortName, mode ("RapidTransit", "Metro", "Bus", "Tramway", "LocalTrain"…),
    networkId,
    impactedObjects: [{ type: "line" | "stop_point" | "stop_area", id, name, disruptionIds: [...] }]
  } ],
  lastUpdatedDate }
```

Best source for `line_status` and `planned_works`: one call answers every line (cache it). Night works
come as many application periods (one per night).

### 4.5 Navitia v2 (IDFM journey planner)  theoretical + real-time

Base: `GET /marketplace/v2/navitia/<api>` (coverage already fixed to IDFM; `/v2/navitia/coverage` → 404).
Dates are local Paris time, `YYYYMMDDTHHMMSS`. Useful params everywhere: `depth=0`,
`disable_geojson=true`, `count`. The root `/v2/navitia/` lists every endpoint:

| Endpoint | Use | Real-time? | Observed size |
|---|---|---|---|
| `places?q=…&type[]=stop_area` | autocomplete (accents/typos tolerated) | — | 2–5 KB |
| `pt_objects?q=…&type[]=line` | find a line by name | — | |
| `journeys?from=&to=&datetime=&datetime_represents=departure\|arrival&count=` | itineraries | yes (`data_freshness=realtime` default) | 140 KB for 2 journeys |
| `stop_areas/{id}/departures` | next departures (all modes) | mixed: `data_freshness` per row = `realtime` / `base_schedule` / `adapted_schedule` | 175 KB (trim with depth=0) |
| `stop_areas/{id}/arrivals`, `stop_schedules`, `route_schedules`, `terminus_schedules` | timetables | theoretical (+adapted) | |
| `line_reports/lines/{line}/line_reports` | disruptions of one line, incl. lifts | yes | **1.5 MB for RER B** (111 disruptions with all impacted stops) — separate 4 000/day quota |
| `traffic_reports` | disruptions grouped by network | yes | |
| `stop_areas/{id}/line_reports` | disruptions affecting a station (lifts, closures) plus those of every line calling there | yes | 90 KB – 2 MB depending on current works (line-wide works list all their stops) |
| `coord/{lon;lat}/places_nearby`, `isochrones`, `lines`, `routes`, `stop_points`, `networks`, `vehicle_journeys`, `pois`, `access_points`, `disruptions` | referential / misc | — | `lines/line:IDFM:C01743` = 486 KB |
| `equipment_reports` | lift/escalator status | **not available** (`404 "No code type exists into equipment provider"`) | |

Journey shape (what the `journey` tool needs):

```
journeys[]: { type: best|fastest|non_pt_walk|…, duration (s), nb_transfers,
              departure_date_time, arrival_date_time, status ("SIGNIFICANT_DELAYS", "NO_SERVICE", …),
              durations: { total, walking },
              sections[]: { type: public_transport|street_network|transfer|waiting|crow_fly,
                            mode (walking), duration, from.name, to.name,
                            display_informations: { commercial_mode, code ("B"), direction, network,
                                                    links[{type:"disruption", id}] } } }
disruptions[]: same shape as line_reports (messages[].text, severity.effect, application_periods)
```

Lift outages appear as Navitia disruptions tagged `"Ascenseur"` on the stop area (e.g. Châtelet–Les Halles
"Panne de l'ascenseur … Quai 3 direction RER D Nord"). Note: some lift messages keep a one-year application
period although the text names an earlier end date — show the text, not the period.

### 4.6 Vélib' Métropole (GBFS)  ✅ real-time

`GET /marketplace/velib/station_status.json` (~470 KB, all stations: `num_bikes_available`,
`num_bikes_available_types[{mechanical},{ebike}]`, `num_docks_available`, `is_renting`, `stationCode`,
`ttl: 3600`). `station_information.json` presumably follows GBFS naming (not yet called). Not used now.

## 5. Referentials — Opendatasoft, no key

`GET https://data.iledefrance-mobilites.fr/api/explore/v2.1/catalog/datasets/<id>/records?where=…&limit=…`
or full download `…/<id>/exports/json`. Quota header: `X-RateLimit-Limit: 1000000` per day, anonymous.

| Dataset id | Content | Rows | Export | Used for |
|---|---|---|---|---|
| `arrets-lignes` | stop × line: `stop_id`, `stop_name`, `id` (line), `shortname`, `route_long_name`, `mode`, `operatorname`, `nom_commune`, coords | 74 727 | 4.3 MB gz, 12 s | **find_stop** (fuzzy index, lines per stop) |
| `zones-d-arrets` | ZdA → ZdC, type, town | 17 962 | 1.1 MB | SIRI ↔ Navitia id mapping |
| `referentiel-des-lignes` | `id_line`, `shortname_line`, `transportmode`, `networkname` (RER, Transilien, Métro…), colours, operator | 2 133 | 0.2 MB | **line name → id** ("RER B", "Métro 4", "Transilien N") |
| `arrets`, `relations`, `zones-de-correspondance`, `acces`, `relations-acces`, `arrets-transporteur`, `poles-d-echange` | full stop referential (quays, accesses, exits) | | | later: exits, accesses |
| `accessibilite-en-gare` | accessibility level per station | 459 | | later: accessibility tool |
| `emplacement-des-gares-idf` | railway stations by line | 1 287 | | |
| `positionnement-dans-la-rame` | where to board for the exit | 5 239 | | later |
| `parking_relais_idf`, `parking-velos-ile-de-france-mobilites`, `maisons-du-velo-…` (Véligo) | P+R, bike parkings, Véligo points | | | later: bikes/Véligo |
| `jcdecaux-bike-stations-data` | VélO2 / Cristolib real-time availability | 2 923 | | later |
| `grands-travaux-ete-2026` | summer works maps (PNG/PDF files) | 54 | | not machine-readable |
| `fiches-horaires-et-plans` | links to timetables and maps (PDF) | 4 144 | | later |
| `etat-des-ascenseurs`, `perimetre-des-donnees-tr-disponibles-plateforme-idfm` | lift status, real-time coverage | — | **403 ForbiddenAccess** via API (export works only for login) | — |

Static GTFS: dataset `offre-horaires-tc-gtfs-idfm` (one ZIP link) — not needed while Navitia is available.

## 6. Not yet used (candidates for later tools)

- `estimated-timetable` (live train positions along a line), global `stop-monitoring`
- Navitia `isochrones`, `places_nearby`, `route_schedules`, `terminus_schedules`, `vehicle_journeys`
- Vélib' GBFS `station_status.json` (+ `station_information.json`)
- Referentials: accesses/exits (`acces`), accessibility (`accessibilite-en-gare`), boarding position
  (`positionnement-dans-la-rame`), P+R, Véligo, bike parkings
- APIs listed in the PRIM catalogue but not verified here (website not readable from the build machine):
  GTFS-RT feeds, "messages affichés sur les écrans" bulk feed (`idfm-ivtr-info_trafic`), on-demand transport.
  To confirm from the PRIM catalogue when adding them.

## 7. Real-time vs theoretical at a glance

| Need | Source | Freshness |
|---|---|---|
| Next trains at a station | SIRI stop-monitoring | real-time (Expected vs Aimed) |
| Line disruptions / works | disruptions_bulk (or Navitia line_reports) | real-time feed of planned + unplanned |
| Station screen messages | SIRI general-message | real-time |
| Itineraries | Navitia journeys | theoretical + real-time adaptations, disruptions linked per section |
| Lifts | Navitia line_reports (`tags: Ascenseur`) | real-time, partial |
| Stops / lines names and ids | Opendatasoft referentials | daily |

## 8. How the connector uses them (quota budget)

| Tool | Calls per question (before cache) | Cache |
|---|---|---|
| `next_departures` | 1 stop-monitoring per stop zone asked (1 for a line at a station, up to 3 for a big station without a line) | 30 s per zone |
| `line_status`, `planned_works` | 1 disruptions bulk, shared by every line | 120 s |
| `station_status` | 1 disruptions bulk (shared) + 1 Navitia `stop_areas/{id}/line_reports` | 120 s |
| `journey` | 1 Navitia journeys (+1 places when a name is not a station) | 60 s (places 1 h) |
| `find_stop` | 0 (open data, downloaded once a day, kept on the volume) | 24 h |

When an API's daily counter reaches 0 (or a 429 comes back) it is not called again until its reset time; the
last answer is served instead for up to 30 minutes, marked with its age.
