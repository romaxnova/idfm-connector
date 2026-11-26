<img src="assets/icon.png" alt="" width="72">

# IDFM Connector

Let Claude answer your everyday transport questions in Île-de-France, with live data from Île-de-France Mobilités: the next trains at your station, whether your line is disrupted, works tonight or this weekend, lifts out of order, and the best way to get somewhere.

You run your own copy with your own free PRIM key. Answers are short and in French, made to be read aloud, with times in Paris time.

## What you can ask Claude

- "Prochains RER à la maison ?" (your home station, set once)
- "Le RER B roule normalement ce soir ?"
- "Il y a des travaux sur la ligne N ce week-end ?"
- "Les ascenseurs marchent à Châtelet–Les Halles ?"
- "Comment aller à la Tour Eiffel demain à 8 h 30 ?"

## Tools

| Tool | What it answers | PRIM data |
|---|---|---|
| `next_departures(stop?, line?, direction?)` | Next departures at a station, live: minutes to wait, delays, cancellations, platform | SIRI Lite stop-monitoring |
| `line_status(line?, hours?)` | Disruptions and works on a line now and in the next hours, with start/end and the affected section | Info trafic (disruptions bulk) |
| `planned_works(line?, from_date?, to_date?)` | Works on a line between two dates, night by night | Info trafic (disruptions bulk) |
| `station_status(stop?)` | Is the station served, what affects it, lifts out of order, state of each line | Info trafic + Navitia line reports |
| `journey(from?, to, datetime?, arrive_by?)` | Itineraries: duration, transfers, walking time, disruptions on the legs | Navitia journeys |
| `find_stop(query)` | Which station a name means (accents and typos ignored), with its ids | IDFM open data (no quota) |

Without a station or a line, tools use your home station (`HOME_STOP`) and line (`HOME_LINE`). An unknown name answers with the closest ones ("Voulais-tu dire…").

## Set it up

About 10 minutes. You need a Claude account and a free PRIM account.

### 1. Get a PRIM key (free)

1. Create an account on [prim.iledefrance-mobilites.fr](https://prim.iledefrance-mobilites.fr).
2. In your account, open your API tokens (*Mes jetons d'API*) and generate one. Copy it.
   Generating a new token makes the previous one stop working at once.

A new token allows 1,000 calls a day per API (next departures, info trafic, journey planner each count separately). The connector caches answers so a normal day uses a small part of it, and says so plainly if the quota runs out. You can ask PRIM for more under *Ma consommation API*.

### 2. Start your server (Railway)

**One click:** press **Deploy on Railway** (the button appears here once the template is published, see [docs/railway-template.md](docs/railway-template.md)), sign in to Railway, and fill in:

- `ADMIN_PASSWORD`: a password of 12+ characters. You type it once, when Claude connects.
- `PRIM_API_KEY`: the token from step 1.
- `HOME_STOP` and `HOME_LINE` (optional): e.g. `Fontenay-aux-Roses` and `RER B`.

**By hand:** deploy this repository as a Railway service with a **volume at `/data`** and **one replica**, set the variables above (`npm run generate-secrets` prints a password), then **Settings → Networking → Generate domain**.

### 3. Add it to Claude

Settings → Connectors → **Add custom connector**, and paste `https://<your domain>/mcp`. Claude opens a page of your server asking for the admin password: sign in and approve. It then works in Claude on the web, on your computer and on your phone.

Your server's page (`https://<your domain>/`) shows that address, and `/admin` shows how much of today's PRIM quota is left.

## Updates

Every push to `main` publishes the server as a public image, `ghcr.io/romaxnova/idfm-connector:latest`; `:stable` is the version checked on a running server, the one the template uses. A server deployed from the template gets the new version when it redeploys.

## What it costs

- **The software, PRIM and IDFM open data:** nothing.
- **The server:** Railway starts with a free trial, then about 5 dollars a month. Any Docker host works too (`compose.yaml`).

## Privacy

It calls Île-de-France Mobilités (PRIM) and IDFM's open-data portal, and nothing else. It stores no personal data: the list of stops and lines, and the random tokens that keep Claude connected (as hashes). The stations and trips you ask about are not logged.

## For developers

- `npm test` runs the tests on recorded PRIM responses (`test/fixtures`); no key or network needed.
- `npm run dev` runs it locally with a `.env` (copy `.env.example`).
- [docs/API_NOTES.md](docs/API_NOTES.md) lists every PRIM endpoint found, with parameters, quotas and response shapes, including those not used yet (Vélib', live train positions, accessibility…).
- The sign-in part (OAuth for Claude, admin password) is the same code as the [Telegram](https://github.com/romaxnova/telegram-connector) and [WhatsApp](https://github.com/romaxnova/whatsapp-connector) connectors.

## License

Free software under the [GNU AGPL v3](LICENSE). If you run a modified copy for other people, the license asks you to share your changes (set `SOURCE_URL` to where they are).
