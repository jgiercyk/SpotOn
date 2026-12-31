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
* Show Straight Key Century Club (SKCC) activity: members heard on CW, the January K3Y chart, and the club's events.
* Show shortwave broadcast schedules: which stations are on the air now, on which frequency and in which language.
* Teach something small all the time: the lesson bar ("Every day's a school day").

---

# Development Discipline

When making changes:

* Look for redundant code and remove it.
* Avoid duplicate logic — reuse existing functions.
* Keep configuration simple and centralized.
* Prefer clear, maintainable code over clever code.
* Update this file when project assumptions change.
* **Every change to the program updates the Help pages in the same piece of work** (owner's standing rule): the User Manual, the Quick Reference Sheet and, where it touches first use, the Quick Start, plus any screenshot that no longer matches. See Help Pages. A change is not finished until they agree with the program.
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
      ├── HTTP Polling       → News RSS feeds (ten sites, see News Tab)
      ├── HTTP Polling       → WA7BNM Contest Calendar (ICS calendar file)
      ├── HTTP Polling       → SKCC member roster (text file, once a day)
      ├── HTTP Polling       → EiBi shortwave schedules (two text files, once a day, only once the Shortwave tab has been opened)
      ├── HTTP Polling       → HFCC public schedule (one zip: transmitter power; fetched together with the EiBi files)
      ├── MQTT over TLS      → PSK Reporter live feed (band strip; only with a Home Grid)
      └── WebSocket stream   → BrandMeister last-heard feed (DMR tab, only while that tab is on screen)
```

The backend is responsible for: opening telnet connections, polling HTTP/API sources, parsing each source format separately, normalizing and deduplicating spots, logging into telnet clusters, sending structured objects to the browser, performing optional QRZ XML lookups, querying HRD Logbook for dupe checks, and fetching solar propagation data (HamQSL XML, every 15 minutes).

The frontend must never communicate directly with telnet servers or expose QRZ credentials.

---

# Engineering Rules As Applied Here

Established by the boilerplate audit. Keep new code inside these lines.

**Secrets and local files.** `.env` (QRZ login; lines `NAME=value`, names of capitals, digits and `_`, read by `loadEnvFile`), `dupe-config.json`, `nets-config.json`, `settings.json`, `setup-answers.json`, `.claude/` and `node_modules/` are gitignored and must stay untracked (so are the generated `default-settings.json`, `default-dupe-config.json`, `installer/stage/` and `installer/Output/`). Never commit them, never print their values.

**Network exposure.** The server listens on `127.0.0.1` only. `SPOTON_HOST=0.0.0.0` opens it to the LAN (there is no login, so only do that on a trusted network); `SPOTON_PORT` changes the port (default 3000, the launcher reads the same variable).

**Request gate (server.js).** Any web page the user has open could otherwise send requests to this local server (a text/plain POST needs no permission) or, through DNS rebinding, read its answers. So every request under `/api` and every WebSocket upgrade passes the same checks (`isAllowedHost`, `isOwnOrigin`):
* The `Host` header must be `localhost:PORT`, `127.0.0.1:PORT` or `[::1]:PORT`. When `SPOTON_HOST` is set to a non-loopback address (`LAN_MODE`) any Host is accepted — LAN mode is an explicit opt-in.
* A browser `Origin` header must be this server itself (`http://<Host>`), and `Sec-Fetch-Site: cross-site` is always refused. Requests with no `Origin` (curl, the launcher, Node) are allowed. A refused request answers 403 with `REFUSED_ORIGIN_MESSAGE`; the WebSocket's `verifyClient` applies the same rules.
* A non-GET/HEAD request that carries a body must be `Content-Type: application/json`, else 415 (`REFUSED_TYPE_MESSAGE`).
* Limits: JSON body `JSON_BODY_LIMIT` (512 kb — big enough for the largest allowed favorites list, 200 × 6 fields × 200 chars; a larger body answers 413 in plain words), WebSocket messages from the browser `WS_MAX_PAYLOAD_BYTES` (64 KB).
* The gate runs before the body is read: `express.json` is mounted after it, so a refused request (wrong origin, too big, not JSON) is never parsed and always answers 403/415, never a parse error.
* An unknown `/api/...` address answers a JSON 404, never Express's HTML page.
* `GET /api/ping` answers `{ app: APP_ID ('spot-on'), pid }` — how the launcher recognizes a running Spot On and learns which process to stop.
* Manual-refresh routes are throttled with `makeThrottle` (`{ busy, mark, failed }`): Special Events, News, Active Nets and the RBN skimmer list one per 60 s; QRZ Test Login one per 10 s (`QRZ_TEST_MIN_MS`). A throttled request answers 429. A refresh that failed (a source that did not load, no skimmers read) calls `failed()`, which shortens the wait to `REFRESH_RETRY_GUARD_MS` (10 s), so the user can try again soon after a failure but not hammer the site. The Special Events refresh runs each running SE source's poll (`runPollLoop`) and answers "No Special Events source is running. Press Connect first." when none is. The refresh routes use one friendly sentence, `THROTTLED_MESSAGE` ("Refreshed a moment ago — please wait a minute."), which must never read like a failure; Test Login says "Tested a moment ago — please wait a few seconds and try again."

**One way to do each thing (server.js).**
* `httpGet` is the only outbound HTTP function: 15 s timeout, 5 redirects, 10 MB cap, http/https only. Replies are read as UTF-8 unless the caller names another encoding (its fourth argument; the EiBi files are `latin1`, and so is the HFCC zip, whose bytes `latin1` keeps whole). It rejects a response with status 400 or higher ("The site answered with an error (404 Not Found)") and a redirect to a malformed address — an error page is never treated as data. Every rejection is a plain sentence made by `plainNetError(e, what)` (also used for telnet errors): "No internet connection, or the name of the site could not be found", "The site refused the connection", "The site did not answer in time", "The connection was dropped", "The site sent something that is not the expected data". "Did not answer in time" covers both a site that never answers and one that starts a reply and then stalls. An error with a code it does not know becomes the general "The site could not be reached, or it sent something unexpected" (the raw text goes to the server log as `[net] …`); a plain `Error` with no code is already a sentence and passes through. Feed bodies are parsed with `parseFeedJson`, which turns a non-JSON page into that last sentence. Callers show `e.message` as is — never add system codes (ECONNREFUSED…) to what the user sees. `openDmrStream` is the only outbound WebSocket; `openPskStream` is the only outbound MQTT connection.
* `writeFileAtomic` is the only way config files are written (temp file + rename). Save functions throw on failure and change in-memory settings only after the file is on disk; routes answer 500 with the reason — never `ok` for a save that did not happen.
* `makeBoundedCache` for every lookup cache (QRZ, POTA park): 500 entries, 12 h.
* `sanitizeSource` validates every source the browser sends (name cut to `SOURCE_NAME_MAX_LENGTH` = 60, type, host/port or http(s) URL, poll interval clamped to 30 s – 24 h) and passes on only the fields the server uses. `startSource` starts any type and first stops any instance already running under the same name; `stopSource` releases any type's timers/socket. Source names identify running sources, so `/api/connect` refuses two sources with the same name (after the cut to 60 characters) and names them in its answer. At most `MAX_SOURCES` (40) sources: `/api/connect` refuses a longer list, `/api/source/start` refuses a new source when 40 are already present.
* Polled sources (DX Summit, POTA, all Special Events types) share one lifecycle: `pollerFor` → `runPollLoop` → `startPolledSource`. Telnet sources (DX cluster, RBN) share `openTelnetSocket`. A stopped or restarted source can never act on its replacement (`isCurrentSource`): every timer and socket handler of a source lives on the source object, is cleared by `stopSource`, and re-checks `isCurrentSource` (and a poll re-checks it after each `await`) before it does anything. A source stopped while its poll was in flight reports nothing.
* A failed poll of any polled source is retried on the `FETCH_RETRY_DELAYS_MS` steps (1, 2, 5, 10 minutes, never longer than the source's own interval) until one succeeds, then the normal interval resumes (`retryAfterFailedPoll`, `src.failedPolls`, `src.retryAt`; `markPollOk` resets them). The source's error detail ends with "Trying again in 1 minute." (`formatDelay` writes "45 seconds", "1 minute", "10 minutes").
* Tunable numbers and service URLs are named constants at the top of server.js — no new inline timeouts or URLs.
* Background fetches that run with or without Connect (solar, RBN skimmer list, nets, news, contests; the shortwave schedule only once its tab has been opened) start only after the server is listening (`startBackgroundFetches`), so a second copy of Spot On on a busy port exits without loading any site. `keepFetching` / `nextFetchDelay` run them: the normal interval after a good fetch; after a failed one the retry delays `FETCH_RETRY_DELAYS_MS` (1, 2, 5, 10 minutes), then the normal interval again. Never retry faster than that — sites such as the contest calendar ask not to be loaded unnecessarily.
* `process.on('unhandledRejection')` and `process.on('uncaughtException')` log a timestamped stack to stderr (the launcher sends it to `spoton.log`) and the server keeps running: a hidden server that dies leaves the browser saying "Server not reachable" with nobody to restart it. Every source, poll and route already handles its own errors, so anything reaching these handlers is one failed operation, not corrupt shared state.

**Honest state.** A feed that answers but yields no readable spots is an error, not "connected, 0 spots" (a page whose spots are all ones already shown is fine). When the browser loses the server the status badge says so. Skipped sources are reported in the Console tab. A telnet cluster that is logged in but sends no readable spot is shown as errored, not green (see Connection Behavior).

**Errors.** No empty `catch`. Either handle it, show it to the user (alert / message line / Console tab), or log it with a comment saying why continuing is safe. Client code uses `getJson` / `postJson`, which throw with the server's explanation when a request is refused (no explanation: "Spot On's server could not do that (error N). Try again; if it keeps happening, restart Spot On."). Every network failure shown to the user goes through `plainError(e, prefix)`: a `TypeError` from `fetch` means the server is not running and becomes `SERVER_DOWN_TEXT` ("Spot On's server is not running. Close this tab and start Spot On again.") — raw "Failed to fetch" never reaches the screen. Messages to the user are plain sentences that say what to do next. A message that repeats what the user typed cuts it to `ECHO_MAX_CHARS` (30) with `clipText`, and every text box has a `maxlength`.

**Browser.** Text from feeds goes through `esc()`; links from scraped data go through `safeUrl()` (http/https only). Free text that may contain web addresses (Special Events popup: title, location, QSL, website, description, supplemental notes) goes through `linkify()`, which escapes the text and makes `http(s)://` and `www.` addresses clickable in a new tab. Live tables redraw through `scheduleRender` (at most once per 200 ms; a redraw is held while the left mouse button is down, so a click lands on the row that was pressed) and keep at most 5000 rows each (`MAX_SPOT_ROWS`, `MAX_RBN_ROWS`). No built-in callsign: first run asks for it in Configure.

**Launcher.** `start-dxspots.vbs` runs from its own folder and stops only a server that answers as Spot On (the process number from `/api/ping`) — never another program on the port, never `taskkill /IM node.exe`. See **Launcher and Packaging**.

---

# User Interface

Header: Configure | Connect | Disconnect | [Dupe Mode ☐] [Dupe Panel] [Help] | Connected

Clock bar: UTC clock | Local clock | Search All [input ✕] [Search]

Bottom of the window: the lesson bar — EVERY DAY'S A SCHOOL DAY | a short lesson (see Lesson Bar)

Clock bar: UTC clock | Local clock | Solar SSN {n} | SFI {n} | A {n} | Kp {n} | X-Ray {class} | MUF {MHz} | LUF {MHz} | Search All [input ✕] [Search]

Tabs: Live Spots | Special Events | Contests | Active Nets | SKCC | POTA | News | Shortwave | RBN | DMR | 13 Colonies | Field Day | Console | Search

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
Tertiary text:  #8F9BB0   (the darkest text allowed)
```

Links, clickable callsigns, and interactive elements must be visually obvious.

**Contrast.** All text that a user must read is at least 4.5:1 against its background: nothing darker than `#8F9BB0` (hints, ages, counts, empty rows, labels, close buttons, placeholders). Only decorative separators may be dimmer. Warnings and refusals use amber (`#ffb74d`); failures use `#e05050` (the old `#cc3333` was too dark). New colors in CSS or in the script's inline `style=` literals must follow this; a few CSS attribute-selector rules near the table styles lift old inline `color:#555/#666/#888` literals, but do not rely on them for new code.

**Minimum text size.** 11 px for anything a user must read (badges, pills, tags, sort arrows, labels), 12 px for table cells. No new 9–10 px text; check that nothing overflows at 1280×720 after a size change.

**Narrow windows.** The tab bar wraps onto a second row (`flex-wrap`) instead of cutting tabs off; the header title does not wrap; the status badge is truncated with an ellipsis and its full text is the tooltip (`badge.title`). The clock bar wraps only below 1000 px; at 1000 px and wider it stays on one row (a message arriving after load must not push the tabs down from under the pointer) and the solar age/warning is the part that gives way, with its full text as the tooltip; from 1000 to 1149 px the bar's gaps shrink and the "Solar" label is hidden so a short warning ("Solar data old") fits whole. Below 1400 px width the Live Spots **Raw** column is hidden (CSS media query on the `raw-col` header class and the `raw` cells, never a column number) so Source fits; it shows again on wide windows. Verify layout changes at 853, 1024 and 1280 px width.

**Worked / wanted lights** (13 Colonies, Field Day `.mat-light`): color is not the only cue — *wanted* is a hollow ring in light red (`#ff5a5a`), *worked* is a filled green dot (`#22cc66`). Script class names stay `wanted` / `worked`.

**Hand cursor.** Everything that does something when clicked shows the hand (`cursor: pointer`): links (`a[href]`), sortable column headers (every `th[data-…col]` kind), clickable callsigns and parks, rows and names that open a popup (Special Events, Heard Today, Active Nets), lights, stars and buttons. New clickable things must do the same. Tab buttons are the one exception (see Tab Order).

**Tabs look like tabs** (owner's request — they once read as a row of links): each `.tab-btn` is a raised box with rounded top corners and a border, standing on the tab bar's bottom line; hover lightens it; the tab in use has a blue top edge, lighter text, the page's own background and covers the line under it, so it is joined to the page below. The text weight never changes between states, so switching tabs moves nothing. Wrapped rows keep the same look.

**Scrollbars** are styled app-wide (`scrollbar-color`) to match the dark theme.

**Favicon.** An inline SVG data-URI `<link rel="icon">` (radio-wave arcs over "SO") — no external file, so `/favicon.ico` is never requested.

**Status badge** colors: Disconnected is secondary text `#BFC7D5` on `#333`; see Connection Behavior for the states.

---

# Clocks

Two clocks always visible. UTC clock (always UTC). Configurable clock (user-selectable time zone, 12/24-hour format). The default time zone is the PC's own (`Intl.DateTimeFormat().resolvedOptions().timeZone`; America/New_York only if the browser cannot say) with the 12-hour format. An empty Time Zone box in Configure means "follow the PC's zone"; a typed zone must be one the browser accepts (`isValidTimeZone`) — Configure refuses anything else (e.g. "Central") with a message, and a stored invalid zone or format falls back to the default. Configure offers the browser's zone names as suggestions (datalist). Clock settings saved to localStorage.

---

# Propagation Bar

A compact bar between the clock bar and tab bar showing current solar/geomagnetic conditions.

**Placement:** Inline in the clock bar, between the Local clock and the Search All input. Separated by borders. No separate bar row.

**Display:** `Solar SSN {n} | SFI {n} | A {n} | Kp {n} | X-Ray {class} | MUF {MHz} | LUF {MHz}` (MUF and LUF: see below) — nothing else while the data is current. How old the numbers are ("just updated" / "updated 12m ago", `propAgeText`) is mouse-over only: the tooltip of the "Solar" label and the "Current value" line of each number's tooltip. It was once written after X-Ray and was cut off there; do not put it back on the bar. Only a warning (below) is written after X-Ray; it is re-checked every minute.

**Data source:** HamQSL solar XML (`https://www.hamqsl.com/solarxml.php`). Backend polls every 15 minutes (not tied to Connect), starting once the server is listening; after a failed fetch it retries at 1, 2, 5, 10 minutes. Cached data sent to new WS clients on connect. WS message type: `propagation`.

**Honest state:** after every fetch the server sends WS `propagation_status` `{ ok, error, lastGoodAt }` (`error` is plain text, `lastGoodAt` is epoch ms or 0), and sends the current one to new clients. The age slot then shows short amber text instead of a silent "--": "No solar data" when no data has arrived (or none within 60 s of opening the page), or "Solar data old" when the last fetch failed or the data is older than `PROP_OLD_MS` (45 min). The full sentence is its tooltip: "Solar data unavailable — <reason>" / "Solar data is old (last update 1h 20m ago). The last try to update it: <reason>". The last good values stay on screen.

**Metrics fetched from XML tags:** `<sunspots>` (SSN), `<solarflux>` (SFI), `<aindex>`, `<kindex>`, `<xray>`; also the feed's band forecast (`<calculatedconditions>`) and North America E-skip note, used by the Band Activity Strip.

**Severity coloring** (subtle classes, not garish):
- SSN/SFI: `prop-good` ≥ 75 / ≥ 100, `prop-fair` ≥ 25 / ≥ 70, `prop-poor` below those, `prop-unknown` if missing.
- A-index: `prop-good` ≤ 7, `prop-fair` ≤ 15, `prop-poor` ≤ 29, `prop-storm` 30+.
- Kp: `prop-good` ≤ 3, `prop-fair` ≤ 4, `prop-poor` ≤ 5, `prop-storm` 6+.
- X-Ray: `prop-good` A/B, `prop-fair` C, `prop-poor` M, `prop-storm` X.

**Tooltips:** Each metric span has `data-metric` attribute. A single shared `#propTooltip` div is positioned on `mouseover` and hidden on `mouseleave`. Tooltips include the metric's full name, plain-English explanation, value ranges, current value, and a reminder that these are indicators, not guarantees. Current value is read live from the metric span at hover time.

The bar must remain compact — no height increase to the overall layout. No click popup on the five solar metrics; their tooltip is hover-only. MUF and LUF are the exception: a click opens their chart.

## MUF and LUF

Two more numbers after X-Ray (`#propMUF`, `#propLUF`, class `prop-click`: neutral color, hand cursor), in whole MHz, and a card (`#mufCard`) that plots both over the next 24 hours. Added at the owner's request; either number opens the same card and both lines are always plotted.

* **They are estimates, and the wording must say so** (tooltips, the card's first line and its note, the manual). `mufLufAt(home, ms, solar)` uses the same parts as the Shortwave stars, so the two agree: MUF = the F2 critical frequency over the Home Grid (from the sunspot number, blended between day and night by the sun's height, `sunSine`) × `SWL_M_MAX` — a long single hop of about 3,000 km. LUF = the frequency at which one hop's daytime absorption (`SWL_ABSORB`, more with a high solar flux, ×2 in an M-class flare, ×4 in an X-class one, scaled by the sun's height) reaches `LUF_ABSORB_DB`; never below `LUF_FLOOR_MHZ`. Solar numbers come from `swlSolar()` (average conditions when none have arrived; the card says so). Nothing is fetched.
* **Known limits:** the day part of the curve is flat-topped (the model has no midday peak and no slow evening decay), it is for the sky over the user only, and Kp is not in it. No measured MUF is used: the solar feed's own `<muf>` field is usually empty.
* **Home Grid needed** (the sun's height): without one both show "--", the tooltip says to set it, and the card explains instead of plotting.
* **Bar:** worked out afresh every `MUF_REDRAW_MS` (30 s) and with each solar update (`renderMufLuf`; first run after the page script has finished, since it uses constants defined further down). Tooltips are the shared solar tooltip (`PROP_TOOLTIPS.muf` / `.luf`, with `unit: 'MHz'`) and end "Click for a chart…".
* **Card** (`showMufCard`, `drawMufCard`): one SVG line chart, one y-axis in MHz from 0, a point every `MUF_STEP_MIN` (15 min) from now for `MUF_HOURS`. MUF line `MUF_COLOR`, LUF line `LUF_COLOR` (a pair checked for colour-blind separation on the card's background — do not swap in the app's green/amber/red, those mean good/fair/poor), the space between shaded as "usable in between". Legend above, the names also written at the start of each line, ham bands (`MUF_AXIS_BANDS`) ticked on the right edge, time marks every three UTC hours with the PC's local time under them. Moving the mouse over the plot shows a crosshair and writes that moment under the chart (`mufReadout`: UTC, local time, both values, the ham bands in between — `mufBandsText`); with the mouse away it reads "Now". "Show the numbers as a table" gives the hourly values. The half-minute redraw waits while the mouse is on the chart.
* **Closing:** ✕, Escape (after the update card in the Escape order), a click anywhere else, or a second click on either number.

## Band Activity Strip

`BANDS 160 | 80 | 40 | 30 | 20 | 17 | 15 | 12 | 10 | 6` beside the solar numbers (`#bandStrip`, `renderBandStrip`, redrawn every `BAND_STRIP_REFRESH_MS` = 5 s). It answers "which bands are busy right now" from the spots the page already holds and from the PSK Reporter live feed (below).

* **Count** (`bandActivity`): different stations spotted on the band in the last `BAND_ACTIVITY_MS` (15 min), from Live Spots (`call`), RBN (`heardCall`) and POTA (`activator`), counted two ways:
  * **world** — every spot, whoever reported it ("open" means busy somewhere, not necessarily from the user's location).
  * **near** — reported from near the user: an RBN skimmer within `BAND_NEAR_MILES` (500) of the Home Grid (with no Home Grid, or a skimmer whose location is not known: a US skimmer callsign), or a cluster / POTA spotter with a US callsign (`US_CALL_RE`, the same test as US Spotters Only — a spot gives no location for its spotter, so this assumes a US user). Most trustworthy with an RBN feed running.
* **Switch:** the label reads "BANDS · WORLD" or "BANDS · NEAR ME"; clicking it switches which count colors the marks (saved as `dxspots_band_scope`, default world; `loadBandScope` accepts only `near`, anything else is world). Every band's tooltip gives both counts whichever is showing.
* The first draw waits until the page script has finished (`setTimeout(renderBandStrip, 0)`): it reads settings whose rules (`GRID_RE`) are defined further down, and an error there would stop the whole page.
* **Forecast first** (`bandForecast`): what the solar numbers say should be open. The HamQSL feed publishes its own forecast — `Good` / `Fair` / `Poor` for the groups 80m-40m, 30m-20m, 17m-15m and 12m-10m, by day and by night — which the server passes on as `propagation.bands` (`parsePropBands`; only those three words are accepted) with the 6 m sporadic-E note for North America as `propagation.eSkip` (`parsePropESkip`). Good = open, Fair = a little activity, Poor = dead. 160m is not in the feed: Poor in daylight, the 80m-40m night figure at night. 6m: "Band Closed" = Poor, anything else = Fair. Day or night is where the user is (`userDaytime`): the sun's position at the Home Grid (`sunIsUp`), else 06:00–18:00 by the PC clock. Because the solar feed loads without Connect, the strip shows the forecast as soon as the page opens.
* **Then the spots adjust it** (`bandVerdict`): 5 or more stations heard (`BAND_OPEN_MIN_STATIONS`) = open whatever the forecast said; 1–4 heard = at least "a little activity", open when the forecast is Good; none heard = the forecast alone until spots have been arriving for `BAND_SETTLE_MS` (10 min), after that one step below the forecast (dead when there is no forecast). Re-evaluated at every redraw (5 s), when new solar data arrives, and day/night is worked out afresh each time.
* **Colors:** green = open; amber = a little activity; red = dead; grey = not known (no forecast and no spots — never shown as dead). **Bold** = stations actually heard (`band-heard`); plain weight = forecast only. Each mark's tooltip says the verdict in words, why, the forecast and both counts, so color is not the only cue.
* **Where to** (`bandWhereText`): each band's tooltip names the countries of the stations heard, most first, at most `BAND_WHERE_MAX` (6) then "and N other places" — in the near-me view "OPEN TO (stations heard from your area): Germany 5, Italy 3…", in the world view "Stations on the band are in: …". Countries come from the callsign (`callCountry`). This is what is being heard, not a prediction: the solar forecast has no direction in it, so with nothing heard the tooltip says the direction is not known.
* **Click** a band: Live Spots opens with its Band filter set to that band.
* **Placement** (`placeBandStrip`, `BAND_STRIP_INLINE_MIN_PX` = 1500): in the clock bar after the solar numbers on a window 1500 px or wider; on its own thin row (`#bandStripRow`) under the clock bar on narrower windows, so it never squeezes the solar numbers or Search All. The strip's width never changes, so it cannot shift the tabs after load.
* Bands shown: `BAND_STRIP_BANDS` (60m, 2m and 70cm are left out to keep it short).
* **No PSK mark on the strip.** The live feed below is a data source, not a band: a "PSK" mark at the end of the strip read as one more band, so the owner had it moved. The feed's state is shown in the status badge with the other sources (see Connection Behavior). While the feed is working the strip label's tooltip ends with the credit line.

### PSK Reporter live feed

The strip's fastest source. PSK Reporter collects what stations running FT8 and other digital modes are decoding; its live feed is an MQTT broker, `mqtt.pskreporter.info` (`PSK_HOST`, port `PSK_PORT` 1884 = MQTT over TLS, no login, read-only). Reports arrive within seconds, with or without Connect.

**Terms — read before changing anything here** (the feed's own page, read 2026-12-29):
* Free, no permission needed, but **one connection per user, filtered to the user's own callsign or area**. Never subscribe to whole bands or to everything.
* The client id must start with the program's name (`PSK_CLIENT_NAME` + a random part; a second connection with the same id knocks the first off, so it is random per connection). The callsign is not sent — that would need the owner's approval and a change to README's privacy list.
* Reconnect gently: `PSK_RECONNECT_MIN_MS` (5 s) doubling to `PSK_RECONNECT_MAX_MS` (2 min); only a connection that lasted `PSK_STABLE_MS` resets the delay.
* The credit line `PSK_CREDIT` must be shown: it is in the status badge's tooltip (always, while the server is reporting the feed), in the band strip label's tooltip while the feed is working, in the Console line written at each connect, and in README.txt.
* PSK Reporter's other service, the query API (`retrieve.pskreporter.info`), may be asked at most once every five minutes. Spot On does not use it; do not add fast polling of it.

**What is asked for.** Reports from *receivers* in the Home Grid's 4-character square and the 8 squares around it (`pskSquaresFor`; east-west wraps, fewer at the poles): nine topics `pskr/filter/v2/+/+/+/+/+/<SQUARE>/#` (topic order: band / mode / sender call / receiver call / sender grid / receiver grid / sender country / receiver country). No valid Home Grid = no connection (health `IDLE`). A saved grid change is followed at once (`pskFollowHomeGrid`, called by `saveSettings`): the old stations are dropped and the feed reconnects with the new squares. The feed starts only once the server is listening (`startPskFeed` in `startBackgroundFetches`).

**The client** is a small subscribe-only MQTT 3.1.1 client on Node's `tls` (no added package): CONNECT, SUBSCRIBE (QoS 0), PINGREQ every 30 s and DISCONNECT out; CONNACK, SUBACK, PUBLISH, PINGRESP in (`mqttPacket`, `mqttSplit`). A packet longer than `PSK_PACKET_MAX_BYTES` or an unreadable length drops the connection. No answer within `PSK_HANDSHAKE_MS`, or nothing at all for `PSK_STALL_MS`, counts as lost. Each report's message is JSON (`sc` sender call, `b` band, `t_tx`/`t` epoch seconds, …; its own parser `parsePskReport`): the band must be one the app knows, the call must pass `CALLSIGN_RE`, the time must be inside the window and not more than `PSK_FUTURE_LEEWAY_MS` ahead. Anything else is counted in `pskUnreadable` and dropped.

**What the server keeps:** per band, each station's last-heard time for `PSK_WINDOW_MS` (15 min), at most `PSK_STATIONS_MAX` stations. Browsers never get the raw feed: every `PSK_BROADCAST_MS` (15 s), and at each health change, they get WS `psk_activity` `{ at, health: { status, error, since }, squares, windowMinutes, bands: { '20m': { count, calls[] } }, credit }` (`calls` = the most recent `PSK_CALLS_PER_BAND_MAX`). `health.status` is `IDLE`, `CONNECTING`, `OK` or `DOWN` (with a plain reason ending "Trying again in …", also written to the Console tab).

**In the browser** (`notePskActivity`, `pskLiveBands`): the calls are added to both the near and the world count — a receiver around the Home Grid is near by definition — so they also feed the "OPEN TO" country list. A summary older than `PSK_STALE_MS` (60 s) is not counted. A feed that has been `OK` for `BAND_SETTLE_MS` counts as settled, so a band nobody around the user is decoding drops below its forecast even without Connect. Each band's tooltip adds "Live from PSK Reporter: N stations heard by receivers around you."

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

**Source rules.** Names are unique (compared case-insensitively after trimming, also when editing — the server keys running sources by name), at most 60 characters, at most 40 sources. Host is a bare server name or number (`HOSTNAME_RE`: no spaces, no `http://`), port 1–65535; URL is `http://` or `https://`, no spaces, at most 500 characters; poll interval is a whole number of seconds from 30 to 86400. A new source's poll interval starts at its type's default (`defaultPollSecondsFor`: the built-in source of that type, so Special Events 21600 s — the calendars change slowly and ARRL is many pages — else 60 s); changing the type updates it while the box is empty or still holds a type default, and an empty box saves that default. Editing a source keeps fields the form does not show (ARRL `maxPages`). The Configure form checks the same rules as the server's `sanitizeSource` so a source that saves also starts. **Restore default sources** in Configure puts `DEFAULT_SOURCES` back (after a confirmation; **Cancel** undoes it like any other change).

---

# Connection Behavior

On Connect: start each enabled non-RBN source. Telnet DX Clusters log in and issue `sh/dx 100`. DX Summit and POTA poll at configured intervals. RBN started manually from its tab; pressing Connect leaves a running RBN feed alone (Disconnect stops everything). A source the server rejects (bad host, bad URL, duplicate name) is skipped and named in the Console tab. All sources deduplicate general spots; POTA/RBN are not deduplicated against cluster data. Pressing Connect with no Login Callsign opens Configure (see Configure Dialog); while the page has no live link to the server, Connect only says the server is not running.

**PSK Reporter in the badge** (`paintStatusBadge`, `PSK_NAME`): `updateStatus` keeps what the spot sources say (`badgeBase` = status, text, reasons; it alone sets the Connect and Disconnect buttons) and `paintStatusBadge` draws the badge with the PSK Reporter live feed added as one more source. It is redrawn at every `psk_activity` message and with the band strip (every 5 s). The feed runs with or without Connect, so it changes the badge's text only while spot sources are in use: feed OK and status connected → "Connected: A, B, PSK Reporter"; feed DOWN and connected → orange "Connected — not working: PSK Reporter"; feed DOWN and partial or error → its name is added to the not-working list; each with its reason line in the tooltip. Disconnected and Connecting keep their text. The tooltip always ends with one sentence on the feed (working / connecting / NOT WORKING / off — set a Home Grid) and the credit line. With no fresh word from the server (`PSK_STALE_MS`, or the server lost) nothing is said about the feed.

Connection status colors: Gray=Disconnected, Yellow=Connecting, Green=Connected, Orange=Partial, Red=Error. Badge wording: "Connected: A, B", partial "Connected — not working: X, Y", all failing "Not working: X, Y"; the tooltip is the badge text plus one "name: reason" line per failing source. **Disconnect stays enabled while any source is running or errored** (an errored source is still being retried), so the user can always stop the retrying. When every source is failing, Live Spots says "Spot On could not reach X (reason). It keeps trying — spots will appear here as soon as a source answers. Press Disconnect to stop trying." (`feedsFailingText`).

## Telnet feeds (DX cluster and RBN)

Shared by `openTelnetSocket`, which handles every connection of a telnet source:
* **Login.** The callsign is sent once per connection (`sendLoginCallsign`), at the login prompt or, if none arrives within `LOGIN_PROMPT_WAIT_MS` (3 s), anyway; a prompt without a line end is answered at once. A cluster becomes live when its command prompt appears (or `LOGIN_SETTLE_MS` after the fallback send); then `sh/dx 100` is sent. RBN becomes live at its first spot or `LOGIN_SETTLE_MS` after the callsign.
* **Link watching.** TCP keepalive (`TELNET_KEEPALIVE_MS`, 60 s) and an idle timeout: `CLUSTER_IDLE_TIMEOUT_MS` (10 min of silence) for clusters, `RBN_IDLE_TIMEOUT_MS` (30 s) for RBN.
* **Lines.** Split on `\n`, `\r\n` or a lone `\r`; telnet and ANSI codes removed; a line is cut at `TELNET_LINE_MAX_CHARS` (1000). Text with no line end beyond `TELNET_MAX_BUFFER_CHARS` (64 KB) is dropped (said once per connection in the Console) so a feed that never ends a line cannot grow memory.
* **Automatic reconnect.** Any loss (remote close, error, idle timeout) goes through `telnetLost`: the source shows as errored with a plain reason ("The cluster closed the connection — it may not allow logging in again right away. Trying again in 60 s."), the Console says the same, and the connection is retried after `TELNET_RECONNECT_MIN_MS` (60 s — clusters refuse a second login with the same callsign for a while), doubling per failure up to `TELNET_RECONNECT_MAX_MS` (10 min); a login that lasted `TELNET_STABLE_LOGIN_MS` (10 min) resets the delay. A source the user stopped or restarted never reconnects.
* **Silent clusters.** A cluster that logged in but has sent no readable spot within `CLUSTER_FIRST_SPOT_WAIT_MS` (2 min) is shown as errored with "Logged in, but the cluster has not sent any readable spots — check the address and port in Configure."; the warning clears with the first readable spot.

**Status message.** WS `status` = `{ status, connected[], errored[], details, running[], retry }`: `details` maps an errored source's name to its plain-text reason (including "Trying again in …"); `retry` maps a telnet source waiting to reconnect to `{ reason, inMs }` (milliseconds from when the status was sent), from which the RBN tab shows "Lost the connection to the Reverse Beacon Network. <reason> Trying again in N seconds." with a live countdown; `running` lists only sources that are working or starting — an errored source (failed, or waiting to reconnect) is not running, so `POST /api/source/start` replaces it immediately instead of answering `already_running`. The RBN tab shows each feed as running / reconnecting (with the reason) / stopped, with Start, Stop and "Retry now".

**A newly connected browser** (reload, second window, WebSocket reconnect) is sent, in this order: `status`; `spots_backlog` `{ spots, bootId }` — the most recent `SPOTS_BACKLOG_MAX` (1000) Live Spots, oldest first, in the same shape as `spot` messages (the browser skips ones it already has and draws once); `bootId` (`BOOT_ID`, new each time the server starts) lets a page that stayed open across a server restart drop its old spots (`noteServerBoot`); `pota_refresh` with the cached POTA list; `special_events_refresh`. All three are sent even when empty, and the browser replaces its lists with them (never merges), so a reconnecting page always shows the server's current state; `skimmer_list`; `propagation` and `propagation_status`; `nets_refresh` (always, so a FAILED/STALE health is visible even with no nets); `news_refresh`; `contests_refresh`; `skcc_status` (always); `psk_activity` (always). RBN spots are not replayed (they refill in seconds). A message from the browser must be JSON; the only one the server acts on is `dmr_watch`.

**POTA with two sources** keeps one list per running source and broadcasts their union (a spot listed by both once, by `spotId`), so one source never overwrites the other. Stopping a source (Disconnect) keeps its last list, so the POTA tab and a newly opened page still show the last spots; the lists of sources that are no longer running are dropped at the next good poll of a running source.

---

# Data Objects

## Common Spot
`id, time, date, band, mode, freq, call, comment, spotter, sources[], rawLines[], heardAt` (the server's field names are `freq` and `call`).

`heardAt` is on every `spot` message and every `spots_backlog` entry: epoch ms of the spot's own UTC time (`spotTimeMs` — from the `HHMMZ` time and the date when the source gives one; never in the future; with no date, the latest of yesterday/today/tomorrow at that time that is not more than `SPOT_FUTURE_LEEWAY_MS` = 15 min ahead, so a spotter's clock a few minutes fast just before midnight means "now"; unreadable → arrival time). The browser uses it (`heardAtOf`, never later than arrival) for Age, the default sort and purging, so an old history spot does not look new.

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
Likely duplicate: same DX Call + same Spotter + frequency in the same 0.5 kHz bucket (`makeDedupeKey`) + first received within `DEDUP_WINDOW_MS` (2 hours — it covers a full HTTP backlog; measured from when the first copy arrived, not from the spot's own time). On match: merge `sources[]` (WS `spot_update`), preserve `rawLines[]`, show one row. POTA and RBN are never deduplicated against cluster data.

The spotter goes into the key without station marks, so the same spot relayed by a cluster (`OH2BH`) and DX Summit (`OH2BH-@`) merges: `-#` / `-@` skimmer marks (`SPOTTER_SUFFIX_RE`) and `-N` SSIDs are dropped from the key only; the displayed spotter is unchanged.

**Open owner decision:** the window is 2 hours; a 10-minute window was once documented here and the code never used it. Keep 2 hours until the owner decides (a shorter window shows more repeat spots).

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

# Tables

Rules shared by every table (Live Spots, POTA, RBN, Search, 13 Colonies, Field Day, Special Events, Nets, DMR…).

**Empty tables say why** (`emptyStateRow`, class `empty-state`; never a blank table with "0 / 0"):
* Live Spots / POTA, not connected: "Press Connect (top left) to start receiving spots."; connected, none yet: "Connected — waiting for spots…"; filters hide everything: "No spots match the filters. Press Clear to see all N." (`spotsEmptyText`).
* RBN: before any feed is started "Press Start next to an RBN feed above to see skimmer reports. RBN is busy: hundreds of reports a minute."; started: "RBN feed started — waiting for skimmer reports…"; a dropped feed: "The RBN feed is reconnecting — …"; filters hiding all: the "No spots match" sentence.
* Search with no match: "Nothing found for '<query>' in Live Spots, POTA, RBN, Special Events or DMR." (`searchEmptyText`); the "how to search" help shows only before any search. Active Nets and Special Events have their own sentences (see their sections).

**Column widths** (`makeColsResizable`, `setDefaultColWidths`): widths are percentages, set the first time a table is actually on screen and has a width (a hidden tab has none to measure) from a weight per column (`COL_WEIGHTS` `[label, weight, own minimum px]`: free text such as Comment/Event widest, Time/Band/Mode narrow; Status 124 px for "DATE UNKNOWN", Time/Freq/Park 90, Start/End 120, Mode 72, Active Nets Actions 280; others `COL_MIN_PX` 60 px). A header can raise its own minimum with `data-col-min` where that table's values are wider (Search Age 112 for "DATE UNKNOWN", Search Source 170, Special Events Source 180). Minimums are kept: a column whose share is below its minimum gets the minimum and the rest is shared again, and only when the minimums alone do not fit is everything scaled down. Re-planned only when a column is shown or hidden (e.g. Raw). The table is `table-layout: fixed`; cells clip with an ellipsis, and clipped text carries a `title` tooltip where the full text matters (net names, contest names, DMR names, the Search Source list). Dragging the line between two columns trades width between those two only (minimum `COL_DRAG_MIN_PX` 30 px); the click that ends a drag never sorts the column.

**Sorting.** Header click cycles ascending → descending → built-in order. Shared helpers: `sortSpotRows` (Live Spots, 13 Colonies, Field Day) and `genericSort` (POTA, RBN, Search). Band sorts in wavelength order (`BAND_ORDER`: 160m … 70cm), never as text; Freq sorts numerically; Special Events Freq/Band sorts by the first frequency in kHz (calendars write MHz or kHz) else the band's lower edge, no frequency last (`seFreqSortKey`). **Age** means the same on every tab: ascending = smallest age (newest) first. Age and Time follow `heardAt`.

**Ages** are redrawn every minute (Live Spots, 13 Colonies, POTA, RBN, Field Day, the solar age).

**Manual refresh buttons** (Special Events, News, Active Nets; `startManualRefresh`): the button reads "Refreshing…" until that tab's new data arrives (or `REFRESH_GIVE_UP_MS`, 90 s), then returns. A refusal — normally the throttle sentence — is a small amber note beside the button for a minute: never an `alert`, never worded as a failure, never written over the last-refreshed time.

**Popups** (QRZ, park) close on a click anywhere else, except on another callsign or park, which switches the popup to that one.

# Filters

**Band lists** (owner's request): every Band filter except the Shortwave tab's (which keeps the shortwave broadcast bands) offers, in this order, All Bands, **HF (160m to 6m)**, **VHF (2m and up)**, each band, and last **Other (no frequency)** — Live Spots, POTA, RBN, Special Events, Active Nets, SKCC and 13 Colonies. One rule for all of them (`bandGroup(band, khz)`, `bandMatches(choice, band, khz)`): a band the app knows is HF up to and including 6m, VHF above it; a row with no known band goes by its frequency (HF up to `BAND_HF_TOP_KHZ`, the top of 6m, else VHF — so 11m, 1.25m and 23cm land in the right group); a row with neither is Other (a net on "Internet", a DMR or D-Link listing, a special event that names no band or frequency). A special event that lists bands is HF or VHF when any of its bands is, so it can be in both. The dupe panel's and the favorite-net form's band lists are plain band lists and do not have the groups. The band strip still sets a single band.

**Live Spots:** Band, Mode, Source, Freeform Search, US Spotters Only (K/N/W/A prefix).

**POTA:** Band, Mode, Activator, Park, Location, Freeform Search. In the table the Park reference opens the park popup; the **Park Name** is a link to that park's page on the POTA site (`potaParkUrl`, new browser tab). The filter bar ends with a **POTA awards** link (`POTA_AWARDS_URL`, the user's own awards progress on pota.app; the site asks for a login when needed). Both are only opened in the browser, never fetched.

**RBN:** Two layers:
1. Skimmer filter: All Skimmers, Nearest (5/10/25), Within Distance (100/250/500/1000 mi), Region, Favorites, Individual.
2. Row filters: Band, Mode, Heard Call, Skimmer, Skimmer Grid, Freeform Search.

RBN Start/Stop buttons live in a dedicated `#rbnControlBar` between the filter bar and the table. They must never be placed inside the filter bar — the filter bar uses `flex-wrap: wrap` and extra skimmer controls can cause the bar to grow, pushing off elements at the end. Each feed shows its real state (`rbnFeedState`, from the server's `status`): running (green), reconnecting with the reason (amber; buttons "Retry now" and Stop), or stopped (Start). A dropped feed is never shown as running.

**Special Events:** Status (Active+Upcoming default; Active Only, Upcoming Only, All), State, Band, Freeform Search.

---

# RBN Skimmer Database

Each entry: Callsign, Grid Square, Latitude, Longitude, Country, Region.

**Source of truth:** the RBN's own skimmer directory, `https://www.reversebeacon.net/cont_includes/status.php?t=skt` — one `<tr>` per skimmer with callsign (including `-N` suffix), 6-char grid, DXCC prefix and continent. The backend fetches it once the server is listening and every 6 hours (not tied to Connect; a failed fetch is retried at 1, 2, 5, 10 minutes), caches it, and sends it to the browser as WS `skimmer_list` (also on WS connect). The **Refresh Skimmers** button re-fetches it (throttled to one per 60 s; a throttled press shows the friendly refresh sentence). RBN spot lines carry no location, so without this list the distance and region filters cannot work.

The built-in `SKIMMER_DB` table in index.html is only an offline fallback; directory entries replace it (`mergeSkimmerList()`).

**Lookups** go through `skimmerInfo(call)`: exact callsign first, then the base callsign (`K1HTV-4` → `K1HTV`).

**Region assignment** (`regionForSkimmer()`): DXCC `VE` → Canada; DXCC `K` → one of the five US regions by lat/lon box (Alaska etc. → Other North America); otherwise by continent (EU/SA/AF/AS/OC); remaining North America → Other North America.

Skimmer regions: Northeast US, Southeast US, Midwest US, Southwest US (includes TX/OK/AR/LA), Northwest US, Canada, Europe, South America, Africa, Asia, Oceania, Other North America.

**Filters must never fail silently.** `#rbnFilterNote` (in `#rbnControlBar`) always explains what the Skimmer Filter is doing:
* Distance filters (Nearest / Within) with no Home Grid Square: show **no spots** and a message to set it in Configure — never fall back to showing everything.
* Nearest N: picks the N closest skimmers *currently being heard* and lists them with distances.
* Within distance: "Showing skimmers within 250 mi of FN20: 7 heard now." (with no distance set: "at any distance … (known locations only)"). Region: "Showing skimmers in Europe: 41 heard now."
* Favorites: "Showing your N favorite skimmers: …", or with none set "No favorite skimmers set — add them in Configure." and no spots. Individual with nothing picked says to pick a skimmer.
* Skimmers with no known location are excluded from distance and region filters and counted in the note.

**Clear** resets the row filters *and* the Skimmer Filter (back to All Skimmers).

**Callsign lookups:** QRZ and dupe-check lookups strip station suffixes first (`baseCallsign()`: `N2SUB-1` → `N2SUB`, `K9OB-@` → `K9OB`). The table still displays the full skimmer name.

---

# Home Station Configuration

Home Callsign and Home Grid Square (Maidenhead). Used for RBN distance-based filters. Both are in Configure and can always be typed by hand.

Home Callsign may be left blank (the box says "Same as Login Callsign"); the Home Grid box's placeholder is "for example EM84". **Missing Home Grid** (`ensureHomeGrid()`, run silently at startup once QRZ status is known, and again whenever a distance filter is chosen without a grid):

1. Look up the Home Callsign (or the Login Callsign if none is set) on QRZ. If QRZ returns a grid, save it silently and note it in the Console.
2. If QRZ is off, fails, or has no grid for the call, and the user has just chosen a distance filter: open Configure (unless it is already open — never reset what the user is typing) with the Home Grid box focused and "The RBN distance filters need your Home Grid Square — please type it here (<reason>)." Asked at most once per page load. The startup run never opens Configure for the grid (`askUser: false`); only the silent QRZ fill happens then.

Configure has a **Get from QRZ** button next to Home Grid. A QRZ lookup never overwrites a grid the user already has unless that button is pressed. Grid must be 4 or 6 characters (`GRID_RE`); **Save and Close** refuses an invalid grid with a message and saves nothing (blank is allowed).

---

# Configure Dialog

**First run.** With no valid Login Callsign saved, the page opens Configure at load, focused on Login Callsign, with one plain line: "Welcome to Spot On. Type your callsign, then press Save and Close and press Connect." Pressing Connect with no callsign opens it the same way (no alert). It is never opened at start-up for any other reason.

**Buttons.** **Save and Close** validates every field first and saves nothing unless all are valid; the first problem is shown in red beside its field, with "Nothing was saved yet — please correct the line shown in red." **Cancel** closes without saving and undoes source-list edits made while open (`cfgSourcesSnapshot`). A click outside the dialog is Cancel (only when the press also started on the backdrop, so releasing a text selection outside does not discard changes). The button row is sticky at the bottom while the dialog scrolls.

**Escape** closes only what is open, one thing per press, topmost first: Configure (the source edit panel first, then Configure as Cancel), the Field Day clear confirmation, the Skimmer DB overlay, the update card, the MUF and LUF card, the Help menu, the lesson card, the Special Events popup, the net popup, the QRZ popup, the park popup, the Dupe Panel. With nothing open it does nothing — it must never save Configure's fields. The favorite-net form handles its own Escape.

**Validated fields.** Login Callsign: `CALLSIGN_RE` (same rule as the server) and required — Save and Close with it empty is refused with "Spot On needs your callsign to connect. Type it here, e.g. W1AW — or press Cancel to close without saving." Home Callsign: `CALLSIGN_RE`, blank allowed. RBN favorite skimmers (split on lines, spaces and commas, upper-cased, repeats dropped): each must look like a skimmer call (`RBN_FAVORITE_RE`: 3–12 letters and digits with at least one of each, optional `-N`), at most `RBN_FAVORITES_MAX` (50); a bad entry is named (cut short) in the message under the box, and `loadRbnFavorites` applies the same rule to the saved list. Home Grid: `GRID_RE`. Time Zone: see Clocks. QRZ and HRD sections: see their sections; the server's refusal text is shown as is.

**Saved settings are validated on load.** Browser storage can hold anything, so every loader returns a usable value (`readJson`, `loadJsonObject`, `loadValidCall`, `loadRbnFavorites` = array of strings else empty, the clock loaders, `loadSources` drops entries that are not usable source objects and falls back to `DEFAULT_SOURCES` when none remain, and reads `enabled` with `isOnFlag` (true, 1, "true", "1", "yes", "on" are on), the tab-order loader drops unknown and repeated IDs, worked-state loaders return `{}` for anything but an object). One bad entry must never stop the page or Configure from opening — new localStorage keys need a loader of the same kind.

---

# QRZ XML Lookup

Optional. Triggered by user action only — never automatic. Credentials stored as backend environment variables (`QRZ_USERNAME`, `QRZ_PASSWORD`, `QRZ_ENABLED`) in the gitignored `.env` file. Never exposed to browser, never committed. **Test Login** in Configure tests what is typed (blank fields fall back to the saved values) without saving, so a login can be checked before Save; username and password are trimmed of stray spaces. Test Login is throttled to one per 10 s (429, "Tested a moment ago — please wait a few seconds and try again.").

**Saving credentials** (`POST /api/qrz/credentials`) is strict: username/password must be text and `enabled` a real boolean, else 400. When neither the request nor the stored login supplies both username and password the answer is 400 ("Enter both your QRZ username and password."; when enabling: "QRZ lookups need your QRZ login…") — never "saved" for nothing. Configure shows the server's refusal as is, and next to the checkbox says when lookups are enabled but no login is stored.

**Lookup callsign.** Portable-style suffixes say where a station is, not who it is: for `/P /M /MM /AM /QRP /A` and a single digit (`QRZ_PORTABLE_SUFFIX_RE`) QRZ is asked for the base call (`qrzQueryCall`: `W1AW/P` → `W1AW`). If QRZ answers "not found" for a call containing `/`, it is asked once more with the longest part that looks like a callsign (`VE3/W1AW`). A callsign QRZ does not have answers HTTP 404 with "W1AW/P was not found on QRZ." (not 500); the result's `call` and QRZ link are those of the call actually asked.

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
* HRD Logbook path — `mdbPath`; **empty means "use the default path"** (`DEFAULT_HRD_LOG_PATH`: the current Windows user's `HRDLLC\HRD Logbook\HRD My Logbook.mdb` under AppData), so the default can always be restored. `GET /api/dupe-config` reports it as `defaultMdbPath`; Configure shows it as the box's placeholder, says "Using the default logbook: …" and offers a **Use default** link when another path is typed.
* Dupe time window: 24h / 48h / 72h / 1 week / Ever / Custom (value + unit; whole number 1–3650 of hours/days/weeks)

**Validation** (`dupeSettingProblem`, plain 400 messages; nothing is saved unless every field sent is valid): `enabled` must be a real boolean, `windowType` one of the list, `customValue` an integer 1–3650 (`DUPE_CUSTOM_MIN/MAX`), `customUnit` hours/days/weeks, `mdbPath` text that is empty or the full path of a `.mdb`/`.accdb` file starting with a drive letter. Network (UNC, `\\server\…`) paths are refused — Windows would send this PC's login to whatever server they name. Turning dupe checking **on** also requires the logbook (the default when the path is empty) to exist: "Your HRD logbook was not found at <path>. Check the path in Configure." Updates may be partial (the header checkbox sends only `enabled`).

**Saved file.** `loadDupeConfig` checks each field of `dupe-config.json` on its own: a bad one falls back to its default, the rest are kept. `GET /api/dupe-config` returns `configWarning` (plain text, `''` when fine) when the file could not be read or some values were reset, and Configure shows it. `windowText` is the saved window in words ("in the last 3 days", "ever").

The header has a **Dupe Mode** checkbox to toggle enable/disable without opening Configure. A **Dupe Panel** button opens the panel standalone. Both sync with the Configure dialog checkbox.

## Dupe Check Panel

Persistent floating panel, draggable, always-on-top. Opened by clicking a callsign (when dupe enabled) or via the Dupe Panel header button.

**Panel controls:**
* Callsign input with ✕ clear button — Enter or Check button triggers lookup (the button is disabled while a check runs)
* Band dropdown (Any Band + all bands)
* Mode dropdown (Any Mode / CW / Voice / Digital)
* Time window dropdown: **"As set in Configure (<window>)"** (the default; sends no `windowType`, so the server applies the Dupe Window saved in Configure, including Custom), then 24h / 48h / 72h / 1 week / Ever, which override it for this check
* Filter selections are saved to localStorage (`window` key; "config" when unset or unknown) and restored on page load. Changing Band, Mode or Window re-runs the check when a callsign is present.

**Behavior:**
* When opened from a spot click, band and mode pre-fill from the spot context. The spot's mode is mapped to a mode group by `dupeModeGroup` (FT8/FT4/RTTY/PSK/JS8/Digital → Digital; SSB/USB/LSB/AM/FM/Phone/DSTAR/Voice → Voice; CW → CW; anything else, e.g. Unknown → Any Mode) — a raw spot mode is never put into the select.
* When opened standalone, user sets band/mode/window manually.
* The whole panel is kept on screen (`clampDupePanel`, on drag, on open and on window resize): its bottom never goes below the window and its top never above it.
* Not a result: a callsign that fails `CALLSIGN_RE` shows "That does not look like a callsign."; with Dupe Mode off, "Dupe checking is turned off. Tick Dupe Mode (top of the window) or enable it in Configure."; a server refusal is shown as is (amber badge). While a check runs: "Checking your HRD logbook for <call>…"; an older answer never overwrites a newer one.
* The server's answer carries `windowType`, `windowFrom` (`config` or `panel`) and `windowText`; badge wording uses it: "DUPE: W1AW already worked on 20m CW in the last 3 days", "WORKED BEFORE: … but not in the last 3 days", "NOT A DUPE: … not worked on … in the last 3 days"; for Ever, "(any earlier contact counts)" — never "within ever".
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

Read-only. Never modify the HRD database. Handle missing file and locked database gracefully. The log path must be a plain `.mdb`/`.accdb` path, never a network path (`isSafeMdbPath`, `mdbPathProblem`); the default is the current Windows user's HRD folder. The query runs through `execFile` (no command shell) from a randomly named temp script written with a UTF-8 byte-order mark (Windows PowerShell 5.1 otherwise reads it as ANSI and breaks on a user name with é/ü); the path reaches the script in the environment variable `SPOTON_HRD_PATH`, never pasted into the script text, and output is read as UTF-8.

**Queue.** Dupe checks run one at a time (`queuedHrdQuery`, each starts a PowerShell); a check for a call and path already waiting or running shares that answer; more than `HRD_QUEUE_MAX` (20) waiting is refused with "Too many dupe checks are waiting…".

**Plain messages** (the real driver error is kept, not "Provider cannot be found" for everything — `hrdOpenProblem`): file missing "Your HRD logbook was not found at <path>. Check the path in Configure."; neither ACE nor Jet driver present "The Microsoft Access database driver is not installed. Install 'Microsoft Access Database Engine 2016 Redistributable' (64-bit), then try again."; locked "… is locked by another program or Windows did not allow reading it…"; not an Access file; an Access file without the HRD contacts table; no answer within `HRD_QUERY_TIMEOUT_MS` (20 s); anything else "The logbook could not be read: <reason>". A callsign that fails `CALLSIGN_RE` is refused before any query.

---

# 13 Colonies Tab

Specialized view — qualifying spots forwarded from Live Spot Engine. No direct external connection.

Stations: K2A–K2M (13 colonies), WM3PEN (Philadelphia), GB13COL (Great Britain), TM13COL (France).

Award modes: Voice, Digital, CW (same mapping as Field Day).

Worked Matrix: station × mode, toggleable, persisted in localStorage.

Spot Table: shows only wanted (not-yet-worked) station/mode combos. Columns: Time, Age, Station, Location, Mode, Band, Frequency, Spotter, Source, Comment. Every colony spot is kept (up to `MAX_SPOT_ROWS`) and worked combos are hidden only when the table is drawn, so un-marking a station/mode brings its spots back. Age and purging follow `heardAt`.

---

# Field Day Tab

Qualifying spots: comment contains `FD` (word boundary) or `Field Day` (case-insensitive).

**Section matching** (`parseFdSection`): many section codes are ordinary words (ME, IN, OR, OK, OH, ID, AL, LA, MS, NE…), so a code counts only where a Field Day exchange puts it, written in capitals: after a class (`\d{1,2}[A-F]`, e.g. "FD 3A ENY"), right after "FD" ("FD ENY"), or as the comment's last word. "FD CQ me please", "Field Day look in 20m", "call or QSY" name no section.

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

85 official ARRL W/VE sections displayed as a 5-column grid, sorted alphabetically by section code. Each cell: section code (bold), full name (muted), Voice / Digital / CW lights. Hollow red ring = not worked, filled green dot = worked (see Visual Style). Click to toggle. Worked state persisted in localStorage per band/section/mode.

On startup, a one-time migration removes any localStorage entries for obsolete section codes (e.g. CFL, NJ) without clearing valid worked state.

## Reset Worked Button

Every band tab (including All) has a red **Reset worked…** button (tooltip "Clears the worked marks for this band"; it is named differently from the filter bar's **Clear**, which only resets filters). Clicking shows a confirmation dialog warning that worked state will be lost. Resetting a band tab resets only that band. Resetting the All tab resets all bands.

## Spot Table

Shows only unworked section/mode spots for the current band. Columns: Time, Age, Mode, Band, Freq, DX Call, Comment, Spotter, Source. A section/mode turning green immediately hides matching spots. Every Field Day spot is kept (up to `MAX_SPOT_ROWS`); worked ones are hidden when the table is drawn. The Field Day help line under the table starts with the legend "Lights: V = Voice, D = Digital, C = CW (hollow red = still wanted, green = worked).", then says to click a section's light and that a section is matched when written after the class.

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
* No year available: `inferIsoRange()` picks the earliest occurrence that did not end more than 30 days ago (calendars list current and upcoming events). A start date with no end date stays in its own year unless it is more than `SE_START_ONLY_MAX_AGE_MS` (183 days) old — an event that began a few months ago may still be running — only then is it next year's.
* Titles cut from long descriptions are cut at a word boundary with "…" (`cutAtWord`: `SE_TITLE_MAX_CHARS` 90 for 425 DX, `SE_VA3RJ_TITLE_MAX_CHARS` 110 for VA3RJ).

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
* A fetch that parses **zero entries** is treated as a failure (`SE_LAYOUT_UNKNOWN_MSG`: "No events could be read from the page (page layout not recognized — the site may have changed)." plus "Showing the last list that loaded." when one exists), not as an empty calendar: the cached events are kept and the source is flagged.
* A failed SE poll is retried like every polled source (1, 2, 5, 10 minutes, capped at the source's interval) until one succeeds; Details ends with "Trying again in …".
* "Entries Read" counts rows on the page; "Events Accepted" counts events (425 DX produces one event per callsign, so accepted can exceed entries minus rejected).

## Tab UI

Layout top to bottom: Refresh bar → Heard Today → main sortable table → Source Health.

Filters: Status (Active+Upcoming default; Active Only, Upcoming Only, Expired Only, All), State, Band (every band the app knows, 160m–70cm), Freeform Search (also matches source names and supplemental notes).

Default sort: status group first (active < upcoming), then by `sortStartUtc` ascending (date order within group).

Dates always show their year ("Jan 19, 2026", "Jan 10, 2027") — a bare "Jan 19" on a year-long event reads as a future date. The year comes from the backend (`startIso` / `endIso`); it is only missing when the date itself is unknown.
Missing start dates display as **Unknown** (italic, muted; the tooltip is the date warning). Missing end dates display as **Unknown**. "Unknown" is shown once: the date-quality badge is added only when the Start cell does not already say it. The detail popup's Dates row says "not published" when no dates exist.

**Empty table text** (the table never just goes blank): events exist but none match the filters → "No events match the current filters."; connected and sources still fetching → "Loading special events from <names>…" (a source counts as loading until its own health changes, not when a faster source reports first; given up after 5 min); every source failed → "Special events could not be loaded — see Source Health below."; not connected → "Connect to load special events."; otherwise "No special events have been loaded. Check that a Special Events source is ticked in Configure."  
Partial/Unknown date quality shown as a small badge on the Start cell.  
Source column is sortable; an event listed by several sources shows the winning source plus "+1" (tooltip names the others).

Manual Refresh button (throttled — 60 s minimum between manual refreshes; the button returns when the sources have answered, and a throttle answer is the small note beside it — see Tables).

## Fault Tolerance

If any source fails, continue with cached data. Never crash the dashboard because one SE source failed.

## API Endpoints

- `GET /api/special-events` — returns cached `{ events, lastRefresh, health, heard }` (same payload as WS `special_events_refresh`)
- `POST /api/special-events/refresh` — triggers a fresh fetch (throttled 60 s; 10 s after a failed one); returns `{ status: 'refreshing' }`, 400 "No Special Events source is running. Press Connect first." when none runs, or 429 with the friendly throttle sentence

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
| se | Special Events |
| contests | Contests |
| nets | Active Nets |
| skcc | SKCC |
| pota | POTA |
| news | News |
| swl | Shortwave |
| rbn | RBN |
| dmr | DMR |
| colonies | 13 Colonies |
| fd | Field Day |
| console | Console |
| search | Search |

## Behavior

On startup:
1. Load saved tab order from localStorage.
2. Validate against existing tab IDs — drop unknown and repeated IDs, append missing ones at the end. The tab bar wraps onto more rows in a narrow window.
3. Render tabs in the resulting order via `renderTabBar()`.

Tab bar is rebuilt dynamically by `renderTabBar()` — do not add static event listeners to individual tab buttons. The tab bar uses a single delegated click listener on `#tabBar` for switching; drag handlers are attached directly inside `renderTabBar()`. Tab buttons use `cursor: default` — the draggable attribute would otherwise produce an open-hand cursor, so `cursor: default` is set explicitly on `.tab-btn` and overrides it. Only `.tab-btn.dragging` uses `cursor: grabbing`.

Default order: spots → se → contests → nets → skcc → pota → news → swl → rbn → dmr → colonies → fd → console → search.

## Drag-and-Drop Reordering

Tabs are reordered by dragging directly in the tab bar. There is no separate Layout tab.

- Each tab button has `draggable="true"` and drag event handlers set in `renderTabBar()`
- `dragstart` records the source index in a closure-scoped `dragSrcIdx`
- `dragover` highlights the drop target with `.drag-over` (left box-shadow)
- `drop` splices `tabOrder`, saves to localStorage, and calls `renderTabBar()`
- `.dragging` class (opacity 0.35) added via `setTimeout(..., 0)` to avoid hiding the drag ghost
- A hand that moves a few pixels during a click starts a drag and the browser sends no click: `dragend` released over the same tab with no reorder counts as a click and opens the tab

Every tab button (and every header button) has a tooltip saying what it holds (`TAB_TIPS`, plus a line saying tabs can be dragged to reorder).

---

# Search All Sources

Global search from toolbar and Search tab. Searches Live Spots, POTA, RBN, Special Events, DMR (see DMR Tab) (and QRZ cache). Supports callsign, park ref, frequency, band, mode, spotter/skimmer, freeform text. Empty results say what was searched (see Tables).

Special Events rows in Search show the short start date in Time (full range in its tooltip) and the status (ACTIVE / UPCOMING…) in Age. The Active Nets "Spots" action fills the Search tab with the same normalized spot rows (`spotSearchRow`), and says "No spots found near 3970 kHz for <net>." when nothing matches.

---

# Spot Parsing

Must tolerate variable spacing, missing comments, and formatting differences. Malformed lines must never crash the application.

**Before the regexes** (`tryParseSpot`): runs of 3+ spaces/tabs are collapsed to two spaces (two, not one — a cluster line with no comment needs two separators between call and time) and a line longer than `SPOT_LINE_MAX_CHARS` (300) is not a spot. A line padded with thousands of spaces once made the regexes backtrack for minutes and froze the server. RBN lines over 300 characters are skipped the same way.

**A spot is accepted only when its values are believable** (`spotLooksReal`): frequency from `SPOT_FREQ_MIN_KHZ` (100) to `SPOT_FREQ_MAX_KHZ` (1,300,000 kHz — up to 23 cm); time `HHMMZ` with hour ≤ 23 and minute ≤ 59; a date, when the line has one, with a real month and day; DX call and spotter (after removing `-#`/`-@` marks) matching `CALLSIGN_RE`. Anything else counts as "not a spot" (shown unparsed in the Console, counted in the poll log). POTA rows follow the same frequency rule and also need a valid activator call and a readable `spotTime`. Comments are trimmed. Lines with a day and month but no year get the year that puts the date nearest to now (`dateWithNearestYear` — on 1 January a "31 Dec" spot is last year's).

---

# Launcher and Packaging

`start-dxspots.vbs` is the only way a non-technical user starts Spot On (double-click; no console window). It runs from its own folder and uses no per-user path. Its constants are at the top. In order:

1. **Port and host** from `SPOTON_PORT` (default 3000) and `SPOTON_HOST` (blank, `0.0.0.0` or `::` → `127.0.0.1`; an IPv6 address is put in brackets). The checks and the page the browser opens use the address the server listens on; `127.0.0.1` is opened as `localhost`.
2. **Node.js.** Uses `node\node.exe` next to the launcher when it exists (a bundled Node), else `node` from PATH (`where node`). Neither: a message box with the three install steps (nodejs.org → LTS → restart the PC) and "More help is in README.txt".
3. **Helper files.** `node_modules\express` and `node_modules\ws` must exist, else a message box saying node_modules is missing or incomplete.
4. **Old server.** Stops only a server that answers as Spot On: `PING_PATH` (`/api/ping`) gives its process number and only that process is stopped; an older Spot On without `/api/ping` (recognized by `CHECK_PATH`, `/api/qrz/status` with `"enabled"`) has the Node process listening on the port stopped. Never `taskkill /IM node.exe`, never another program. Stopping and the port check are one PowerShell run: a stopped Spot On gets up to `PORT_FREE_MAX_MS` (4 s, checked every `PORT_FREE_POLL_MS`) to let go of the port; when nothing on the port answered as Spot On, a held port is reported at once (exit `PORT_TAKEN_EXIT`) with the "another program … is already using port N" message, and that program keeps running.
5. **Log.** `spoton.log` (stdout and stderr of the server) next to the launcher; the previous launch's log is kept as `spoton.previous.log`, so logs cannot grow without limit. Both are gitignored.
6. **Waiting.** Starts `node server.js` hidden with `SPOTON_LAUNCHED=1`, then polls `/api/ping` (an answer with `"app":"spot-on"`) every `SERVER_POLL_MS` (500 ms) for up to `SERVER_WAIT_MS` (30 s, measured in real elapsed time) — a slow or cold PC needs this — and only then opens the browser at `http://<host>:<port>`. When the server program ends, the command that started it appends `STOPPED_MARK` and this launch's random number to `spoton.log`; seeing that mark ends the wait at once with "Spot On stopped right after it started…" (the number keeps an older server's stop from counting). If it never answers, a message box says so and points to `spoton.log`.
7. **No browser.** A server started by the launcher (`SPOTON_LAUNCHED=1`, `LAUNCHED_BY_LAUNCHER`) that no browser page connects to within `LAUNCH_NO_BROWSER_EXIT_MS` (5 min) logs "No browser window opened Spot On within 5 minutes, so it has stopped. Double-click start-dxspots to start it again." and exits, so a hidden server is never left running for nobody. A server started by hand (`node server.js`) does not do this.

All messages go through `Tell`/`Fail`. When the environment variable `SPOTON_TEST` is set, the text is printed (`WScript.Echo`) instead of shown in a message box, and the browser is not opened ("Opening http://localhost:3000" is printed instead), so automated tests never wait for a click. Messages are plain sentences for a non-technical person; keep them that way, and keep README.txt in step with them.

`README.txt` (plain text, short lines, for a non-technical person; no names, callsigns or paths from any PC) covers: what Spot On is, what is needed (Windows 10/11, Node.js in three steps, or the bundled `node` folder; the `node_modules` folder or `npm install`), how to start, the first three things to do, how to stop (close the tab; the server shuts itself down 15 s after the last tab closes, or 5 minutes after starting if no browser page ever opened), what each launcher message means and where `spoton.log` is, the optional extras (QRZ needs the user's own QRZ XML subscription login; dupe checking needs Ham Radio Deluxe), and what leaves the PC. That privacy line must stay true: the callsign goes to the DX clusters and RBN it logs into, the QRZ login and looked-up calls to QRZ.com, looked-up parks to pota.app, the tabs load from the sites they name, and nothing else typed leaves the PC.

`package.json`: name `spot-on`, version `1.9.0`, `private: true`, `engines.node` `>=14.14.0`, dependencies `express` `^4.22.3` and `ws` `^8.23.4` (raised by `npm audit fix`; keep `npm audit` clean when changing dependencies).

---

# Saved Settings (settings.json)

The browser's settings (every localStorage name starting `dxspots_`: sources, tab order, clock, callsign, home grid, favorites, worked lights, dupe-panel filters) are kept by the server in `settings.json`, next to server.js. The browser's own storage is only a working copy. This is what lets the installer set a callsign, and what keeps settings when the browser's data is cleared or another browser is used.

* **Server is the truth.** The page loads `<script src="/api/settings.js">` before its own script. That script (built by `settingsBootScript()`) writes every saved setting into localStorage and removes any `dxspots_` name the server does not have. It is under `/api` so the request gate keeps other web sites from reading it.
* **Changes go back.** A small shim in the page head wraps `Storage.prototype.setItem` / `removeItem`: every `dxspots_` change is posted to `POST /api/settings` `{ set: { name: text }, remove: [name] }` about 300 ms later (and at once when the page is left). If the server cannot be reached the change stays queued and is retried every 5 s. No page code calls the settings API directly — keep using localStorage; a new setting only needs a `dxspots_` name.
* **No file yet.** `savedSettings` is `null` and the boot script sets `window.spotOnSettingsOnServer = false`; the page then uploads what the browser holds (how an existing copy moves its settings into the file). When `default-settings.json` exists (shipped by the installer) the server creates `settings.json` from it at startup instead.
* **Limits.** Names must match `SETTINGS_KEY_RE`, values must be text, the whole file at most `SETTINGS_MAX_BYTES`. Written with `writeFileAtomic`. A damaged `settings.json` is set aside as `settings.json.damaged` and Spot On starts from the defaults.

---

# Installer

`installer/build-installer.ps1` builds `installer/Output/SpotOn-Setup-<version>.exe` with Inno Setup 6 (`installer/spoton.iss`). Version comes from package.json.

**What is shipped** (`installer/stage`, rebuilt each time): server.js, public, package.json, README.txt, the launcher, node_modules, the icon, and this PC's `node.exe` as `node\node.exe` with Node's license text — the other PC needs nothing installed. The build stops if a private file (`.env`, `dupe-config.json`, `nets-config.json`, `settings.json`, logs) is found in the stage folder.

**Defaults** (`installer/make-defaults.js`): a new install starts with the builder's own settings for the names in `SHARED_SETTINGS` (sources, tab order, clock format, dupe-panel filters, the Shortwave tab's language and filter choices) as `default-settings.json`, and the dupe window as `default-dupe-config.json`. Personal things are never shipped: callsign, grid, favorites (nets, DMR, RBN skimmers), worked lights, QRZ login, HRD log path. To carry a new setting over, add its name to `SHARED_SETTINGS`.

**Install.** Per user, no administrator prompt, into `%LOCALAPPDATA%\Programs\Spot On` — a folder the app can write to, because settings files live next to server.js. Start Menu group (Spot On, Uninstall Spot On) and an optional desktop icon; shortcuts run `wscript.exe start-dxspots.vbs`. The installer is not code-signed, so Windows shows its "protected your PC" screen (More info → Run anyway).

**Wizard.** Three pages: callsign (required) and grid square (optional); QRZ.com user name and password (both or neither); HRD logbook (tick box plus path, pre-filled with the usual location, must exist when ticked). The answers are written to `setup-answers.json`; `applySetupAnswers()` in server.js applies them at the first start (callsign and grid into settings.json, QRZ login into `.env`, logbook into `dupe-config.json` on top of `default-dupe-config.json`) and deletes the file. An answer that cannot be used is logged and skipped; it never stops the server. Each page's starting value can be given on the command line for testing (`/CALLSIGN= /GRID= /QRZUSER= /QRZPASS= /HRDPATH= /NOHRD=1`).

**Upgrade.** Running a newer installer over an install that has `settings.json` skips the three pages, writes no answers file and keeps every setting. A running Spot On is stopped first (`start-dxspots.vbs /stop`: stops the Spot On answering on the port, shows no message, starts nothing).

**Uninstall.** Stops a running Spot On, removes the program files and shortcuts, then asks whether to remove the settings too (default No; silent uninstall keeps them unless `/REMOVESETTINGS` is given).

**Testing an installer** must never touch the real install or port 3000: install with `/VERYSILENT /DIR=<scratch folder>` and set `SPOTON_PORT` (and `SPOTON_TEST=1`) for the launcher and for the uninstaller — `/stop` stops whichever Spot On answers on the port it is given. A test install also writes the real shortcuts: add `/MERGETASKS="!desktopicon"` so it does not replace and then (on uninstall) delete a "Spot On" icon on the desktop, and remember the Start Menu group "Spot On" and the uninstall entry are shared with a real install on the same PC — after the test uninstall, check that the owner's own shortcuts are still there.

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
11. RBN tab: two-layer filtering (skimmer filter + row filters, always explained by the filter note); Start/Stop buttons in dedicated control bar independent of filter layout, each feed showing its real state (running / reconnecting / stopped).
12. Global Search All Sources from toolbar and Search tab.
13. 13 Colonies tab with 16 stations, worked matrix, spot forwarding, and localStorage persistence.
14. Field Day tab with 7 band sub-tabs + All totals tab, 85-section matrix (official ARRL W/VE list, alpha by code), spot forwarding with section matching only where an exchange puts a section, Reset worked button with confirmation, and localStorage persistence.
15. HRD Logbook dupe check: floating panel with manual callsign entry, band/mode/window filter controls (persistent), all-contacts display with selective dupe/worked highlighting, QRZ info integration.
16. Header "Dupe Mode" toggle and Dupe Panel button for quick access. (Checkbox label is "Dupe Mode", not "Dupe Check".)
17. UTC and configurable local clock.
18. QRZ XML lookup (click or ad hoc) with credentials stored server-side.
19. Search All and QRZ lookup inputs visually distinct (blue vs amber themes with ✕ clear buttons).
20. 6m, 2m, and 70cm band/sub-band detection.
21. Source-aware connection status (Gray/Yellow/Green/Orange/Red); errored source names shown in badge.
22. Special Events tab: ARRL HTML polling + 425 DX News polling + VA3RJ DX Calendar polling, cross-source merge by callsign + overlapping dates, Heard Today section, Source Health section, exact dates resolved on the backend, 7-status classification with date-quality tracking, partial/unknown dates displayed as "Unknown" (never as normal upcoming/active), sortable table with Source column, SE badge in Live Spots, Search All integration, QRZ click support, manual Refresh button (throttled), cached events sent to new WS clients on connect. SE tab shows loading source name(s) while fetching, and says why when empty (see Special Events Tab → Tab UI).
23. Drag-and-drop tab reordering: tabs draggable directly in the tab bar; order persisted in localStorage; tab bar rebuilt dynamically on startup and after each drop.
24. Propagation metrics: SSN, SFI, A-index, Kp, X-Ray from HamQSL XML (polled every 15 min). Inline in clock bar. Severity color classes. Per-metric hover tooltips with operator-friendly explanations and current value; an amber note when the solar data is missing or old.
25. Special Events rows are clickable: clicking a row opens a detail popup with full event info (dates, location, frequencies, QSL, website, description). Popup closes on outside click or ✕. Links and QRZ callsigns are excluded from popup trigger.
26. Resizable columns: all spot tables (Live Spots, POTA, RBN, 13 Colonies, Field Day, Special Events, Search) use table-layout:fixed with percentage widths locked the first time the table is on screen (weighted per column); drag handles trade width between neighbouring columns. Cells clip with text-overflow:ellipsis (see Tables).
27. Active Nets tab (ID: `nets`, label: `Active Nets`): NetLogger HTML scraping (every 15 min, with www/non-www fallback) + NetFinder HTML scraping (every 15 min). Common normalized net object. Merge/dedup by name+freq. 4 sections: Active Now (ACTIVE + HAPPENING_NOW combined, same green badge), Coming Soon and Scheduled, Favorites, Source Health. Sections hidden when empty (no headers shown for empty tables). Filter bar (status/band/mode/text/fav-only). Row click or name click → detail popup. "Spots" action (row button and popup button) searches live spot cache by freq ±3 kHz + net name, switches to Search tab. Popup has its own delegated click handler since it lives outside #netsWrapper. Favorites stored in `nets-config.json` via POST /api/nets/favorites. Section headers collapse/expand. Source health table with per-source status. Both sources fault-tolerant: after a failure the last list stays, each net keeps its status and is marked STALE. Favorites added and edited through an in-page form; NetFinder weekly start times drive HAPPENING_NOW / UPCOMING / SCHEDULED. Tab buttons use default cursor (not pointer).
28. Request gate on /api and the WebSocket (own page only, JSON bodies, size limits, JSON 404), manual-refresh throttles with a friendly sentence.
29. Plain-language network errors; telnet feeds with keepalive, idle timeout and automatic reconnect with growing delay; spot validation; spots_backlog replay for a reloaded page; heardAt ages.
30. Configure: first-run welcome, Save and Close / Cancel, validated saved settings, PC time zone default, source form validation, Restore default sources.
31. HRD dupe check: default-path handling, validation, queued checks, plain driver messages; panel "As set in Configure" window and spot-mode mapping. QRZ: portable-call lookups, strict credential saving.
32. Launcher with checks, wait-for-server, log files and README.txt for non-technical users.

## Active Nets

Tab ID: `nets`. Label: `Active Nets`. Participates in custom tab ordering.

**Sources:**
- **NetLogger** (`https://www.netlogger.org/` with `https://netlogger.org/` fallback): scrapes HTML table of currently active nets. Confidence 1.00 (ACTIVE). Polls every 15 minutes.
- **NetFinder** (`https://netfinder.radio/`): scrapes scheduled nets. Confidence 0.80 (HAPPENING_NOW) / 0.75 (UPCOMING and SCHEDULED). Polls every 15 minutes. Only real schedule tables are read (`parseNetFinderHtml`): a table whose header row has a name/net column, a start/time column and a frequency column — other tables on the page ("Recently Added" and the like) are skipped. A row with neither a readable start time nor a frequency is counted as unreadable (`nets.unreadable`, shown as Rejected in Source Health), not listed.

Both: after a failed fetch the next try is at 1, 2, 5, 10 minutes (`nextFetchDelay`), then the normal interval. **Zero nets parsed is a failure**, not "no nets" ("No nets could be read from the page (page layout not recognized). Showing the last list that loaded." — `NET_LAYOUT_UNKNOWN_MSG`): the cache is kept.

**Stale handling.** On failure the cached nets **keep their own status** and get `stale: true` (NetLogger confidence 0.60; NetFinder −0.10, floor 0.50; a NetFinder net's next start (`startMs`) is recomputed from its day/time text and its status from that, so a stale list still moves on with the clock). Source health (`netSourceHealth`) is `OK`, `LOADING` (first fetch not done), `STALE` (an earlier list is still shown), `FAILED` (nothing has ever loaded) or `DISABLED`, with a plain error text. The browser lists stale nets in their normal sections with an amber STALE marker, shows one line saying the list is the last copy that loaded and why, and Source Health says STALE vs FAILED with the reason. The server sends `nets_refresh` to every new browser even when there are no nets, so a FAILED/STALE health is always visible.

**Config file:** `nets-config.json` — settings + favorites array. Gitignored.

**Net status values:** `ACTIVE`, `HAPPENING_NOW`, `UPCOMING`, `SCHEDULED`, `FAVORITE`, `UNKNOWN` (plus the `stale` flag; `STALE` as a status is only read from an older server's data).

**NetFinder schedule** (`netFinderStartMs`, `netStatusAt`): NetFinder writes a start as "19:30 UTC Monday" (a daily net: "19:30 UTC"; a full ISO date-time with `Z` is also read). The server works out the start of the occurrence running now or next (`startMs`, epoch ms; a net is assumed to last `NET_ASSUMED_LENGTH_MS` = 1 h) and sets the status: **HAPPENING_NOW** when it starts within `NET_STARTING_SOON_MS` (5 min) or began less than an hour ago; **UPCOMING** when it starts within `NET_UPCOMING_WINDOW_MS` (4 h); otherwise **SCHEDULED**. A time the parser cannot read is SCHEDULED — never "on the air".

**Listing frequencies** (`parseFreqKhz`): the frequency is found inside the listing text ("W3QV Repeater 147.030 MHz", "7,204 kHz"): a thousands comma is removed, a number followed by MHz/kHz is preferred and its unit honoured, else the first stand-alone number. Without a unit, a number under `NET_FREQ_MHZ_BELOW` (1000) is MHz (3.961, 443.325), otherwise kHz (3930) — no net runs below 1000 kHz. The server sends `frequencyKhz`; the browser's Freq column and Copy Freq show it as "3.970 MHz" (`netFreqDisplay`), and the detail popup adds a "Listed as" row when the listing's own text says more than the number.

**Band and location text:** a listing's band name is turned into the app's band ("2 Meters" → 2m, "70 cm" → 70cm, `netBandName`; anything else is kept as written, e.g. "Internet"), and the band is taken from the frequency when there is one (`netBand`). NetLogger's own server names ("NETLOGGER", "NETLOGGER3") are not a location and are blanked (`netLocation`); an empty Location shows "—".

**Section layout:** four sections, in order **Active Now**, **Coming Soon and Scheduled**, **Favorites**, **Source Health**. Active Now combines `ACTIVE` and `HAPPENING_NOW` nets (ACTIVE sorted first); both show an identical green "ACTIVE" badge — `nets-status-happening` uses the same background/color as `nets-status-active`. Coming Soon and Scheduled lists UPCOMING first, then SCHEDULED, each by next start (`startMs`). Sections with no matching nets are hidden entirely — no empty table headers. With nothing to show the tab says why ("No nets match the filters. Press Clear to see all N.", "The net lists could not be loaded — see Source Health below for the reason.", or "No nets are listed right now. Use + Add Favorite Net…"). The Status filter has All / Active Now / Coming Soon (UPCOMING and SCHEDULED) / Favorites / Stale; the Band, Mode and Search filters also apply to the Favorites section.

**Merge rule:** same-name (+freq within 2 kHz) nets from different sources are merged; NetLogger wins for status/subscribers/elapsed.

**Favorites:** a net is a favorite when its name matches a saved favorite — the full name, ignoring case, spaces and punctuation (never a prefix: a favorite named "Net" must not star unrelated nets) — and, when both give a frequency, the two are within `NET_FAVORITE_FREQ_TOLERANCE_KHZ` (5 kHz). **+ Add Favorite Net** is in the filter bar (always visible, also on a fresh install) and opens one small in-page form (`#netFavForm`): name required, frequency / band / mode / schedule / notes optional, limits 200 characters as on the server (`maxlength`, and Save refuses a longer field with a plain sentence, `NET_FAV_FIELD_MAX`), plain validation (frequency must be a number such as "3.970 MHz" or "7204 kHz"; band is filled from the frequency when blank); Save / Cancel, and Escape or a click outside cancels — nothing is saved until Save succeeds. The same form edits a favorite. Stored as array in `nets-config.json`; backend persists via POST `/api/nets/favorites` (up to `NET_FAVORITES_MAX` = 200). Favorites shown in Favorites section even when not spotted by NetLogger/NetFinder.

**Detail popup:** Clicking net name or row shows popup with all fields + Search Spots, Copy Freq ("Copied" shows on the button), Favorite toggle, Open Website buttons. The "Opened By" text (e.g. "KN6TCI-BRIAN - v3.1.7W") looks up only its leading callsign (`leadingCallsign`).

**Search Spots action:** filters `spots[]` for frequency within `NET_SPOT_KHZ` (3 kHz) of the net — kHz from the server's `frequencyKhz`, or parsed from a favorite's typed text (`netFreqKhz`; without a unit, under 1000 is MHz) — or a comment containing the first 6 characters of the net name (name matches need at least 4 characters); results are the normal Search rows; switches to the Search tab.

**Parsers are HTML scrapers** — if site layouts change, parser may return 0 nets. Console tab shows `[nets]` log lines for diagnosis.

## News Tab

Tab ID: `news`. Label: `News`. Participates in custom tab ordering. Not tied to Connect: the backend fetches the feeds once the server is listening and every 15 minutes (`NEWS_POLL_MS` — as fast as is polite for blog feeds; do not go lower), and sends the cached list to new WS clients.

**Sources** (`NEWS_FEEDS` in server.js — add a feed there, nothing else is needed):

| Role | Source | Feed |
|---|---|---|
| primary | AmateurRadio.com | `https://www.amateurradio.com/feed/` |
| primary | ARRL News | `https://www.arrl.org/news/rss` |
| primary | DX-World | `https://www.dx-world.net/feed/` |
| secondary | Amateur Radio Newsline (hourly) | `https://www.arnewsline.org/?format=rss` |
| secondary | RSGB (UK) | `https://rsgb.org/main/feed/` |
| secondary | OnAllBands | `https://www.onallbands.com/feed/` |
| secondary | QRPer | `https://qrper.com/feed/` |
| secondary | KB6NU | `https://www.kb6nu.com/feed/` |
| secondary | AMSAT (hourly) | `https://www.amsat.org/feed/` |
| secondary | The SWLing Post | `https://swling.com/blog/feed/` |

**Choosing sources** (all checked 2026-12-29): a feed is added only when it answers Spot On's own client name, is RSS 2.0 with dated items, and its site's robots.txt leaves the feed open to ordinary programs. Left out on purpose: the QRZ news forum (answers 403 to programs — never disguise the client to get round a refusal), DXNews (no answer), Hackaday's ham tag (a few posts a year), daily.hamweekly.com (Atom, and it only repeats other sites). Newsline's and QRPer's robots.txt shut out named AI-training crawlers; Spot On is a feed reader that shows a headline, a short excerpt and a link, and trains nothing — if either site objects, remove it. A feed with `everyMs` (the two weekly bulletins, large files) is fetched at most that often (`NEWS_SLOW_FEED_MS`, 1 h) unless its last fetch failed.

**Same headline twice.** AmateurRadio.com reprints other blogs. Articles are keyed by headline alone (`rankedNews`): from two sources the first to publish is kept; from one source the newest edition is kept.

Both are standard RSS 2.0 (WordPress) and share one reader, `parseNewsFeed()`. Only the headline, author, date, categories, comment count and a short plain-text excerpt (220 chars) are kept; the article is read on the publisher's site. Every headline is a link straight to the publisher (new browser tab, `safeUrl()`).

**Article kind** (`newsKind()`): everything is a `feature` unless it is recognizably routine — `show` (podcast / video episodes: "podcast", "episode", AmateurLogic, Ham College), `roundup` (Amateur Radio Weekly, "Radio Waves:"), `schedule` (broadcast schedules, "(Version N)" re-issues, category "Schedules and Frequencies"), `note` (holiday greetings).

**Ranking** (`scoreNewsArticle()`, all weights are named `NEWS_*` constants):

| Part | Points |
|---|---|
| Kind | feature 40, roundup 15, show 10, schedule 5, note 0 |
| Source | primary 30, secondary 10 |
| Ham radio topics | 5 per topic named in the headline, 2 if only in categories/excerpt, max 20 (`NEWS_TOPIC_RES`) |
| Reader comments | 1 each, max 10 (only feeds that publish a count) |
| Age | −4 per day, at most −40; articles older than 30 days are dropped |

Scores are recomputed every time the list is sent, so age is always current. Each article carries `why`, the plain-text breakdown, shown as the tooltip on its score — the ranking is never a black box. A re-issued post ("… (Version 2.0)") replaces its earlier editions.

**Tab UI:** filter bar (Source, Search, New stories only, Clear, Refresh — manual refresh throttled to one per 60 s) → **Top News** (the 8 best-ranked features, with excerpt; at most `NEWS_TOP_PER_SOURCE` = 3 from one source unless the Source filter picks one, so a busy site cannot fill it) → **More Stories, Podcasts and Roundups** (everything else, best first, compact) → one status line per source.

**New since you last looked.** The browser remembers the stories already shown on the News tab as short codes (`newsCode`, a hash of the article id) in `dxspots_news_seen` (at most `NEWS_SEEN_MAX`; loader `loadNewsSeen`). A story not in that list is new (`newsIsNew`). Before the tab has ever been opened there is no list, and only stories published in the last 24 hours count. The News tab button carries the count of new stories (`#newsTabCount`, `updateNewsTabCount`; the count's room is always reserved so the tabs never shift when it appears). Opening the tab marks those stories **NEW**, clears the count and saves them as seen (`noteNewsSeen`); the marks stay until the tab is opened again (`openNewsTab`), and stories that arrive while the tab is on screen are marked too. Not carried to a new install (it is not in the installer's `SHARED_SETTINGS`).

**New stories only** (`#newsNewOnly`, saved as `dxspots_news_new_only` = `1`, loader `loadNewsNewOnly`; off by default and on a new install): lists only the stories carrying the NEW mark. With none it says "No new stories since you last looked. Untick "New stories only" to see all N." — never a blank tab. **Clear** unticks it.

**Honest state:** a feed that fails keeps its last good copy and is flagged in red on its source line (`STALE`; `FAILED` when it never loaded) with the reason. A page that is not a readable feed is a failure, not an empty list.

**Counts:** each feed's `health[].items` is the number of its articles in the list actually sent (after the 30-day cut-off and the re-issue collapse), so the source line agrees with what is listed; `health[].itemsRead` is how many articles the feed itself carried. A feed that failed is retried at 1, 2, 5, 10 minutes, then every 15 minutes.

- WS message `news_refresh` `{ articles, lastRefresh, health }`, `health` = `[{ key, name, role, status, lastRefresh, items, itemsRead, error }]`
- `POST /api/news/refresh` — `{ status: 'refreshing' }` or 429 (friendly throttle sentence)

## Contests Tab

Tab ID: `contests`. Label: `Contests`. Participates in custom tab ordering. Not tied to Connect: fetched once the server is listening and every 6 hours (`CONTEST_POLL_MS`); a failed fetch is retried at 1, 2, 5, 10 minutes and then waits the normal interval again (never faster — the site asks not to be loaded unnecessarily); cached list sent to new WS clients.

**Source: WA7BNM Contest Calendar**, its calendar-file (ICS) feed `https://www.contestcalendar.com/weeklycontcustom.php` (the iCal icon on the site's 8-day page). It covers the current 8-day contest week.

**Terms of use — read before changing anything here** (`https://www.contestcalendar.com/terms.php`, revision 2025-03-07):
* The ICS feed may be loaded into a calendar application for personal use. That is the only thing this app fetches.
* Automated access to the site's web pages is prohibited. **Never scrape the per-contest detail pages** (for example to pull out the sponsor's rules address) and never fetch other calendar pages. Direct data access (XML/JSON) needs a written agreement with the site owner.
* Links into the site must be labeled "WA7BNM Contest Calendar" — the Rules column header and the source line do this; keep them.

**Rules link:** each contest's Rules link opens that contest's page on WA7BNM Contest Calendar (the `URL` field of its calendar entry), which shows the rules summary and the sponsor's full-rules link. Only `https://www.contestcalendar.com/` addresses are accepted; anything else falls back to the site's home page.

**Parsing** (`parseContestCalendar()`): unfold continuation lines, one contest per `VEVENT`. `DTSTART`/`DTEND` must be UTC stamps (`YYYYMMDDTHHMMSSZ`) — an entry without them is counted unreadable, never guessed. Hashtags in `DESCRIPTION` give modes (`#cw #ssb #dig #rtty`), bands (`#hf #vhf`) and `#wkly` (weekly mini-contest). The mode tags are incomplete (some contests list none), so the tab shows "—" and does **not** offer a mode filter that would wrongly hide contests. Tags `#qrp` and `#sb` are not shown: their meaning is not documented.

**Contest object:** `{ id, name, start, end, modes[], bands[], weekly, url }` — `start`/`end` are UTC epoch ms.

**Tab UI:** filter bar (Hide weekly mini-contests, Search, Clear) → **On Now** (soonest to end first, with time left) → **Coming Up This Week** (soonest first, with countdown) → **Ended This Week** (collapsed) → source line. Times are shown in UTC; hovering a time shows the PC's local time. Countdowns and durations are written in words (`contestSpanText`): "Starts in 1 day 5 hours", "On now — 3 hours 10 minutes left", "Ended". Grouping and countdowns are computed in the browser against the clock and refresh every minute.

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

**Tab UI:** filter bar (My talkgroups only, Search, Clear, Add talkgroup by number) → **My Talkgroups** (starred, always listed) → **Talking Now** → **Busiest Talkgroups — Last 15 Minutes** → source line. Callsigns are clickable for QRZ / dupe check; stations with no registered callsign show as "ID nnnnnnn". Starred talkgroups are saved in the browser (localStorage `dxspots_dmr_favs`, max 100). All three tables have sortable columns (`data-dcol`, `dmrSortStates`, shared `makeSortHandler`; the headers read "Talkgroup Name" and "Last Heard Station"): click cycles ascending → descending → built-in order. Built-in order: My Talkgroups on air first then talk time; Talking Now longest first; Busiest by talk time in the last 15 minutes, ties by number of transmissions. The lists redraw every 3 s; a redraw is held while the mouse button is down so a click always lands on the row that was pressed.

**Search All** includes DMR: `GET /api/dmr/search?q=` returns stations heard on registered talkgroups in the last 15 minutes (talking now or finished), matched on callsign, name, talkgroup number or talkgroup name — one row per station and talkgroup, max 200. The browser adds them to the Search tab when the answer arrives. The stream only runs while the DMR tab is in use, so when it is closed the Search tab says DMR was not searched (`#searchDmrNote`) rather than showing an empty result as if nobody was heard.

- Browser → server WS message `dmr_watch` `{ on, favorites[] }` (sent on tab switches, favorite changes and reconnect)
- Server → browser WS message `dmr_refresh` `{ talking, talkingTotal, talkgroups, activeTalkgroups, transmissions, health, network, listenUrl, windowMinutes }`

## SKCC Tab

Tab ID: `skcc`. Label: `SKCC`. Participates in custom tab ordering. The Straight Key Century Club is a CW club; the tab shows its members on the air, the January K3Y event and the club's recurring events.

**Source: the SKCC member roster**, `SKCC_ROSTER_URL` (`https://www.skccgroup.com/membership_data/skccdata.txt`). One member per line, fields separated by `|`, first line naming the columns (`SKCCNR|CALL|NAME|QTH|SPC|…`). Fetched once the server is listening and once a day (`SKCC_ROSTER_POLL_MS`; a failed fetch is retried at 1, 2, 5, 10 minutes), not tied to Connect. Its own parser: `parseSkccRoster()`.

**Limits — read before changing anything here:**
* The club's privacy policy says the public roster "can be freely downloaded" and that this supports spotting tools. That one file is the only thing fetched.
* The site's robots.txt closes addresses containing `?`, `/search/` and `/cgi-bin/` to programs. So **never fetch** the K3Y operator schedule export (`slot_list.php?format=txt`), `/search/skcclist.txt` or the event calendar (`/cgi-bin/calendar.pl`, which also answers 403). The tab links to the K3Y page instead.
* The Sked page (`sked.skccgroup.com`) is a chat site owned by its author, with no published feed. Spot On only opens it in the browser (**Open SKCC Sked page**). Never read it from the server.
* The site refuses a bare `Mozilla/5.0` client name (403); it answers Spot On's own `HTTP_USER_AGENT`. Do not disguise the client to get around a refusal.

**Roster rules** (`parseSkccRoster`): the header must name `SKCCNR`, `CALL`, `NAME`, `SPC`; the number must look like `1234`, `1234C`, `1234T` or `1234S` (the letter is the award level: Centurion, Tribune, Senator); the call must pass `CALLSIGN_RE`. Calls the roster marks `/SK` or `/EX` are skipped — that callsign may belong to someone else now. Fewer than `SKCC_ROSTER_MIN_MEMBERS` (1000) readable members is a failure, not a small club: the last good roster stays in use (`STALE`; `FAILED` when none ever loaded).

**The roster stays on the server** (31,000 members). `skccMemberFor(call, mode)` finds the member for a spot — **CW spots only** (a member on FT8 or voice is not SKCC activity), a portable call (`W1AW/4`, `VE3/W1AW`) is matched on its member part, `K3Y/…` is never a member. Every `spot` message, every backlog spot (`publicSpotOf`) and every `rbn_spot` carries `skcc: { nr, name, spc }` when the station is a member (absent otherwise). Spots that arrived before the roster loaded are not marked.

**In the browser:**
* A small **SKCC** mark by the callsign in Live Spots and RBN (`skccBadge`; number, level, name and state in its tooltip — the mark stays short so it fits the callsign column).
* **Members On The Air** (`skccAirRows`): members in Live Spots and RBN heard in the last `SKCC_HEARD_MS` (30 min), one row per member and band (the latest report, "+N more" reports). Filters: Band, Level (Centurion and higher / Tribune and higher / Senator), Search. Sortable columns (`data-dcol`, `skccSortStates`, shared `makeSortHandler`); built-in order is newest first. The cluster reports few members; the empty text points to the RBN CW feed.
* **K3Y Straight Key Month** (January): 19 lights — `K3Y/0`–`K3Y/9`, `K3Y/KH6`, `K3Y/KL7`, `K3Y/KP4` and the six continents (AF AS EU NA OC SA) — with Basic (10) / Full (13) / Grand (19) sweep counts, and the spots of areas not yet worked. US areas are matched by callsign (`K3Y_CALL_RE`) in Live Spots and RBN. Stations outside the US use their own call and send "CQ SKM": in season a member's spot whose comment says SKM or K3Y is listed as area `DX`, and the user marks the continent (the roster has no continent). Worked marks are saved as `dxspots_k3y_worked` `{ year, areas }` and belong to one January — a new year's chart starts empty. The section shows by itself from December 25 through January (`k3ySeason`); otherwise the **Show K3Y chart** button shows it. The club's page gives the start (January 2 UTC); the end is taken as the last minute of January UTC.
* **SKCC Events** (`SKCC_EVENTS`, computed from the clock — nothing is fetched): K3Y (January 2–31), WES (second Saturday 1200 UTC to Sunday 2359 UTC), SKS (fourth Wednesday 0000–0200 UTC), SKSE (first Thursday, 2000–2200 UTC November–March, 1900–2100 UTC April–October). Rules are from the club's event pages (read 2026-12-29); each event name links to its page (`SKCC_EVENT_URLS`). An event that is on shows a banner; for SKS, which forbids spotting help, the banner is amber and says not to use the list, the RBN or the Sked page while taking part.
* Source line: member count and age, or NOT UPDATED with the reason.
* **SKCC website** in the filter bar opens the club's home page (`SKCC_SITE_URL`, sent as `siteUrl`) in the browser — the club has no single awards page to link to.

- WS message `skcc_status` `{ health: { status, lastRefresh, members, error }, siteName, siteUrl, skedUrl, k3yUrl, eventUrls }` — sent to every new browser and after each roster fetch.
- Not built: award progress from the HRD log (Centurion / Tribune / Senator counts), the K3Y operator schedule, other club events (SKSA, QSO Party, Slow Speed Saunter, Brag).

## Shortwave Tab

Tab ID: `swl`. Label: `Shortwave`. Participates in custom tab ordering. Not tied to Connect. It lists shortwave (and medium/long wave) broadcast stations: what is on the air now, on which frequency, in which language, aimed where.

**Source: the EiBi schedules** by Eike Bierwirth, `SWL_DATA_URL` (`http://www.eibispace.de/dx/`): the season's schedule `sked-<season>.csv` (about 490 KB, about 9,000 lines) and `README.TXT` (the code tables). Both are ISO-8859-1, so they are read with `httpGet(..., SWL_ENCODING)` — reading them as UTF-8 breaks every accented station name.

**Terms — read before changing anything here** (README.TXT section A, read 2026-12-30): "All my frequency lists are free of cost, and any person is absolutely free to download, use, copy, or distribute these files or to use them within third-party software." The site has no robots.txt. It is one person's hobby site, so be a light user:
* Nothing is fetched until a browser first opens the Shortwave tab (`GET /api/swl` → `ensureSwlLoading`). After that the schedule and the code file are fetched once a day (`SWL_POLL_MS`) while the server runs; a failed fetch is retried at 1, 2, 5, 10 minutes like every background fetch. Do not fetch at startup and do not fetch more often.
* The source line under the table names EiBi and links to the site. Keep it.
* The schedule lists stations, times, languages and target areas. It does not list programme titles; no free source of those was found.

**Season** (`swlSeason`): `a` (summer) from the last Sunday of March to the last Sunday of October, 0100 UTC; `b` (winter) the rest; January to March belongs to the `b` season of the year before (`sked-b26.csv` = winter 2026/27). When the new season's file is not published yet (404) the season before is fetched instead (`fetchSwlSchedule`).

**Schedule parser** (`parseSwlSchedule`, its own format): first line must start `kHz:`; every other line is eleven entries separated by `;` — kHz; `HHMM-HHMM` UTC; days; ITU country; station; language code; target-area code; transmitter-site code; persistence code; start date; stop date. Kept out: persistence 8 (inactive), 4 in a summer file / 5 in a winter file (the other season's times), 90 and up (utility), languages `-HF`, `-TY`, `-EC` (aircraft data, teletype, empty carriers), and days `alt` / `harm` / `imod` (spare frequencies and spurious signals). A line that cannot be read is counted (Console); fewer than `SWL_MIN_ROWS` readable lines is a failure and the last good schedule stays (`STALE`; `FAILED` when none ever loaded).
* **Days** (`parseSwlDays`): empty = daily; `Mo-Fr` (a range may run through Sunday, `We-Mo`); `SaSu`, `Tu,Th`; digits `1245` (1 = Monday); `24Dec` = that date only; anything else (`irr`, `tent`, `1.Sa`, `Last7`, `Ram`…) becomes a plain note and the row is marked `unsure` — it is listed every day with the note, because the entry does not say which days.
* **Dates** (`swlDate`): `1712` = 17 December, sent as `MMDD`. A line with both a start and a stop date is only listed between them. A date in brackets (`[0625]`, "last heard") is not a date.
* Each row goes to the browser as an array: `[kHz, startMin, endMin, dayMask, note, onlyDate, fromDate, toDate, country, station, language, target, site, unsure]` (`dayMask` bit 0 = Monday; `0000-2400` is start = end = 0).

**Code names** (`parseSwlCodes`): README.TXT's "I) Language codes." and "II) Country codes." sections give `{ languages, countries }`, and its "IV) Transmitter site codes." section gives `sites`: `{ AFG: { k: [34.53, 69.33] } }` — per country, each site code (or `''` for the country's main site) with its latitude and longitude (`SWL_SITE_COORD_RE` reads `34N32-69E20` and `38N48'39"-76W52'01"`; a site with no position is left out). Not fatal: if the file cannot be loaded or read the tab shows the bare codes and the source line says so (`health.codesError`).

**Transmitter power: the HFCC public schedule**, `SWL_POWER_DATA_URL` (`https://new.hfcc.org/data/` + `b26/b26allx2.zip`, about 160 KB). The HFCC is where the international broadcasters co-ordinate frequencies; its season file gives, per broadcast, the power in kW, the antenna's bearing and code, and the transmitter site. EiBi has none of this, and station web sites do not publish it in a form a program can read.
* **Terms:** the page is titled "Public Data Files"; no terms of use and no robots.txt were found (read 2026-12-30). Be a light user: the zip is fetched right after the EiBi files (so: only once the tab has been opened, then once a day). Its failure never triggers the retry steps — it is tried again with the next daily load. `www.hfcc.org` did not answer; `new.hfcc.org` is the working address.
* **Zip** (`unzipFiles`): a small reader on Node's `zlib` (no added package) — the archive's own list of contents, stored and deflated files only, `ZIP_MAX_ENTRIES` / `ZIP_MAX_ENTRY_BYTES` limits. The zip is fetched through `httpGet` with `latin1` (which keeps the bytes whole).
* **Schedule parser** (`parseHfccSchedule`, its own format): fixed-width columns whose positions are read from the file's own heading (the `;FREQ STRT STOP …` line and the ruler of dashes and `+` under it). Read: FREQ, STRT, STOP, LOC, POWR, AZIMUTH, ANT, FDATE, TDATE (`ddmmyy`; only broadcasts valid today are kept). An antenna code in `SWL_POWER_ALLROUND_ANT` (the HQ / HX / VM kinds in the zip's antenna.txt) means an all-round antenna: bearing −1. `site.txt` (`parseHfccSites`) gives each LOC code's name and position. Fewer than `SWL_POWER_MIN_ROWS` readable lines is a failure. Rows go to the browser as `[kHz, startMin, endMin, kW, bearing, siteName, lat, lon]`.
* **Not fatal:** without it the tab shows "—" for power, rates every station as a typical one and says so in the source line (`health.powerError`).
* **Matching** (browser, `swlPowerFor`): a broadcast gets the power entry on the same frequency with the most shared air time (`swlOverlap`), and — when both positions are known — only one whose site is within `SWL_POWER_SITE_KM` of the EiBi transmitter, so two stations sharing a frequency are not mixed up. Days of the week are not compared. About half of the shortwave broadcasts get a power (2,958 of 5,643 on 2026-12-30); stations outside the HFCC (Sound of Hope, most of Cuba, North Korea, domestic and hobby stations, everything on medium and long wave) show "—".

**Station links** (`swlStationLink`): every station name is a link (new browser tab). `SWL_STATION_SITES` lists the stations whose own web site was opened and checked (the date is in the code); every other station gets a web search for its name (`SWL_SEARCH_URL`). The link's tooltip says which of the two it is. Add a site to the list only after opening it and seeing it is that station's. These are only opened in the browser, never fetched.

**In the browser** (`loadSwl`, `swlBuild`, `renderSwlTab`): the whole schedule is fetched from `/api/swl` the first time the tab is opened and again whenever the server announces a new load (WS `swl_status`). What is on the air is worked out from the PC's clock in UTC (`swlState`: handles broadcasts that run past midnight, all-day entries, day-of-week and date limits) and redrawn every minute.
* **Filter bar — two rows** (`.swl-row`; each label is kept with its list by `.swl-field`, and the lists have fixed widths so row one fits at 1280 px and nothing moves when a list is refilled).
  * **Row one, what to list:** Show (`#swlFilterWhen`: On the air now — the default / Now and the next hour / Now and the next 4, 8, 12, 16, 20, 24 hours / Today, the whole UTC day including what has ended; the value is `now`, minutes ahead, or `all`), Band, Language (the last choice is remembered as `dxspots_swl_lang`, loader `loadSwlLang`), Beamed to (with "North America (any part)", `SWL_NORTH_AMERICA`), Station, Search (station, country, language, kHz).
  * **Row two, two outlined groups** (`.filter-group` with a `.filter-group-title`), then Clear and the count. **Chance of hearing:** `#swlFilterStars` (Any number of stars — the default — / More than ½ star … More than 4½ stars; lists only broadcasts rated higher than that) and **Hide stations with no stars** (`#swlHideUnrated`, unticked by default: hides broadcasts rated 0, or not rated because the transmitter's position is not known). With no Home Grid nothing is rated, so both are greyed out and ignored rather than hiding the whole list. **Kind of station:** `#swlKind`, one list — Broadcast stations only (`bc`, the default) / Broadcast and utility stations (`all`) / under "Utility stations only" one of the five kinds (see Utility kinds below).
  * **Remembered:** the language (`dxspots_swl_lang`) and, together as `dxspots_swl_filters` `{ when, band, target, stars, kind, unrated }`, every other choice except Station and Search (`loadSwlFilters`, `applySwlFilters`, `saveSwlFilters`; a saved value a list does not offer is skipped; Beamed to is applied once the schedule has filled its list). **Clear** puts everything on both rows back and removes both saved names. Both names are in the installer's `SHARED_SETTINGS`, so a new install starts with the builder's Shortwave choices.
* **Looking ahead** (`swlState(b, now, aheadMin)`): "Now and the next N hours" lists what is on the air plus what starts within N hours, including starts after midnight UTC (`aheadMin` is how far past midnight a start still counts; Today uses `SWL_SOON_MIN`).
* **Station list** (`#swlFilterStation`, `swlStationChoice`): the stations left by every other filter (time, band, language, target, search, stars, kind), alphabetical, each with its number of listed broadcasts, headed "All stations (N)". So a choice never empties the table. It is rebuilt only when its contents change and never while it is the control in use (a rebuild would close it under the pointer). When another filter is changed and no longer leaves the chosen station, the choice goes back to All stations (`swlOtherFilterChanged`) — a station picked earlier must not linger in a list it does not belong to. When its broadcasts simply end (the minute redraw) the choice stays, shown with (0), and the table says no broadcasts match. Not remembered.
* **Utility stations** (`swlNearBroadcastBand`, `SWL_BROADCAST_SHARE`): the schedule also lists coast stations, weather fax, aircraft weather and numbers stations and does not mark them. A station is treated as a broadcaster when at least half of its listed frequencies are in a broadcast band (from 41 m up also within `SWL_BAND_MARGIN_KHZ` of one — some broadcasters sit just outside), or it sends time signals or music; every other station is hidden while Kind of station is "Broadcast stations only". It is a best guess and a few get through either way.
* **Utility kinds** (`swlUtilityKind`, `SWL_UTILITY_KINDS`): each utility station is put in one of five kinds — ships and coast stations (`sea`), aircraft stations (`air`), weather fax and data (`weather`), numbers and mystery stations (`numbers`), pirates, beacons and others (`other`). The schedule does not say, so it goes by the station's name first (the `SWL_KIND_*_RE` lists, in the order other, numbers, weather, sea, air) and otherwise by where at least `SWL_KIND_SHARE` of its frequencies are: the aircraft bands (`SWL_AIR_KHZ`) or the ship bands (`SWL_SEA_KHZ`); anything left is `other`. Worked out once per station when the schedule is loaded (`b.kind`, empty for a broadcaster). The Kind of station list offers each kind on its own; Clear puts it back to broadcast stations only. A utility station's kind is also in its name's tooltip. Like the utility test itself this is a best guess — a few stations land in the wrong kind.
* **Bands** (`SWL_BANDS`, `swlBand`): the international broadcast bands 120 m to 11 m, "MW/LW" for the long and medium wave broadcast ranges, "—" outside them.
* **Table** (sortable, `data-wcol`): Freq (kHz), Band, Time (UTC; the tooltip gives the PC's local time), Status ("On now — 25 min left", "Starts in 12 min", "Earlier today"), Chance (the stars, below), Station (a link, see Station links), Power ("250 kW" or "—"; the tooltip gives the site name and antenna direction, `swlPowerTip`), Country, Language, Beamed To (`swlTargetName`), Transmitter (the relay's country when it is not the home country), Days. Built-in order is by frequency. At most `SWL_MAX_ROWS` rows are drawn; the source line says when the list was cut. Below 1000 px the Band, Transmitter and Days columns are hidden (class `swl-wide`) so the station name stays readable.
* **Honest state:** "Loading the shortwave schedule…" until the first answer; a failed load says why and that Spot On keeps trying; the source line shows NOT UPDATED with the reason for a stale or failed schedule, and always says the listing is a schedule, not a promise.

### Chance of hearing (the stars)

Five stars shown in halves = a score from 0 to 10 (`swlChance`, `swlStarsHtml`): how likely the broadcast is to be heard at the Home Grid with an ordinary receiver. It is rated for now while the broadcast is on the air, otherwise for the moment it starts. **It is a rule of thumb, not a propagation program** — keep the wording honest ("estimate"), and keep the tooltip, which lists in plain sentences what each score was built from. With no Home Grid the column shows "—" and the source line asks for the grid; a transmitter whose position is not known gets "—" too.

What goes in (every number is a named `SWL_` constant):
* **Path:** distance from the transmitter site (`swlSiteOf`: the row's site code → that country's site, else its main site, else the middle of its sites) to the Home Grid, and the number of hops (`SWL_HOP_MAX_KM` each). Loss grows with distance (`SWL_REF_KM` scores `SWL_REF_SCORE`) and `SWL_HOP_LOSS_DB` per extra hop; `SWL_DB_PER_POINT` dB of loss costs one point.
* **Frequency against the MUF:** at each reflection point (the middle of each hop) the F2 critical frequency is taken from the sunspot number (`SWL_FO_DAY_MIN` + `SWL_FO_PER_SSN` × SSN by day, `SWL_FO_NIGHT_PART` of that at night, blended through dawn and dusk by the sun's height, `sunSine`) and multiplied by the hop's geometry factor (up to `SWL_M_MAX`). The lowest such MUF along the path counts: a frequency above it loses up to 60 dB.
* **Daytime absorption:** `SWL_ABSORB` ÷ (MHz + 0.5)² per sunlit hop, more with a high solar flux, doubled in an M-class flare and four times in an X-class one.
* **Geomagnetic storm:** Kp 5 or more costs 4 dB, 12 dB when a reflection point is beyond `SWL_HIGH_LAT` degrees; Kp 4 costs 4 dB on such a path.
* **Noise:** 8 dB below 3 MHz, 4 dB below 7 MHz.
* **Power:** a published power counts against a typical station of `SWL_TYPICAL_KW` (100 kW): 10 × log10(kW ÷ 100) dB, so 500 kW gains about a point and a half and 1 kW loses four. No published power = typical.
* **Beam with a published bearing** (`swlBeam`): the angle between the antenna's bearing and the direction to the listener — within 25° 1 dB (0 inside the target area), within 60° 4, within 120° 10, behind 8 — plus 3 dB when the listener is far beyond the target. An all-round antenna costs `SWL_ALLROUND_DB`. Without a bearing the target-area rule below is used.
* **Beam without one** (from the schedule's own advice): the Home Grid inside the target area (`SWL_TARGET_POINTS`: rough centre and radius; a country code uses the middle of that country's sites) = no loss; otherwise by the angle at the transmitter between the target and the listener — in line 1 dB, a little to one side 4, across 10, off the back 6 — plus 3 dB when the listener is far beyond the target; a home service (target is the transmitter's own country) 4 dB, 9 dB beyond 2000 km.
* **Medium and long wave** (below 1800 kHz) use a distance table instead: ground wave by day, sky wave at night, blended at dawn and dusk. Within `SWL_GROUND_KM` any station scores 9.
* **Solar numbers** come from the Propagation Bar (`swlSolar`); when they are missing average conditions (`SWL_AVERAGE_SOLAR`) are assumed and the tooltip says so.
* **Not in it:** the power of stations the HFCC does not list (treated as typical, so a low-power one is rated too high), antenna gain, the listener's antenna and local noise, sporadic-E, long-path, seasonal and latitude differences in the ionosphere, and interference from other stations on the frequency.

The Chance header's first click puts the best first.

- `GET /api/swl` → `{ health: { status, lastRefresh, rows, season, error, codesError, powerRows, powerError }, siteName, siteUrl, languages, countries, sites, rows, power: { siteName, siteUrl, rows } }` (waits for the first load).
- WS `swl_status` `{ health }` after every load — not sent to a newly connected browser (the tab asks when it is opened).
- Not built: programme titles, Search All over the schedule, a "tune the radio" action, transmitter site names.

## Lesson Bar

"Every day's a school day" is Spot On's motto (`SCHOOL_MOTTO`): the program should always be teaching its user something small. Keep the wording exactly.

* **The bar** (`#schoolBar`, `renderSchoolBar`): a thin row at the very bottom of the window, on every tab — the motto, a lesson's title, and its text cut with an ellipsis where the window is narrow. It is the last item in the page's column, so it takes its height from the tab area and never moves anything above it.
* **A new lesson at every tab change** (`schoolAdvance`, called by `switchTab` when the tab really changes, and once when the page opens). Lessons are picked at random but dealt like a shuffled pack (`schoolDeal`): every lesson is shown once before any comes round again, and a new pack never starts with the lesson just shown. The bar's height and width never change, so a new lesson moves nothing.
* **The card** (`#schoolCard`, `showSchoolCard`): a click on the bar opens the lesson in full, with **Previous** (back along the lessons already shown, `schoolTrail`, up to `SCHOOL_TRAIL_MAX`) and **Another one**. It closes with ✕, Escape (it is first in the Escape order after the overlays), a click anywhere else, or a second click on the bar.
* **The lessons** (`SCHOOL_LESSONS`, `[title, text]`): a fixed list in index.html — nothing is fetched, nothing is saved, so each start of Spot On shuffles afresh.
* **Writing lessons:** one idea each, a title and two or three plain sentences (about 220 characters at most), true and checkable, friendly to a newcomer without talking down to an old hand. Where it fits, tie the lesson to something on screen (the solar numbers, the band strip, a tab). Do not use the term for an operator who has died, or its prosign.

## Help Pages

The **Help** button in the header (`#btnHelp`) opens a small menu (`#helpMenu`): the three guides (each opens in a new browser tab), the line "You are running Spot On <version>", and **Check for updates…** (see Version and Updates below). The menu closes on a choice, a click elsewhere, Escape or a window resize. The guides are plain static pages in `public/help/`, so the installer ships them with `public`. They are for a non-technical older user — keep the wording plain and keep them in step with the program and with README.txt.

* `index.html` — the three guides. `quickstart.html` — six steps from install to spots. `manual.html` — every tab, Configure, QRZ, dupe checking, trouble, privacy and credits (numbered sections with `id`s; the Quick Start links to `#trouble`). `quickref.html` — the Quick Reference Sheet, which must print on **one** landscape page (`@page sheet`, four columns); after changing it, print it to PDF and count the pages.
* `help.css` — one stylesheet: dark like the program on screen (same text colors, 14 px smallest), black on white when printed (`@media print`; the navigation and Print button are hidden).
* `img/*.png` — screenshots at 1280×720 taken from a scratch copy with the callsign `W1AW` and grid `FN31` (never the owner's own callsign, grid, QRZ data or logbook), the telnet sources switched off. Spot comments are whatever people typed: look at every picture before keeping it and retake or crop one that shows something rude. `overview.png` carries the numbered marks the manual's table explains.
* **When the program changes** (a new tab, a renamed button, a new filter): update the manual and the reference sheet, and retake the pictures that no longer match.
* The pages are served by the same hidden server, which stops 15 seconds after the last Spot On tab closes; the help home page says to keep Spot On open while reading.

## Version and Updates

* **Version.** `APP_VERSION` is read from package.json at start (`readAppVersion`; unreadable = `''`, logged, never fatal). `GET /api/version` answers `{ version }`; the Help menu shows it ("version not known" when empty or the request fails).
* **Check for updates** is only ever started by the user (Help → Check for updates…) — never at startup, never on a timer. README.txt's and the manual's privacy lists say so; keep them true.
* `GET /api/update-check` asks the releases list of Spot On's own project page (`UPDATE_RELEASE_API_URL`, GitHub's "latest release" JSON) through `httpGet` and answers `{ current, latest, newer, downloadUrl, fileName, pageUrl, notes }` (`parseLatestRelease`, `compareVersions`; `newer` is `null` when Spot On's own version is not known). A good answer is reused for `UPDATE_CACHE_MS` (the site allows 60 requests an hour without a login); a failed check is not cached and answers 502 with a plain sentence.
* **Only our own addresses reach the browser:** the installer must be an asset named like `SpotOn-Setup-1.8.0.exe` (`UPDATE_INSTALLER_RE`) and both it and the release page must start with `UPDATE_DOWNLOAD_PREFIX`; anything else is dropped. The release notes are cut to `UPDATE_NOTES_MAX_CHARS` and shown as plain text through `esc()`.
* **In the browser** (`checkForUpdate`, `#updateCard`): "You have the latest version", or "Spot On X is available. You are running version Y." with the release notes and the question "Do you want to download version X now?" — **Not now** / **Download X**. Download only hands the installer's address to the browser (a new tab; `downloadUpdate`) and then says where the file goes and how to run it. Spot On never downloads or runs an installer itself. With no installer in the release the button reads "Open the download page". Escape closes the card (first in the Escape order after the overlays, then the Help menu).
* **Publishing a release** therefore needs: a tag `vX.Y.Z` matching package.json, and the installer attached under its built name.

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
