# CLAUDE.md

## Project Goal

Build **Spot On**, a web application that collects, normalizes, deduplicates, searches, and displays amateur radio spot data from multiple sources.

Current goals:

* Manage saved spot sources.
* Support telnet DX Cluster, DX Summit HTTP, POTA API, and RBN telnet as live spot sources.
* Support RBN skimmer filtering by proximity, region, and favorites.
* Support 13 Colonies as a dedicated event tracking tab.
* Support Field Day as a dedicated event tracking tab with per-band section matrices and an All-bands totals view.
* Support Special Events as a dedicated tab, combining scheduled event data from multiple sources (ARRL, VA3RJ, 425 DX News) with live spot feeds.
* Support HRD Logbook dupe checking with a persistent floating panel.
* Allow one or more spot sources to be active simultaneously.
* Parse incoming data from each source independently using separate parsers.
* Normalize source data into common internal objects where practical.
* Deduplicate general DX spots from multiple sources.
* Display parsed spots in live sortable tables with filters.
* Provide a global Search All Sources feature.
* Display UTC and local/configurable clocks.
* Display current solar propagation conditions (SSN, SFI, A, Kp, X-Ray) with per-metric tooltips.
* Support optional QRZ XML callsign lookups.
* Allow the user to set and persist dashboard tab order.
* Show active amateur radio nets from NetLogger (live) and NetFinder (scheduled), with manual favorites.
* Show ranked ham radio news (Top News) from RSS feeds, with headlines linking to the publisher.
* Show this week's contests (on now / coming up) with a rules link for each.
* Show live DMR activity on the BrandMeister network (talking now, busiest talkgroups) with a Listen link for each talkgroup.

---

# Development Discipline

When making changes:

* Look for redundant code and remove it.
* Avoid duplicate logic — reuse existing functions.
* Keep configuration simple and centralized.
* Prefer clear, maintainable code over clever code.
* Update this file when project assumptions change.
* Follow the owner's standing engineering rules in `C:\TradeAdvisor\boilerplate.md` (read-only — never edit that file). How they apply here is summarized under "Engineering Rules As Applied Here".

Claude should learn from the current implementation and avoid repeating earlier mistakes.

---

# Important Source-Format Rule

Every spot source has a completely different format. Do not assume sources look alike.

Each source type must have its own parser:

* Telnet DX Cluster parser
* DX Summit HTTP parser
* POTA API parser
* RBN telnet parser
* Special Events: separate parsers per source (ARRL HTML, VA3RJ HTML, 425 DX HTML), all run by one shared source runner

Do not fix one source by breaking another. Test each source independently.

---

# Architecture

```text
Browser UI
      │
      │ WebSocket
      ▼
Local Backend (Node.js / Express)
      │
      ├── TCP / Telnet       → DX Cluster
      ├── HTTP Polling       → DX Summit
      ├── HTTP / JSON API    → POTA
      ├── TCP / Telnet       → RBN
      ├── HTTP Scraping      → RBN skimmer directory (HTML)
      ├── HTTP Scraping      → ARRL Special Events (HTML)
      ├── HTTP Scraping      → VA3RJ DX Calendar (HTML)
      ├── HTTP Scraping      → 425 DX News Calendar (HTML)
      ├── PowerShell / ADODB → HRD Logbook (.mdb)
      ├── HTTP Polling       → HamQSL Solar XML (propagation data)
      ├── HTTP Polling       → News RSS feeds (AmateurRadio.com, The SWLing Post)
      ├── HTTP Polling       → WA7BNM Contest Calendar (ICS calendar file)
      └── WebSocket stream   → BrandMeister last-heard feed (DMR tab, only while that tab is on screen)
```

The backend is responsible for: opening telnet connections, polling HTTP/API sources, parsing each source format separately, normalizing and deduplicating spots, logging into telnet clusters, sending structured objects to the browser, performing optional QRZ XML lookups, querying HRD Logbook for dupe checks, and fetching solar propagation data (HamQSL XML, every 15 minutes).

The frontend must never communicate directly with telnet servers or expose QRZ credentials.

---

# Engineering Rules As Applied Here

Established by the boilerplate audit. Keep new code inside these lines.

**Secrets and local files.** `.env` (QRZ login), `dupe-config.json`, `nets-config.json`, `.claude/` and `node_modules/` are gitignored and must stay untracked. Never commit them, never print their values.

**Network exposure.** The server listens on `127.0.0.1` only. `SPOTON_HOST=0.0.0.0` opens it to the LAN (there is no login, so only do that on a trusted network); `SPOTON_PORT` changes the port (default 3000, the launcher reads the same variable).

**One way to do each thing (server.js).**
* `httpGet` is the only outbound HTTP function: 15 s timeout, 5 redirects, 10 MB cap, http/https only. `openDmrStream` is the only outbound WebSocket.
* `writeFileAtomic` is the only way config files are written (temp file + rename). Save functions throw on failure and change in-memory settings only after the file is on disk; routes answer 500 with the reason — never `ok` for a save that did not happen.
* `makeBoundedCache` for every lookup cache (QRZ, POTA park): 500 entries, 12 h.
* `sanitizeSource` validates every source the browser sends (name, type, host/port or http(s) URL, poll interval clamped to 30 s – 24 h) and passes on only the fields the server uses. `startSource` starts any type; `stopSource` releases any type's timers/socket.
* Polled sources (DX Summit, POTA, all Special Events types) share one lifecycle: `pollerFor` → `runPollLoop` → `startPolledSource`. Telnet sources (DX cluster, RBN) share `openTelnetSocket`. A stopped or restarted source can never act on its replacement (`isCurrentSource`).
* Tunable numbers and service URLs are named constants at the top of server.js — no new inline timeouts or URLs.

**Honest state.** A feed that answers but yields no readable spots is an error, not "connected, 0 spots". When the browser loses the server the status badge says so. Skipped sources are reported in the Console tab.

**Errors.** No empty `catch`. Either handle it, show it to the user (alert / message line / Console tab), or log it with a comment saying why continuing is safe. Client code uses `postJson`, which throws with the server's explanation when a request is refused.

**Browser.** Text from feeds goes through `esc()`; links from scraped data go through `safeUrl()` (http/https only). Free text that may contain web addresses (Special Events popup: title, location, QSL, website, description, supplemental notes) goes through `linkify()`, which escapes the text and makes `http(s)://` and `www.` addresses clickable in a new tab. Live tables redraw through `scheduleRender` (at most once per 200 ms) and keep at most 5000 rows each (`MAX_SPOT_ROWS`, `MAX_RBN_ROWS`). No built-in callsign: first run asks for it in Configure.

**Launcher.** `start-dxspots.vbs` runs from its own folder and stops only the Node process listening on the Spot On port — never `taskkill /IM node.exe`.

---

# User Interface

Header: Configure | Connect | Disconnect | [Dupe Mode ☐] [Dupe Panel] | Connected

Clock bar: UTC clock | Local clock | Search All [input ✕] [Search]

Clock bar: UTC clock | Local clock | Solar SSN {n} | SFI {n} | A {n} | Kp {n} | X-Ray {class} | Search All [input ✕] [Search]

Tabs: Live Spots | POTA | RBN | Special Events | Active Nets | News | Contests | DMR | 13 Colonies | Field Day | Search | Console

Tab order is user-configurable and persisted in localStorage. See **Tab Order** section.

Each tab with a spot table follows the Live Spots pattern: sortable columns, filter bar, time-desc default sort, QRZ links on callsigns/spotters.

## Visual Distinction

* **Search All** input — blue theme (`#7eb8f7`), dark blue background, bold blue label.
* **QRZ ad-hoc lookup** inputs — amber theme (`#d4952a`), warm dark background, label reads "QRZ" (not "Callsign").
* All lookup/search inputs have an inline ✕ clear button that appears when the field has content.

---

# Visual Style

Dark theme. Avoid dark gray text on near-black backgrounds.

```text
Normal text:    #E6E6E6
Secondary text: #BFC7D5
```

Links, clickable callsigns, and interactive elements must be visually obvious.

---

# Clocks

Two clocks always visible. UTC clock (always UTC). Configurable clock (user-selectable time zone, 12/24-hour format, default America/New_York 12-hour). Clock settings saved to localStorage.

---

# Propagation Bar

A compact bar between the clock bar and tab bar showing current solar/geomagnetic conditions.

**Placement:** Inline in the clock bar, between the Local clock and the Search All input. Separated by borders. No separate bar row.

**Display:** `Solar SSN {n} | SFI {n} | A {n} | Kp {n} | X-Ray {class}` — age indicator after X-Ray.

**Data source:** HamQSL solar XML (`https://www.hamqsl.com/solarxml.php`). Backend polls every 15 minutes at startup (not tied to Connect). Cached data sent to new WS clients on connect. WS message type: `propagation`.

**Metrics fetched from XML tags:** `<sunspots>` (SSN), `<solarflux>` (SFI), `<aindex>`, `<kindex>`, `<xray>`.

**Severity coloring** (subtle classes, not garish):
- SSN/SFI: `prop-good` ≥ 75 / ≥ 100, `prop-fair` ≥ 25 / ≥ 70, `prop-poor` below those, `prop-unknown` if missing.
- A-index: `prop-good` ≤ 7, `prop-fair` ≤ 15, `prop-poor` ≤ 29, `prop-storm` 30+.
- Kp: `prop-good` ≤ 3, `prop-fair` ≤ 4, `prop-poor` ≤ 5, `prop-storm` 6+.
- X-Ray: `prop-good` A/B, `prop-fair` C, `prop-poor` M, `prop-storm` X.

**Tooltips:** Each metric span has `data-metric` attribute. A single shared `#propTooltip` div is positioned on `mouseover` and hidden on `mouseleave`. Tooltips include the metric's full name, plain-English explanation, value ranges, current value, and a reminder that these are indicators, not guarantees. Current value is read live from the metric span at hover time.

The bar must remain compact — no height increase to the overall layout. No click popup on individual metrics; the tooltip is hover-only.

---

# Spot Sources

Supported types for live spots: Telnet DX Cluster, HTTP feed, POTA API, RBN telnet.

Special Events sources are separate (see Special Events Tab section).

## Defaults

```json
[
  { "name": "IK4PKL",       "type": "telnet",     "host": "ik4pkl.ddns.net",                         "port": 7300, "enabled": true  },
  { "name": "WA9PIE-2",     "type": "telnet",     "host": "134.122.7.227",                           "port": 8000, "enabled": false },
  { "name": "DX Summit 100","type": "http",       "url": "http://www.dxsummit.fi/text/dx100.html",   "pollSeconds": 60, "enabled": true  },
  { "name": "POTA Spots",   "type": "pota-api",   "url": "https://api.pota.app/spot/",               "pollSeconds": 60, "enabled": true  },
  { "name": "RBN CW/RTTY",  "type": "rbn-telnet", "host": "telnet.reversebeacon.net",                "port": 7000, "enabled": false },
  { "name": "RBN FT8",      "type": "rbn-telnet", "host": "telnet.reversebeacon.net",                "port": 7001, "enabled": false }
]
```

RBN is disabled by default (high volume) and does not auto-start on Connect. Operator starts RBN manually from the RBN tab Start/Stop buttons.

---

# Connection Behavior

On Connect: start each enabled non-RBN source. Telnet DX Clusters log in and issue `sh/dx 100`. DX Summit and POTA poll at configured intervals. RBN started manually from its tab; pressing Connect leaves a running RBN feed alone (Disconnect stops everything). A source the server rejects (bad host, bad URL) is skipped and named in the Console tab. All sources deduplicate general spots; POTA/RBN are not deduplicated against cluster data.

Connection status colors: Gray=Disconnected, Yellow=Connecting, Green=Connected, Orange=Partial, Red=Error.

---

# Data Objects

## Common Spot
`time, date, band, mode, frequency, dxCall, comment, spotter, sources[], rawLines[]`

## POTA Spot
`activator, frequency, band, mode, park, parkName, location, spotTime, spotAge, comments, spotter, source, rawJson`

## RBN Spot
`heardCall, frequency, band, mode, signalDb, speed, skimmerCall, skimmerGrid, spotTime, spotAge, source, rawLine`

RBN spots are not shown in Live Spots. Useful for propagation analysis.

## Normalized Special Event

See **Special Events Tab → Normalized Event Object** (single definition, kept there).

---

# Deduplication

## Live Spots
Likely duplicate: same DX Call + same Spotter + frequency within 0.5 kHz + time within 10 minutes. On match: merge `sources[]`, preserve `rawLines[]`, show one row. POTA and RBN are never deduplicated against cluster data.

## Special Events
Two records are the same event when the **callsign matches and the date ranges overlap** (a record with no usable dates matches any range). The highest-confidence record wins and keeps its own details; each lower-confidence duplicate is folded in: its source name goes into `sources[]`, its URL into `sourceUrls[]`, frequencies/bands/callSigns are unioned, blank fields (website, QSL, dates) are filled, and its description is kept as a `supplemental[]` note shown in the detail popup. Same callsign on non-overlapping dates (e.g. a club's monthly K3S activations) stays as separate events. Never show the same callsign/event twice.

---

# Band Detection

| Range kHz | Band | | Range kHz | Band |
|---:|---|---|---:|---|
| 1800–2000 | 160m | | 28000–29700 | 10m |
| 3500–4000 | 80m  | | 50000–54000 | 6m  |
| 5330–5405 | 60m  | | 144000–148000 | 2m |
| 7000–7300 | 40m  | | 420000–450000 | 70cm |
| 10100–10150 | 30m | | | |
| 14000–14350 | 20m | | | |
| 18068–18168 | 17m | | | |
| 21000–21450 | 15m | | | |
| 24890–24990 | 12m | | | |

---

# Mode Detection

Comment text has priority. FT8/FT4 watering holes use ±3 kHz tolerance.

| Mode | Trigger |
|---|---|
| FT8 | Comment contains FT8, or near FT8 watering hole |
| FT4 | Comment contains FT4, or near FT4 watering hole |
| Digital | Comment contains RTTY, PSK, JS8, or DIGI |
| CW | Comment contains CW, or in CW sub-band |
| Voice | Comment contains SSB, USB, LSB, PHONE, or in phone sub-band |
| Unknown | None of the above |

FT8 watering holes (kHz): 1840, 3573, 5357, 7074, 10136, 14074, 18100, 21074, 24915, 28074, 50313, 144174, 432174.
FT4 watering holes (kHz): 3575, 7047, 10140, 14080, 18104, 21140, 24919, 28180, 50318, 144170, 432170.

CW sub-bands: 1800–1840, 3500–3600, 7000–7125, 10100–10150, 14000–14150, 18068–18110, 21000–21200, 24890–24930, 28000–28300, 50000–50100, 144000–144100, 420000–432100.

Voice sub-bands: 1840–2000, 3600–4000, 5330–5405, 7125–7300, 14150–14350, 18110–18168, 21200–21450, 24930–24990, 28300–29700, 50100–54000, 144200–148000, 432200–450000.

---

# Filters

**Live Spots:** Band, Mode, Source, Freeform Search, US Spotters Only (K/N/W/A prefix).

**POTA:** Band, Mode, Activator, Park, Location, Freeform Search.

**RBN:** Two layers:
1. Skimmer filter: All Skimmers, Nearest (5/10/25), Within Distance (100/250/500/1000 mi), Region, Favorites, Individual.
2. Row filters: Band, Mode, Heard Call, Skimmer, Skimmer Grid, Freeform Search.

RBN Start/Stop buttons live in a dedicated `#rbnControlBar` between the filter bar and the table. They must never be placed inside the filter bar — the filter bar uses `flex-wrap: wrap` and extra skimmer controls can cause the bar to grow, pushing off elements at the end.

**Special Events:** Status (Active+Upcoming default; Active Only, Upcoming Only, All), State, Band, Freeform Search.

---

# RBN Skimmer Database

Each entry: Callsign, Grid Square, Latitude, Longitude, Country, Region.

**Source of truth:** the RBN's own skimmer directory, `https://www.reversebeacon.net/cont_includes/status.php?t=skt` — one `<tr>` per skimmer with callsign (including `-N` suffix), 6-char grid, DXCC prefix and continent. The backend fetches it at startup and every 6 hours (not tied to Connect), caches it, and sends it to the browser as WS `skimmer_list` (also on WS connect). The **Refresh Skimmers** button re-fetches it. RBN spot lines carry no location, so without this list the distance and region filters cannot work.

The built-in `SKIMMER_DB` table in index.html is only an offline fallback; directory entries replace it (`mergeSkimmerList()`).

**Lookups** go through `skimmerInfo(call)`: exact callsign first, then the base callsign (`K1HTV-4` → `K1HTV`).

**Region assignment** (`regionForSkimmer()`): DXCC `VE` → Canada; DXCC `K` → one of the five US regions by lat/lon box (Alaska etc. → Other North America); otherwise by continent (EU/SA/AF/AS/OC); remaining North America → Other North America.

Skimmer regions: Northeast US, Southeast US, Midwest US, Southwest US (includes TX/OK/AR/LA), Northwest US, Canada, Europe, South America, Africa, Asia, Oceania, Other North America.

**Filters must never fail silently.** `#rbnFilterNote` (in `#rbnControlBar`) explains what the Skimmer Filter is doing:
* Distance filters (Nearest / Within) with no Home Grid Square: show **no spots** and a message to set it in Configure — never fall back to showing everything.
* Nearest N: picks the N closest skimmers *currently being heard* and lists them with distances.
* Skimmers with no known location are excluded from distance and region filters and counted in the note.

**Clear** resets the row filters *and* the Skimmer Filter (back to All Skimmers).

**Callsign lookups:** QRZ and dupe-check lookups strip station suffixes first (`baseCallsign()`: `N2SUB-1` → `N2SUB`, `K9OB-@` → `K9OB`). The table still displays the full skimmer name.

---

# Home Station Configuration

Home Callsign and Home Grid Square (Maidenhead). Used for RBN distance-based filters. Both are in Configure and can always be typed by hand.

**Missing Home Grid** (`ensureHomeGrid()`, run at startup once QRZ status is known, and again whenever a distance filter is chosen without a grid):

1. Look up the Home Callsign (or the Login Callsign if none is set) on QRZ. If QRZ returns a grid, save it silently and note it in the Console.
2. If QRZ is off, fails, or has no grid for the call: open Configure with the Home Grid box focused and a message saying why. Asked at most once per page load.

Configure has a **Get from QRZ** button next to Home Grid. A QRZ lookup never overwrites a grid the user already has unless that button is pressed. Grid must be 4 or 6 characters (`GRID_RE`); Configure will not close on an invalid grid (blank is allowed).

---

# QRZ XML Lookup

Optional. Triggered by user action only — never automatic. Credentials stored as backend environment variables (`QRZ_USERNAME`, `QRZ_PASSWORD`, `QRZ_ENABLED`) in the gitignored `.env` file. Never exposed to browser, never committed. **Test Login** in Configure tests what is typed (blank fields fall back to the saved values) without saving, so a login can be checked before Save; username and password are trimmed of stray spaces.

Popup shows: Callsign, Name, City, State, Country, Grid, County, CQ Zone, ITU Zone, QRZ URL.

When dupe check is enabled, QRZ info appears inside the dupe panel instead of a standalone popup.

---

# HRD Logbook Dupe Check

Optional read-only check against the HRD Logbook `.mdb` file. Windows only.

## Database Access

Uses PowerShell 5.1+ with ADODB COM objects. **Do not use cscript.exe** — the old JScript engine lacks `JSON.stringify`.

Provider: `Microsoft.ACE.OLEDB.12.0` with fallback to `Microsoft.Jet.OLEDB.4.0`.

**Actual HRD schema:**
* Table: `TABLE_HRD_CONTACTS_V01` (not `HRD_CONTACTS_V01`)
* `COL_TIME_ON`: full datetime string `MM/DD/YYYY HH:MM:SS` (not separate date/time columns)
* `COL_FREQ`: frequency in **Hz** (e.g. `28181263` = 28.181 MHz) — divide by 1,000,000
* `COL_CALL`, `COL_BAND`, `COL_MODE`: as expected

## Configuration

Stored in `dupe-config.json` on the backend (not localStorage, not .env).

* Enable/disable (boolean)
* HRD Logbook path
* Dupe time window: 24h / 48h / 72h / 1 week / Ever / Custom (value + unit)

The header has a **Dupe Check** checkbox to toggle enable/disable without opening Configure. A **Dupe Panel** button opens the panel standalone. Both sync with the Configure dialog checkbox.

## Dupe Check Panel

Persistent floating panel, draggable, always-on-top. Opened by clicking a callsign (when dupe enabled) or via the Dupe Panel header button.

**Panel controls:**
* Callsign input with ✕ clear button — Enter or Check button triggers lookup
* Band dropdown (Any Band + all bands)
* Mode dropdown (Any Mode / CW / Voice / Digital)
* Time window dropdown (24h / 48h / 72h / 1 week / Ever)
* Filter selections are saved to localStorage and restored on page load

**Behavior:**
* When opened from a spot click, band and mode pre-fill from the spot context.
* When opened standalone, user sets band/mode/window manually.
* All QSOs for the callsign are returned regardless of filter parameters.
* Contacts that match band + mode + time window are highlighted red (dupe).
* Contacts matching band + mode but outside the time window are highlighted yellow (worked before).
* Non-matching contacts are shown unformatted.
* Status badge: DUPE / NOT A DUPE / WORKED BEFORE — reflects the active filter parameters.
* "Any Band" or "Any Mode" selections match all contacts for that dimension.
* QRZ info (if enabled) is shown inside the panel.

## Mode Normalization

| HRD Mode | Spot On Group |
|---|---|
| CW | CW |
| SSB / USB / LSB / AM / FM / DSTAR / D-STAR | Voice |
| FT8 / FT4 / RTTY / PSK / JS8 / DIGITAL | Digital |

## Safety

Read-only. Never modify the HRD database. Handle missing file and locked database gracefully. The log path must be a plain `.mdb`/`.accdb` path (`isSafeMdbPath` — it is placed in a connection string); the default is the current Windows user's HRD folder. The query runs through `execFile` (no command shell) from a randomly named temp script.

---

# 13 Colonies Tab

Specialized view — qualifying spots forwarded from Live Spot Engine. No direct external connection.

Stations: K2A–K2M (13 colonies), WM3PEN (Philadelphia), GB13COL (Great Britain), TM13COL (France).

Award modes: Voice, Digital, CW (same mapping as Field Day).

Worked Matrix: station × mode, toggleable, persisted in localStorage.

Spot Table: shows only wanted (not-yet-worked) station/mode combos. Columns: Time, Station, Location, Mode, Band, Frequency, Spotter, Source, Comment.

---

# Field Day Tab

Qualifying spots: comment contains `FD` (word boundary) or `Field Day` (case-insensitive).

## Band Sub-Tabs

Bands: 160m, 80m, 40m, 20m, 15m, 10m, 6m — each with an independent section matrix.

**All tab:** Aggregate totals across all bands. A section/mode light is green if worked on any band. Read-only — switch to a specific band to toggle individual lights.

## Award Modes

| Spot Mode | Award Mode |
|---|---|
| CW | CW |
| Voice / SSB / USB / LSB / Phone | Voice |
| All others (FT8, FT4, Digital, etc.) | Digital |

## Section Matrix

85 official ARRL W/VE sections displayed as a 5-column grid, sorted alphabetically by section code. Each cell: section code (bold), full name (muted), Voice / Digital / CW lights. Red = not worked, Green = worked. Click to toggle. Worked state persisted in localStorage per band/section/mode.

On startup, a one-time migration removes any localStorage entries for obsolete section codes (e.g. CFL, NJ) without clearing valid worked state.

## Clear Button

Every band tab (including All) has a Clear button. Clicking shows a confirmation dialog warning that worked state will be lost. Clearing a band tab resets only that band. Clearing the All tab resets all bands.

## Spot Table

Shows only unworked section/mode spots for the current band. Columns: Time, Age, Mode, Band, Freq, DX Call, Comment, Spotter, Source. A section/mode turning green immediately hides matching spots.

---

# Special Events Tab

Combines scheduled special-event data from multiple sources with live spot feeds. Not a static calendar — shows what's active and what's coming.

## Data Sources and Priority

| Priority | Source | Confidence | Notes |
|---|---|---|---|
| 1 | Manual / built-in | 1.00 | Known recurring events (13 Colonies callsigns, etc.). |
| 2 | ARRL Special Events | 0.95 | U.S. primary. Multi-page; slow — see performance note. |
| 3 | VA3RJ DX Calendar | 0.90 | International. `https://www.qsl.net/va3rj/dx_cal.html` (0.80 when classified by callsign shape only). |
| 4 | 425 DX News Calendar | 0.85 | Supplemental international. Filter for SE language. |
| 5 | 1x1 Callsign DB | 0.75 | Validation only. Non-fatal if unavailable. |

When the same callsign+date appears in multiple sources, the higher-confidence source wins. Lower-confidence source kept as a supplemental note only. Show events with confidence ≥ 0.75.

### Special-Event Classification (425 DX and VA3RJ)

Both calendars mix DXpeditions with special events. Only special events are kept. One shared keyword list (`SE_KEYWORDS` in server.js, tested by `hasSeLanguage()`): special event, special call, anniversary, celebrat, commemorat, award, SES, certificate, centenary, birthday, jubilee, memorial, years of, `[C]`.

VA3RJ additionally accepts a row at confidence 0.80 when the callsign itself is obviously special (3+ consecutive digits, 7+ characters, or a US 1x1).

Callsigns printed as placeholders (`VU4x`, `PI75xx`) are rejected — they can never match a live spot (`normalizeAnnouncedCall()`).

### 425 DX Parsing

Each calendar row is `<td>period</td><td><p><b>HEADLINE</b></p><code>ENTITY - description</code></td>`.

* **Callsigns come from the HEADLINE** (`DA100LH, DL100LH, DK100LH: special callsigns`), the text before the colon split on commas / "and". Do NOT pull callsigns out of the description — it also names operators and QSL managers, and the old approach made the QSL manager the event callsign. Fallback when the headline has none: "active as CALL".
* **One event per announced callsign**, so every call gets its own SE badge and can merge with VA3RJ.
* **Period column** forms: `till 31/12`, `till 05/01 2027`, `26/12-01/01 2027`, `28/12`, `December`, `January 2027`, `till ??/01 2027`. A printed year belongs to the end date; years more than 2 away from now are typos (`2017`) and ignored. Month-only periods are flagged approximate. See `parse425Period()`.

### VA3RJ Parsing

One table (`summary="DX Calendar"`), one `<tr>` per callsign, six unclosed `<td>` cells: Call | DXCC (entity name is in the cell's `title`) | IOTA | Start `YYYY-MM-DD` | End `YYYY-MM-DD` (gray with `?` = approximate) | Comment. Dates carry real years. `[C]` in the comment = certificate. Title = comment text before "QSL"; QSL info = text from "QSL" on. Bands are read from ranges like `160-10m` in the comment (`bandsFromText()`).

## Source Runner

All SE source types share one runner: `SE_FETCHERS` maps source type → fetcher (`special-events-html` ARRL, `425dx-se`, `va3rj-se`). Each fetcher resolves to `{ events, parsed, rejectReasons }`. `pollSeSource` handles one poll (health, caching, broadcast) for every type; scheduling and start/stop come from the shared polled-source runner (`startPolledSource` / `runPollLoop`) used by all HTTP sources. To add a source: write a fetcher, add it to `SE_FETCHERS`, add the type to the client's source-type list and `DEFAULT_SOURCES` (bump `SOURCES_VER`).

## Normalized Event Object

Every source normalizes to this shape. New date-quality fields are required:

```json
{
  "eventId": "",
  "source": "",
  "title": "",
  "callSign": "",
  "callSigns": [],
  "startDate": "",
  "endDate": "",
  "startTimeUtc": "",
  "endTimeUtc": "",
  "city": "",
  "state": "",
  "locationText": "",
  "frequencies": [],
  "bands": [],
  "qslInfo": "",
  "certificateInfo": "",
  "website": "",
  "description": "",
  "confidence": 1.0,
  "rawText": "",
  "dateQuality": "Exact",
  "dateWarning": "",
  "sortStartUtc": "2026-08-29",
  "startIso": "2026-08-29",
  "endIso": "2026-08-30",
  "entity": "",
  "sourceUrl": "",
  "sources": [],
  "sourceUrls": [],
  "supplemental": [],
  "lastUpdated": 0
}
```

`startDate` / `endDate` are display strings ("Mon D"). `startIso` / `endIso` (`YYYY-MM-DD`, `""` when unknown) are the real dates and are what status, sorting and merging use. `sources[]`, `sourceUrls[]` and `supplemental[]` (`{ source, text }`) are added by the merge step. `callSigns[]` is always an array.

### Date Resolution (backend only)

* ARRL: the year is in the `<h3>` span (`06/06/2026 | `); an end date earlier than the start crosses New Year.
* VA3RJ: full ISO dates on the page.
* 425 DX: year printed in the period column when it is not the current year.
* No year available: `inferIsoRange()` picks the earliest occurrence that did not end more than 30 days ago (calendars list current and upcoming events).

The browser never guesses years — it only compares `startIso` / `endIso` with now.

### Date Quality Values

| Value | Meaning |
|---|---|
| Exact | Both start and end dates known |
| Partial | Only one date side known |
| Unknown | No usable date |

`sortStartUtc` rules:
- If start known: `sortStartUtc` = `startIso`
- If only end known: `sortStartUtc` = `endIso` (DateQuality = Partial)
- If neither known: `sortStartUtc` = `"9999-12-31"` (DateQuality = Unknown)

An Exact event can still carry a `dateWarning` ("End date is approximate"); the table shows a small amber ≈ with the warning as its tooltip.

Never leave `sortStartUtc` null. Use `"9999-12-31"` as the far-future sentinel.

## Status Computation

Computed client-side from `startIso` / `endIso` (end date is inclusive through the end of that UTC day). Returns one of 7 status codes:

| Status | Condition | UI Label | Color |
|---|---|---|---|
| active | start ≤ now ≤ end | ACTIVE | Green |
| upcoming | now < start | UPCOMING | Blue |
| expired | now > end | EXPIRED | Gray |
| active_unknown_start | no start, now ≤ end | ACTIVE? | Amber |
| upcoming_unknown_end | has start, now < start, no end | UPCOMING? | Amber |
| active_unknown_end | has start, now ≥ start, no end | ACTIVE? | Amber |
| date_unknown | neither date known | DATE UNKNOWN | Dark gray |

## Default Filter Behavior

The default view ("Active + Upcoming") shows only high-confidence, clean records:

**Shown:** active, upcoming (exact dates, any confidence ≥ 0.85)  
**Hidden:** expired, date_unknown, active_unknown_start, upcoming_unknown_end, active_unknown_end

Uncertain-date records remain in the cache. They become visible when the user selects "All (incl. uncertain)" from the Status filter. They also appear in Heard Today if spotted live.

## ARRL HTML Parsing

URL pattern: `https://www.arrl.org/special_events/search/page:PAGENUM/model:Event`

Each event is a `<li>` inside `<ul>` inside `<div class="list2">`. The `<h3>` contains the event title (strip the `<span>` date prefix). The `<p>` bold section holds `Mon D-Mon D, HHMMz-HHMMz, CALLSIGN`. The rest of the `<p>` is free text with city/state, organization, frequencies (MHz), QSL info, contact, and website.

**Critical parser rule:** Use `indexOf('class="list2"')` then `indexOf('<ul>')` to locate the event list. Do NOT use a lazy regex like `/([\s\S]*?)<\/div>/` — it stops at the first nested `</div>` (the nav/pagination div) and finds nothing.

Pagination: detect total from "Results X to Y of N" header, fetch pages with 1500 ms courtesy delay between requests.

**Performance note:** ARRL pagination with up to 10 pages × 1.5 s delay = potentially 15+ seconds per refresh. Always serve cached data immediately; refresh in background. Never block the UI on an ARRL fetch. Cached events are sent to new WebSocket clients on connect.

## Callsign Index

After collecting and normalizing events from all sources, maintain a fast in-memory callsign lookup. Keyed by callsign, used to attach an **SE badge** to matching live spots. The backend keeps its own index (`seCallIndex`, rebuilt on every merge) for Heard Today.

**SE badge** (`<span class="se-event-badge">SE</span>`) appears inline with the callsign in the Live Spots table.

## Live Spot Integration

Reuse existing DX Cluster, DX Summit, and RBN feeds. No separate connection for Special Events. Enrich spots on ingest if the callsign is in the SE callsign index.

## Heard Today

A section at the top of the tab listing special-event callsigns **spotted live in the last 24 hours** (rolling window, not the UTC calendar day — an evening operator would otherwise see an empty list right after 0000Z). Hidden entirely when nothing has been heard.

* Tracked on the backend (`seHeard`, `noteSeHeard()`), so it survives page reloads; cleared when the server restarts.
* Fed by DX Cluster, DX Summit and RBN spots. A spot counts when its callsign is in the callsign index **and** that event is on the air now (±1 day margin, or dates unknown). Suffixes are tolerated: `K3Y/3`, `9A44FF/P` match the base call.
* The same spot relayed by a second source is one sighting, not two. Cluster history uses the spot's own time, not arrival time.
* Spots that arrive before the event list has finished loading are re-checked after each merge (`rescanRecentSpotsForSe()`).
* Columns: Last Heard (UTC + age; green when under 15 min), Callsign, Event, Freq, Band, Mode, Spotter, Spots, Bands Heard, Comment. Row click opens the event popup; callsign click does QRZ / dupe check.
* WS message `se_heard` `{ heard }`, throttled to one every 3 s. Also included in `special_events_refresh`.

## Source Health

A collapsible section at the bottom of the tab, one row per SE source: Last Refresh, Entries Read, Events Accepted, Rejected, Merged Into Others, Status, Details (reject reasons, or the error).

* Status: `OK`, `STALE` (last fetch failed, still showing the last good copy), `FAILED` (never loaded), `LOADING`.
* Collapsed by default, but the header always shows a summary — green "3 sources OK" or red "425 DX News: FAILED" — so a broken source is visible without opening it.
* A fetch that parses **zero entries** is treated as a failure ("page layout not recognized"), not as an empty calendar: the cached events are kept and the source is flagged.
* "Entries Read" counts rows on the page; "Events Accepted" counts events (425 DX produces one event per callsign, so accepted can exceed entries minus rejected).

## Tab UI

Layout top to bottom: Refresh bar → Heard Today → main sortable table → Source Health.

Filters: Status (Active+Upcoming default; Active Only, Upcoming Only, Expired Only, All), State, Band, Freeform Search (also matches source names and supplemental notes).

Default sort: status group first (active < upcoming), then by `sortStartUtc` ascending (date order within group).

Dates always show their year ("Jan 19, 2026", "Jan 10, 2027") — a bare "Jan 19" on a year-long event reads as a future date. The year comes from the backend (`startIso` / `endIso`); it is only missing when the date itself is unknown.
Missing start dates display as **Unknown** (italic, muted). Missing end dates display as **Unknown**.  
Partial/Unknown date quality shown as a small badge on the Start cell.  
Source column is sortable; an event listed by several sources shows the winning source plus "+1" (tooltip names the others).

Manual Refresh button (throttled — 60 s minimum between manual refreshes).

## Fault Tolerance

If any source fails, continue with cached data. Never crash the dashboard because one SE source failed.

## API Endpoints

- `GET /api/special-events` — returns cached `{ events, lastRefresh, health, heard }` (same payload as WS `special_events_refresh`)
- `POST /api/special-events/refresh` — triggers a fresh fetch (throttled 60 s); returns `{ status: 'refreshing' }` or 429

## Search All

Special events are included in Search All Sources. Query matches against callsign, title, location, description, frequencies, QSL info, and website.

---

# Tab Order

Tab order is user-configurable and persisted in localStorage key `dxspots_taborder`.

## Tab Identity

Each tab has a stable internal ID (`TAB_DEFS` in index.html) distinct from its visible label:

| ID | Label |
|---|---|
| spots | Live Spots |
| pota | POTA |
| rbn | RBN |
| se | Special Events |
| nets | Active Nets |
| news | News |
| contests | Contests |
| dmr | DMR |
| colonies | 13 Colonies |
| fd | Field Day |
| search | Search |
| console | Console |

## Behavior

On startup:
1. Load saved tab order from localStorage.
2. Validate against existing tab IDs — drop unknown IDs, append missing ones at the end.
3. Render tabs in the resulting order via `renderTabBar()`.

Tab bar is rebuilt dynamically by `renderTabBar()` — do not add static event listeners to individual tab buttons. The tab bar uses a single delegated click listener on `#tabBar` for switching; drag handlers are attached directly inside `renderTabBar()`. Tab buttons use `cursor: default` — the draggable attribute would otherwise produce an open-hand cursor, so `cursor: default` is set explicitly on `.tab-btn` and overrides it. Only `.tab-btn.dragging` uses `cursor: grabbing`.

Default order: spots → pota → rbn → se → nets → news → contests → dmr → colonies → fd → search → console.

## Drag-and-Drop Reordering

Tabs are reordered by dragging directly in the tab bar. There is no separate Layout tab.

- Each tab button has `draggable="true"` and drag event handlers set in `renderTabBar()`
- `dragstart` records the source index in a closure-scoped `dragSrcIdx`
- `dragover` highlights the drop target with `.drag-over` (left box-shadow)
- `drop` splices `tabOrder`, saves to localStorage, and calls `renderTabBar()`
- `.dragging` class (opacity 0.35) added via `setTimeout(..., 0)` to avoid hiding the drag ghost

---

# Search All Sources

Global search from toolbar and Search tab. Searches Live Spots, POTA, RBN, Special Events, DMR (see DMR Tab) (and QRZ cache). Supports callsign, park ref, frequency, band, mode, spotter/skimmer, freeform text.

---

# Spot Parsing

Must tolerate variable spacing, missing comments, and formatting differences. Malformed lines must never crash the application.

---

# Not In Scope Yet

* Wanted-call alerts or audio alerts
* 13 Colonies certificate progress, completion percentage, or one-click export
* Award tracking beyond 13 Colonies and Field Day
* Multiple radio support
* User authentication
* Statistics or historical playback
* Bulk QRZ lookup
* Advanced source comparison or complex query language
* Skimmer map, heat map, or propagation history
* Skimmer uptime or activity statistics
* ADIF import fallback for dupe check
* Automatic HRD log refresh or file-watch
* Support for logging programs other than HRD in dupe check
* Contest or Field Day-specific dupe logic
* Export dupe-check results
* HRD / JTAlert integration for 13 Colonies or Field Day (beyond dupe check)
* SE sources: QRZ forums, RSS feeds, social media, generic web search
* Tab reordering reset-to-default gesture (currently requires clearing localStorage)
* 1x1 callsign DB if impractical to scrape (non-fatal)

---

# Current Milestone

All items below are implemented in the working prototype:

1. Loads and manages saved spot sources (add/edit/delete/enable/disable).
2. Supports telnet, HTTP, POTA API, and RBN telnet source types.
3. IK4PKL, DX Summit, and POTA enabled by default.
4. RBN available but disabled by default; started manually from RBN tab.
5. Connects to enabled sources on Connect; polls HTTP/API sources at configured intervals.
6. Each source parsed independently with its own parser.
7. General spots deduplicated across sources.
8. Live Spots table: sortable, Band/Mode/Source/Freeform/US-only filters, time-desc default.
9. POTA tab: sortable, Band/Mode/Activator/Park/Location/Freeform filters.
10. (SOTA tab removed — see "SOTA Removed".)
11. RBN tab: two-layer filtering (skimmer filter + row filters); Start/Stop buttons in dedicated control bar independent of filter layout.
12. Global Search All Sources from toolbar and Search tab.
13. 13 Colonies tab with 16 stations, worked matrix, spot forwarding, and localStorage persistence.
14. Field Day tab with 7 band sub-tabs + All totals tab, 85-section matrix (official ARRL W/VE list, alpha by code), spot forwarding, Clear button with confirmation, and localStorage persistence.
15. HRD Logbook dupe check: floating panel with manual callsign entry, band/mode/window filter controls (persistent), all-contacts display with selective dupe/worked highlighting, QRZ info integration.
16. Header "Dupe Mode" toggle and Dupe Panel button for quick access. (Checkbox label is "Dupe Mode", not "Dupe Check".)
17. UTC and configurable local clock.
18. QRZ XML lookup (click or ad hoc) with credentials stored server-side.
19. Search All and QRZ lookup inputs visually distinct (blue vs amber themes with ✕ clear buttons).
20. 6m, 2m, and 70cm band/sub-band detection.
21. Source-aware connection status (Gray/Yellow/Green/Orange/Red); errored source names shown in badge.
22. Special Events tab: ARRL HTML polling + 425 DX News polling + VA3RJ DX Calendar polling, cross-source merge by callsign + overlapping dates, Heard Today section, Source Health section, exact dates resolved on the backend, 7-status classification with date-quality tracking, partial/unknown dates displayed as "Unknown" (never as normal upcoming/active), sortable table with Source column, SE badge in Live Spots, Search All integration, QRZ click support, manual Refresh button (throttled), cached events sent to new WS clients on connect. SE tab shows loading source name(s) while fetching; "Connect to load special events." when idle and empty.
23. Drag-and-drop tab reordering: tabs draggable directly in the tab bar; order persisted in localStorage; tab bar rebuilt dynamically on startup and after each drop.
24. Propagation metrics: SSN, SFI, A-index, Kp, X-Ray from HamQSL XML (polled every 15 min). Inline in clock bar. Severity color classes. Per-metric hover tooltips with operator-friendly explanations and current value.
25. Special Events rows are clickable: clicking a row opens a detail popup with full event info (dates, location, frequencies, QSL, website, description). Popup closes on outside click or ✕. Links and QRZ callsigns are excluded from popup trigger.
26. Resizable columns: all spot tables (Live Spots, POTA, RBN, 13 Colonies, Field Day, Special Events, Search) use table-layout:fixed after init; drag handles on each column header allow user resizing. Cells clip with text-overflow:ellipsis. Default widths scaled to fit viewport width.

27. Active Nets tab (ID: `nets`, label: `Active Nets`): NetLogger HTML scraping (every 15 min, with www/non-www fallback) + NetFinder HTML scraping (every 15 min). Common normalized net object. Merge/dedup by name+freq. 4 sections: Active Now (ACTIVE + HAPPENING_NOW combined, same green badge), Coming Soon, Favorites, Source Health. Sections hidden when empty (no headers shown for empty tables). Filter bar (status/band/mode/text/fav-only). Row click or name click → detail popup. "Spots" action (row button and popup button) searches live spot cache by freq ±3 kHz + net name, switches to Search tab. Popup has its own delegated click handler since it lives outside #netsWrapper. Favorites stored in `nets-config.json` via POST /api/nets/favorites. Section headers collapse/expand. Source health table with per-source status. Both sources fault-tolerant with stale cache fallback. Tab buttons use default cursor (not pointer).

## Active Nets

Tab ID: `nets`. Label: `Active Nets`. Participates in custom tab ordering.

**Sources:**
- **NetLogger** (`https://www.netlogger.org/` with `https://netlogger.org/` fallback): scrapes HTML table of currently active nets. Confidence 1.00 (ACTIVE). Polls every 15 minutes. On failure: mark cached nets as STALE (confidence 0.60), keep showing them.
- **NetFinder** (`https://netfinder.radio/`): scrapes scheduled nets. Confidence 0.80 (HAPPENING_NOW) / 0.75 (UPCOMING). Polls every 15 minutes. On failure: mark stale.

**Config file:** `nets-config.json` — settings + favorites array. Gitignored.

**Net status values:** `ACTIVE`, `HAPPENING_NOW`, `UPCOMING`, `SCHEDULED`, `FAVORITE`, `STALE`, `UNKNOWN`

**Section layout:** Active Now section combines `ACTIVE` and `HAPPENING_NOW` nets (ACTIVE sorted first). Both show an identical green "ACTIVE" badge — `nets-status-happening` uses the same background/color as `nets-status-active`. Sections with no matching nets are hidden entirely — no empty table headers are displayed.

**Merge rule:** same-name (+freq within 2 kHz) nets from different sources are merged; NetLogger wins for status/subscribers/elapsed.

**Favorites:** User adds via "+ Add Favorite Net" button (prompt-based dialog). Stored as array in `nets-config.json`. Backend persists via POST `/api/nets/favorites`. Favorites shown in Favorites section even when not spotted by NetLogger/NetFinder.

**Detail popup:** Clicking net name or row shows popup with all fields + Search Spots, Copy Freq, Favorite toggle, Open Website buttons.

**Search Spots action:** filters `spots[]` array for freq ±3 kHz + comment containing net name, injects into searchResults, switches to Search tab.

**Parsers are HTML scrapers** — if site layouts change, parser may return 0 nets. Console tab shows `[nets]` log lines for diagnosis.

## News Tab

Tab ID: `news`. Label: `News`. Participates in custom tab ordering. Not tied to Connect: the backend fetches the feeds at startup and every 30 minutes (`NEWS_POLL_MS`), and sends the cached list to new WS clients.

**Sources** (`NEWS_FEEDS` in server.js — add a feed there, nothing else is needed):

| Role | Source | Feed |
|---|---|---|
| primary | AmateurRadio.com | `https://www.amateurradio.com/feed/` |
| secondary | The SWLing Post | `https://swling.com/blog/feed/` |

Both are standard RSS 2.0 (WordPress) and share one reader, `parseNewsFeed()`. Only the headline, author, date, categories, comment count and a short plain-text excerpt (220 chars) are kept; the article is read on the publisher's site. Every headline is a link straight to the publisher (new browser tab, `safeUrl()`).

**Article kind** (`newsKind()`): everything is a `feature` unless it is recognizably routine — `show` (podcast / video episodes: "podcast", "episode", AmateurLogic, Ham College), `roundup` (Amateur Radio Weekly, "Radio Waves:"), `schedule` (broadcast schedules, "(Version N)" re-issues, category "Schedules and Frequencies"), `note` (holiday greetings).

**Ranking** (`scoreNewsArticle()`, all weights are named `NEWS_*` constants):

| Part | Points |
|---|---|
| Kind | feature 40, roundup 15, show 10, schedule 5, note 0 |
| Source | primary 30, secondary 10 |
| Ham radio topics | 5 per topic named in the headline, 2 if only in categories/excerpt, max 20 (`NEWS_TOPIC_RES`) |
| Reader comments | 1 each, max 10 (only feeds that publish a count) |
| Age | −2 per day, at most −40; articles older than 30 days are dropped |

Scores are recomputed every time the list is sent, so age is always current. Each article carries `why`, the plain-text breakdown, shown as the tooltip on its score — the ranking is never a black box. A re-issued post ("… (Version 2.0)") replaces its earlier editions.

**Tab UI:** filter bar (Source, Search, Clear, Refresh — manual refresh throttled to one per 60 s) → **Top News** (the 8 best-ranked features, with excerpt) → **More Stories, Podcasts and Roundups** (everything else, best first, compact) → one status line per source.

**Honest state:** a feed that fails keeps its last good copy and is flagged in red on its source line (`STALE`; `FAILED` when it never loaded) with the reason. A page that is not a readable feed is a failure, not an empty list.

- WS message `news_refresh` `{ articles, lastRefresh, health }`
- `POST /api/news/refresh` — `{ status: 'refreshing' }` or 429

## Contests Tab

Tab ID: `contests`. Label: `Contests`. Participates in custom tab ordering. Not tied to Connect: fetched at startup and every 6 hours (`CONTEST_POLL_MS`); cached list sent to new WS clients.

**Source: WA7BNM Contest Calendar**, its calendar-file (ICS) feed `https://www.contestcalendar.com/weeklycontcustom.php` (the iCal icon on the site's 8-day page). It covers the current 8-day contest week.

**Terms of use — read before changing anything here** (`https://www.contestcalendar.com/terms.php`, revision 2025-03-07):
* The ICS feed may be loaded into a calendar application for personal use. That is the only thing this app fetches.
* Automated access to the site's web pages is prohibited. **Never scrape the per-contest detail pages** (for example to pull out the sponsor's rules address) and never fetch other calendar pages. Direct data access (XML/JSON) needs a written agreement with the site owner.
* Links into the site must be labeled "WA7BNM Contest Calendar" — the Rules column header and the source line do this; keep them.

**Rules link:** each contest's Rules link opens that contest's page on WA7BNM Contest Calendar (the `URL` field of its calendar entry), which shows the rules summary and the sponsor's full-rules link. Only `https://www.contestcalendar.com/` addresses are accepted; anything else falls back to the site's home page.

**Parsing** (`parseContestCalendar()`): unfold continuation lines, one contest per `VEVENT`. `DTSTART`/`DTEND` must be UTC stamps (`YYYYMMDDTHHMMSSZ`) — an entry without them is counted unreadable, never guessed. Hashtags in `DESCRIPTION` give modes (`#cw #ssb #dig #rtty`), bands (`#hf #vhf`) and `#wkly` (weekly mini-contest). The mode tags are incomplete (some contests list none), so the tab shows "—" and does **not** offer a mode filter that would wrongly hide contests. Tags `#qrp` and `#sb` are not shown: their meaning is not documented.

**Contest object:** `{ id, name, start, end, modes[], bands[], weekly, url }` — `start`/`end` are UTC epoch ms.

**Tab UI:** filter bar (Hide weekly mini-contests, Search, Clear) → **On Now** (soonest to end first, with time left) → **Coming Up This Week** (soonest first, with countdown) → **Ended This Week** (collapsed) → source line. Times are shown in UTC; hovering a time shows the PC's local time. Grouping and countdowns are computed in the browser against the clock and refresh every minute.

**Honest state:** a failed fetch keeps the last good calendar and flags the source line in red (`STALE` / `FAILED`) with the reason. A page that is not a calendar, or a calendar with no readable entries, is a failure.

- WS message `contests_refresh` `{ contests, health, siteName, siteUrl }`
- No manual refresh endpoint (the site asks not to be loaded unnecessarily).

## DMR Tab

Tab ID: `dmr`. Label: `DMR`. Participates in custom tab ordering. Not tied to Connect.

**Source: BrandMeister "last heard" stream** — socket.io over WebSocket, `DMR_STREAM_URL` (`wss://api.brandmeister.network/lh/socket.io/`). It is the feed BrandMeister's own Hoseline web player uses and needs no login. After the socket.io handshake the server sends `join "everything"` and `sendCurrentSessions`; every transmission then arrives as an `mqtt` event whose `payload` is a JSON string (`SessionID`, `SourceCall`, `SourceName`, `SourceID`, `DestinationID`, `DestinationName`, `Start`/`Stop` in epoch seconds, `CallTypes`, `LinkTypeName`, `Event` = `Session-Start` / `Session-Update` / `Session-Stop`). Its own parser: `parseDmrEvent()`. Talkgroup names for quiet talkgroups come from `DMR_TALKGROUP_URL` (public JSON, number → name, refreshed daily; failure is not fatal).

**Limits — read before changing anything here:**
* No published terms of use were found for the stream. Be a light user: the stream is opened only while a browser is showing the DMR tab (`dmr_watch`) and closed `DMR_IDLE_STOP_MS` (10 min) after the last one leaves. Do not open it at startup.
* BrandMeister's dashboard web pages refuse scripted access (HTTP 403). Never fetch them.
* Never connect to Hoseline's audio stream or play audio inside Spot On. "Listen" is a link that opens Hoseline itself (`DMR_LISTEN_URL` + talkgroup number) in a new browser tab.
* Private calls are never kept or shown — group voice calls only.
* Only registered talkgroups (ones the network publishes a name for) are listed. Unnamed numbers are a repeater's or one operator's own channel and are left out, unless the user starred that number.
* Talkgroup names are plain text. A link from each name to its BrandMeister wiki page was tried and removed at the owner's request (it added no value: most talkgroups have no page written). The wiki also blocks scripted access — never fetch it from the server.

**What the server keeps** (the stream is about 20 messages a second; browsers never get it raw):
* `dmrActive` — transmissions in progress, by session. Dropped if no end is reported within `DMR_SESSION_TIMEOUT_MS`.
* `dmrEnded` — finished transmissions from the last `DMR_WINDOW_MS` (15 min).
* Key-ups shorter than `DMR_MIN_TALK_MS` (2 s, kerchunks) are neither shown nor counted.
* Every `DMR_BROADCAST_MS` (3 s) `dmrSummary()` builds one summary and `dmrPayload()` sends each watching browser: `talking` (longest first, max 200), `talkgroups` (top 100 by talk time, plus that browser's starred talkgroups even when quiet), totals and `health`.

**Honest state:** `health.status` is `IDLE`, `CONNECTING`, `OK` or `DOWN` (with the reason). A lost or silent stream (no data for `DMR_STALL_MS`) is reconnected with a growing delay (5 s to 5 min) and the tab's source line says in red that the lists are not live. Because counting starts when the tab is first opened, the source line says so until a full 15 minutes have been counted. Unreadable messages are counted and shown, never dropped silently.

**Tab UI:** filter bar (My talkgroups only, Search, Clear, Add talkgroup by number) → **My Talkgroups** (starred, always listed) → **Talking Now** → **Busiest Talkgroups — Last 15 Minutes** → source line. Callsigns are clickable for QRZ / dupe check; stations with no registered callsign show as "ID nnnnnnn". Starred talkgroups are saved in the browser (localStorage `dxspots_dmr_favs`, max 100). All three tables have sortable columns (`data-dcol`, `dmrSortStates`, shared `makeSortHandler`): click cycles ascending → descending → built-in order. Built-in order: My Talkgroups on air first then talk time; Talking Now longest first; Busiest by talk time in the last 15 minutes, ties by number of transmissions. The lists redraw every 3 s; a redraw is held while the mouse button is down so a click always lands on the row that was pressed.

**Search All** includes DMR: `GET /api/dmr/search?q=` returns stations heard on registered talkgroups in the last 15 minutes (talking now or finished), matched on callsign, name, talkgroup number or talkgroup name — one row per station and talkgroup, max 200. The browser adds them to the Search tab when the answer arrives. The stream only runs while the DMR tab is in use, so when it is closed the Search tab says DMR was not searched (`#searchDmrNote`) rather than showing an empty result as if nobody was heard.

- Browser → server WS message `dmr_watch` `{ on, favorites[] }` (sent on tab switches, favorite changes and reconnect)
- Server → browser WS message `dmr_refresh` `{ talking, talkingTotal, talkgroups, activeTalkgroups, transmissions, health, network, listenUrl, windowMinutes }`

## SOTA Removed

The SOTA tab, the `sota-api` source type, its parser and the summit lookup were removed (2026-12-28). SOTA withdrew the public spots endpoint; its replacement requires registration with the SOTA Management Team and prior approval for AI-written software. Saved `sota-api` sources are dropped from browser storage on load (`RETIRED_SOURCE_TYPES`). Do not re-add SOTA without the owner having obtained that approval.

## Next Milestone

Items not yet implemented:

* 1x1 callsign DB validation adapter (non-fatal if impractical).
* HRD worked status integrated into Special Events tab.
* Active Nets: ARRL Net Directory integration.
* Active Nets: HRD check-in history lookup for net-control callsigns.
* Active Nets: radio tuning integration.

The emphasis is on clean, maintainable code that can be expanded in future versions.
