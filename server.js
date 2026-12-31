'use strict';

const net    = require('net');
const tls    = require('tls');
const http   = require('http');
const https  = require('https');
const path   = require('path');
const fs     = require('fs');
const os     = require('os');
const crypto = require('crypto');
const zlib   = require('zlib');
const { execFile } = require('child_process');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

// --- Constants ---

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS  = 24 * HOUR_MS;

// Network. The dashboard is served to this PC only unless SPOTON_HOST says otherwise
// (set SPOTON_HOST=0.0.0.0 to reach it from other devices on the home network).
const DEFAULT_PORT = 3000;
const PORT = Number(process.env.SPOTON_PORT) || DEFAULT_PORT;
const HOST = process.env.SPOTON_HOST || '127.0.0.1';
const APP_ID = 'spot-on';                      // GET /api/ping answers { app: APP_ID, pid }

// Version and updates (Help menu). The newest published version is asked for only when the user
// presses "Check for updates" - never by itself.
const UPDATE_RELEASE_API_URL  = 'https://api.github.com/repos/jgiercyk/SpotOn/releases/latest';
const UPDATE_DOWNLOAD_PREFIX  = 'https://github.com/jgiercyk/SpotOn/releases/';   // the only addresses passed on to the browser
const UPDATE_INSTALLER_RE     = /^SpotOn-Setup-\d+(\.\d+)*\.exe$/;
const UPDATE_CACHE_MS         = 10 * 60 * 1000;   // a good answer is reused this long (the site allows 60 requests an hour)
const UPDATE_NOTES_MAX_CHARS  = 2000;
const VERSION_RE              = /^v?(\d+)\.(\d+)\.(\d+)$/;
const APP_VERSION = readAppVersion();
function readAppVersion() {
  try {
    const v = String(JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || '');
    if (VERSION_RE.test(v)) return v;
    console.error(`[version] package.json has no readable version ("${v}")`);
  } catch (e) {
    // Not fatal: Spot On runs without knowing its version; Help then says the version is not known
    console.error(`[version] package.json could not be read: ${e.message}`);
  }
  return '';
}
// -1, 0 or 1 as version a is older than, the same as or newer than b; null when either cannot be read
function compareVersions(a, b) {
  const pa = VERSION_RE.exec(String(a || '')), pb = VERSION_RE.exec(String(b || ''));
  if (!pa || !pb) return null;
  for (let i = 1; i <= 3; i++) { const d = Number(pa[i]) - Number(pb[i]); if (d) return d > 0 ? 1 : -1; }
  return 0;
}

// Saved settings. The browser's settings (sources, tab order, clock, worked lights, favorites)
// are kept in settings.json so they survive a cleared or different browser; the browser's own
// storage is only a working copy. default-settings.json (optional, shipped by the installer)
// seeds settings.json the first time. setup-answers.json is written by the installer's wizard
// (callsign, grid, QRZ login, HRD logbook), applied once at startup and then deleted.
const SETTINGS_FILE         = path.join(__dirname, 'settings.json');
const DEFAULT_SETTINGS_FILE = path.join(__dirname, 'default-settings.json');
const DEFAULT_DUPE_FILE     = path.join(__dirname, 'default-dupe-config.json');
const SETUP_ANSWERS_FILE    = path.join(__dirname, 'setup-answers.json');
const SETTINGS_KEY_RE       = /^dxspots_[a-z0-9_]{1,40}$/;   // the browser's storage names
const SETTINGS_MAX_BYTES    = 400 * 1024;                    // whole file; real use is a few KB
const SETUP_GRID_RE         = /^[A-R]{2}[0-9]{2}([A-X]{2})?$/i;
const SETTING_CALLSIGN      = 'dxspots_callsign';
const SETTING_HOME_CALL     = 'dxspots_home_call';
const SETTING_HOME_GRID     = 'dxspots_home_grid';

// Started by start-dxspots.vbs (it sets SPOTON_LAUNCHED=1): a server that no browser ever connects to
// within this time stops by itself, so a hidden server is never left running for nothing. Someone
// running `node server.js` by hand is not affected.
const LAUNCHED_BY_LAUNCHER       = process.env.SPOTON_LAUNCHED === '1';
const LAUNCH_NO_BROWSER_EXIT_MS  = 5 * 60 * 1000;

const DEDUP_WINDOW_MS = 2 * HOUR_MS;        // 2-hour dedup window covers full HTTP backlog
const DEDUP_PURGE_MS  = 5 * 60 * 1000;      // how often expired dedup entries are dropped

// Outbound HTTP limits (every fetch of a spot feed, calendar page or lookup API)
const HTTP_TIMEOUT_MS    = 15000;
const HTTP_MAX_REDIRECTS = 5;
const HTTP_MAX_BYTES     = 10 * 1024 * 1024;
const HTTP_USER_AGENT    = 'Mozilla/5.0 (compatible; DXSpots/1.0)';
const JSON_BODY_LIMIT    = '512kb';   // fits the largest allowed favorites list (200 x 6 fields x 200 chars)

// Telnet sources (DX cluster, RBN)
const LOGIN_PROMPT_WAIT_MS       = 3000;       // no login prompt by then: send the callsign anyway
const LOGIN_SETTLE_MS            = 1500;       // pause after sending the callsign before using the link
const CLUSTER_HISTORY_COMMAND    = 'sh/dx 100';
const RBN_IDLE_TIMEOUT_MS        = 30000;      // RBN is never silent this long while healthy
const RBN_SKIMMER_FIRST_QUERY_MS = 2000;
const RBN_SKIMMER_REQUERY_MS     = HOUR_MS;
const RBN_SKIMMER_REPLY_WAIT_MS  = 10000;
const TELNET_KEEPALIVE_MS        = 60000;      // TCP keepalive probes notice a link that died silently
const CLUSTER_IDLE_TIMEOUT_MS    = 10 * 60 * 1000;   // a cluster silent this long is treated as lost
const CLUSTER_FIRST_SPOT_WAIT_MS = 2 * 60 * 1000;    // logged in this long with no readable spot = not working
const TELNET_RECONNECT_MIN_MS    = 60000;      // clusters refuse a second login with the same call for a while
const TELNET_RECONNECT_MAX_MS    = 10 * 60 * 1000;
const TELNET_STABLE_LOGIN_MS     = 10 * 60 * 1000;   // a login that lasted this long resets the reconnect delay
const TELNET_MAX_BUFFER_CHARS    = 64 * 1024;  // text with no line end beyond this is dropped
const TELNET_LINE_MAX_CHARS      = 1000;       // longer lines are cut before they are shown or parsed

// Spot lines and values. A line longer than this (after collapsing runs of spaces) is not a spot.
const SPOT_LINE_MAX_CHARS     = 300;
const SPOT_FREQ_MIN_KHZ       = 100;
const SPOT_FREQ_MAX_KHZ       = 1300000;       // up to the 23 cm band
const SPOT_FUTURE_LEEWAY_MS   = 15 * 60 * 1000;   // a spotter's clock may run this far ahead of ours
const SPOTS_BACKLOG_MAX       = 1000;          // recent spots replayed to a browser that (re)connects
const BOOT_ID = crypto.randomUUID();           // this server start; sent with the backlog

// Background fetches (solar, news, contests, skimmer list, nets): after a FAILED fetch try again
// after these delays, then fall back to the normal interval. Never faster: sites ask not to be hammered.
const FETCH_RETRY_DELAYS_MS = [1, 2, 5, 10].map(min => min * 60 * 1000);

// Limits on source definitions accepted from the browser
const MAX_SOURCES               = 40;
const SOURCE_NAME_MAX_LENGTH    = 60;
const MIN_POLL_SECONDS          = 30;          // never hammer a site faster than this
const MAX_POLL_SECONDS          = 24 * 60 * 60;
const SPOT_DEFAULT_POLL_SECONDS = 60;
const SE_DEFAULT_POLL_SECONDS   = 6 * 60 * 60;
const SE_MAX_PAGES_LIMIT        = 20;
const SE_MANUAL_REFRESH_MIN_MS  = 60000;
const SE_HEARD_BROADCAST_MS     = 3000;        // Heard Today updates are batched this long
const SE_START_ONLY_MAX_AGE_MS  = 183 * DAY_MS; // a year-less start date older than this is next year's
const HOSTNAME_RE = /^[A-Za-z0-9]([A-Za-z0-9.\-]{0,251}[A-Za-z0-9])?$/;
const CALLSIGN_RE = /^[A-Z0-9][A-Z0-9\/\-]{1,19}$/;

// Lookup services
const QRZ_XML_URL       = 'https://xmldata.qrz.com/xml/current/';
const QRZ_AGENT         = 'dxspots-1.0';
const POTA_PARK_URL     = 'https://api.pota.app/park/';
const HAMQSL_SOLAR_URL  = 'https://www.hamqsl.com/solarxml.php';
const NETLOGGER_URLS    = ['https://www.netlogger.org/', 'https://netlogger.org/'];
const NETFINDER_URL     = 'https://netfinder.radio/';
const LOOKUP_CACHE_MAX_ENTRIES = 500;
const LOOKUP_CACHE_TTL_MS      = 12 * HOUR_MS;
const HRD_QUERY_TIMEOUT_MS     = 20000;
const HRD_QUEUE_MAX            = 20;           // dupe checks waiting their turn (one runs at a time)
const DUPE_CUSTOM_MIN          = 1;            // custom dupe window: whole number of hours/days/weeks
const DUPE_CUSTOM_MAX          = 3650;
const QRZ_TEST_MIN_MS          = 10000;        // Test Login at most this often

// Requests from the browser (security gate for /api and the WebSocket)
const WS_MAX_PAYLOAD_BYTES     = 64 * 1024;    // browser -> server messages are tiny
const THROTTLED_MESSAGE        = 'Refreshed a moment ago — please wait a minute.';
const NETS_MANUAL_REFRESH_MIN_MS     = 60000;
const SKIMMERS_MANUAL_REFRESH_MIN_MS = 60000;
const REFRESH_RETRY_GUARD_MS         = 10000;  // after a FAILED manual refresh, another is allowed this soon

// Active Nets
const NETFINDER_START_DELAY_MS = 5000;
const NET_FAVORITES_MAX        = 200;
const NET_FAVORITE_FIELD_MAX   = 200;
const NET_FAVORITE_FIELDS      = ['name', 'frequency', 'band', 'mode', 'schedule', 'notes'];
const NET_FAVORITE_FREQ_TOLERANCE_KHZ = 5;
const NET_STARTING_SOON_MS     = 5 * 60 * 1000;   // a net this close to its start counts as on the air
const NET_ASSUMED_LENGTH_MS    = HOUR_MS;         // a scheduled net is taken to run this long
const NET_UPCOMING_WINDOW_MS   = 4 * HOUR_MS;     // "Coming Soon": starts within this time
const NET_FREQ_MHZ_BELOW       = 1000;            // a listed frequency under this is MHz, not kHz
const NET_LAYOUT_UNKNOWN_MSG   = 'No nets could be read from the page (page layout not recognized). Showing the last list that loaded.';
const SE_LAYOUT_UNKNOWN_MSG    = 'No events could be read from the page (page layout not recognized — the site may have changed).';
const SKIMMER_LAYOUT_UNKNOWN_MSG = 'No skimmers could be read from the page (page layout not recognized — the site may have changed).';

// Special Events titles cut from long descriptions
const SE_TITLE_MAX_CHARS       = 90;
const SE_VA3RJ_TITLE_MAX_CHARS = 110;

// Ham Radio News: feeds and ranking. "primary" outranks "secondary"; a feature outranks routine items.
// Every feed here was checked on 2026-12-29: it answers Spot On's own client name, is standard RSS 2.0
// and its site's robots.txt leaves the feed open to ordinary programs. Left out on purpose: the QRZ
// news forum (answers 403 to programs - never disguise the client to get round that) and DXNews (no
// answer). everyMs: a feed that publishes weekly is asked less often than NEWS_POLL_MS.
const NEWS_SLOW_FEED_MS = 60 * 60 * 1000;
const NEWS_FEEDS = [
  { key: 'amateurradio', name: 'AmateurRadio.com',       url: 'https://www.amateurradio.com/feed/',     role: 'primary' },
  { key: 'arrl',         name: 'ARRL News',              url: 'https://www.arrl.org/news/rss',          role: 'primary' },
  { key: 'dxworld',      name: 'DX-World',               url: 'https://www.dx-world.net/feed/',         role: 'primary' },
  { key: 'newsline',     name: 'Amateur Radio Newsline', url: 'https://www.arnewsline.org/?format=rss', role: 'secondary', everyMs: NEWS_SLOW_FEED_MS },
  { key: 'rsgb',         name: 'RSGB (UK)',              url: 'https://rsgb.org/main/feed/',            role: 'secondary' },
  { key: 'onallbands',   name: 'OnAllBands',             url: 'https://www.onallbands.com/feed/',       role: 'secondary' },
  { key: 'qrper',        name: 'QRPer',                  url: 'https://qrper.com/feed/',                role: 'secondary' },
  { key: 'kb6nu',        name: 'KB6NU',                  url: 'https://www.kb6nu.com/feed/',            role: 'secondary' },
  { key: 'amsat',        name: 'AMSAT',                  url: 'https://www.amsat.org/feed/',            role: 'secondary', everyMs: NEWS_SLOW_FEED_MS },
  { key: 'swling',       name: 'The SWLing Post',        url: 'https://swling.com/blog/feed/',          role: 'secondary' },
];
const NEWS_POLL_MS               = 15 * 60 * 1000;   // as fast as is polite for blog feeds - do not go lower
const NEWS_POLL_SLACK_MS         = 60 * 1000;        // a feed due within this long is fetched with the others
const NEWS_MANUAL_REFRESH_MIN_MS = 60000;
const NEWS_MAX_AGE_DAYS          = 30;          // older articles are not news any more
const NEWS_EXCERPT_MAX_CHARS     = 220;
const NEWS_MAX_CATEGORIES        = 12;
const NEWS_KIND_LABELS = { feature: 'Feature', roundup: 'Roundup', show: 'Podcast / show', schedule: 'Schedule', note: 'Note' };
const NEWS_KIND_POINTS = { feature: 40, roundup: 15, show: 10, schedule: 5, note: 0 };
const NEWS_ROLE_POINTS = { primary: 30, secondary: 10 };
const NEWS_TOPIC_TITLE_POINTS = 5;              // a ham radio topic named in the headline
const NEWS_TOPIC_BODY_POINTS  = 2;              // ... or only in the categories / excerpt
const NEWS_TOPIC_MAX_POINTS   = 20;
const NEWS_COMMENT_MAX_POINTS = 10;             // one point per reader comment, up to this
const NEWS_AGE_POINTS_PER_DAY = 4;             // fresh stories lead: a 5-day-old primary story ranks with a new secondary one
const NEWS_AGE_MAX_POINTS     = 40;            // age can sink an article this far, no further
const NEWS_SHOW_RE     = /\b(podcast|episode)\b|^AmateurLogic\b|^Ham College\b/i;
const NEWS_ROUNDUP_RE  = /^Amateur Radio Weekly\b|^Radio Waves:|^Amateur Radio Newsline Report\b|^ANS-\d+ AMSAT News Service\b|^GB2RS News Script\b|^DX-WORLD\b.*\bMemories on this Day\b|^DXpedition Timeline\b/i;
const NEWS_NOTE_RE     = /^QSLs:/i;                 // a blogger's own QSL cards and the like
const NEWS_SCHEDULE_RE = /\bschedules?\b|\bprogrammes on shortwave\b|\(version [\d.]+\)/i;
const NEWS_SCHEDULE_CATEGORY_RE = /schedules and frequencies/i;
const NEWS_GREETING_RE = /^(merry christmas|happy new year|happy holidays|season'?s greetings)\b/i;
const NEWS_TOPIC_RES = [
  /\bamateur radio\b/i, /\bham(s| radio)?\b/i, /\bARRL\b/, /\bFCC\b/, /\blicen[sc]/i, /\bSOTA\b/, /\bPOTA\b/,
  /\bQRP\b/, /\bDX(ing|pedition)?\b/, /\bcontest/i, /\bantennas?\b/i, /\btransceivers?\b/i, /\bFT[84]\b/,
  /\bCW\b/, /\bHF\b/, /\bVHF\b/, /\brepeaters?\b/i, /\bemcomm\b|\bemergency communications\b/i,
  /\bsatellites?\b/i, /\bpropagation\b/i, /\bsolar\b/i, /\bfield day\b/i,
];

// Contest calendar: the WA7BNM Contest Calendar's own calendar-file (ICS) feed, which its terms of use
// allow for loading into a calendar application for personal use. Do NOT fetch its web pages
// (per-contest detail pages included) — automated access to those is prohibited by the same terms.
const CONTEST_ICS_URL   = 'https://www.contestcalendar.com/weeklycontcustom.php';
const CONTEST_SITE_URL  = 'https://www.contestcalendar.com/';
const CONTEST_SITE_NAME = 'WA7BNM Contest Calendar';
const CONTEST_POLL_MS   = 6 * HOUR_MS;
const CONTEST_LINK_RE   = /^https:\/\/www\.contestcalendar\.com\//i;
const CONTEST_MODE_TAGS = { cw: 'CW', ssb: 'SSB', dig: 'Digital', rtty: 'RTTY' };

// SKCC (Straight Key Century Club): the club's public member roster, a text file its privacy policy
// says "can be freely downloaded" to support spotting tools. Only this one file is fetched. Do NOT
// fetch addresses with a "?" (the K3Y schedule export), /search/ or /cgi-bin/ (the event calendar):
// the site's robots.txt closes those to programs. The Sked page (sked.skccgroup.com) is a chat site
// with no published feed: Spot On only links to it.
const SKCC_SITE_NAME          = 'Straight Key Century Club';
const SKCC_SITE_URL           = 'https://www.skccgroup.com/';
const SKCC_ROSTER_URL         = 'https://www.skccgroup.com/membership_data/skccdata.txt';
const SKCC_SKED_URL           = 'https://sked.skccgroup.com/';
const SKCC_K3Y_URL            = 'https://www.skccgroup.com/k3y/';
const SKCC_EVENT_URLS         = {                // each event's own page, opened from the SKCC tab (never fetched)
  k3y:  SKCC_K3Y_URL,
  wes:  'https://www.skccgroup.com/operating_activities/weekend_sprintathon/',
  sks:  'https://www.skccgroup.com/operating_activities/weekday_sprint/',
  skse: 'https://www.skccgroup.com/operating_activities/skse/',
};
const SKCC_ROSTER_POLL_MS     = DAY_MS;
const SKCC_ROSTER_MIN_MEMBERS = 1000;            // fewer readable members than this is not the roster
const SKCC_ROSTER_COLUMNS     = ['SKCCNR', 'CALL', 'NAME', 'SPC'];   // columns the roster must have
const SKCC_NUMBER_RE          = /^\d{1,6}[CTS]?$/;                    // 1234, 1234C, 1234T, 1234S
const SKCC_FORMER_CALL_RE     = /\/(SK|EX)$/;    // roster marks for calls no longer held by that member
const SKCC_FIELD_MAX_CHARS    = 40;
const SKCC_EVENT_CALL_RE      = /^K3Y\//;        // K3Y/4 is the event station, not a member's own call

// Shortwave broadcast schedules: the EiBi lists by Eike Bierwirth (eibispace.de). Its conditions of
// use (README.TXT, read 2026-12-30): "free of cost, and any person is absolutely free to download,
// use, copy, or distribute these files or to use them within third-party software". The site has
// no robots.txt. It is one person's hobby site, so be a light user: the schedule is fetched only
// once the Shortwave tab has been opened, and then once a day.
const SWL_SITE_NAME           = 'EiBi shortwave schedules by Eike Bierwirth';
const SWL_SITE_URL            = 'http://www.eibispace.de/';
const SWL_DATA_URL            = 'http://www.eibispace.de/dx/';   // + sked-b26.csv (the season's schedule) and README.TXT (its codes)
const SWL_CODES_FILE          = 'README.TXT';
const SWL_ENCODING            = 'latin1';       // the files are ISO-8859-1, not UTF-8
const SWL_POLL_MS             = DAY_MS;
const SWL_MIN_ROWS            = 1000;           // fewer readable broadcasts than this is not the schedule
const SWL_FIELDS              = 11;             // entries in each line of the schedule
const SWL_HEADER_RE           = /^kHz:/i;       // the schedule's first line names its columns
const SWL_FREQ_MIN_KHZ        = 10;
const SWL_FREQ_MAX_KHZ        = 30000;
const SWL_TIME_RE             = /^([01]\d|2[0-4])([0-5]\d)-([01]\d|2[0-4])([0-5]\d)$/;   // 1300-1400, UTC
const SWL_TEXT_MAX_CHARS      = 60;
const SWL_INACTIVE            = 8;              // persistence codes (entry 9 of a line), see README.TXT
const SWL_WINTER_ONLY         = 4;
const SWL_SUMMER_ONLY         = 5;
const SWL_UTILITY_FROM        = 90;
const SWL_SKIP_LANGUAGES      = new Set(['-HF', '-TY', '-EC']);   // aircraft data, teletype, empty carriers: nothing to listen to
const SWL_SKIP_DAYS_RE        = /^(alt|harm|imod)$/;              // spare frequencies and spurious signals, not broadcasts
const SWL_DAY_NAMES           = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const SWL_DAY_WORDS           = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const SWL_MONTH_NAMES       = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SWL_ALL_DAYS            = 127;            // bit 0 = Monday ... bit 6 = Sunday
const SWL_MIN_LANGUAGES       = 50;             // fewer than these in README.TXT means its layout changed
const SWL_MIN_COUNTRIES       = 100;
// A transmitter site's position as README.TXT writes it: 34N32-69E20, 38N48'39"-76W52'01"
const SWL_SITE_COORD_RE       = /(\d{1,2})([NS])(\d{2})?(?:'(\d{2})["']?)?\s*-\s*(\d{1,3})([EW])(\d{2})?(?:'(\d{2})["']?)?/;
const SWL_SITE_CODE_RE        = /^([A-Za-z0-9]{1,3})-(?=\S)/;   // "k-Kabul": site k of that country; no code = the country's main site
// Transmitter power: the HFCC's public season file (the co-ordination schedule the broadcasters file
// with each other). The page is titled "Public Data Files" and publishes no terms of use and no
// robots.txt (read 2026-12-30), so: one zip a day, and only once the Shortwave tab has been opened.
const SWL_POWER_SITE_NAME     = 'HFCC public schedule';
const SWL_POWER_SITE_URL      = 'https://new.hfcc.org/data/';
const SWL_POWER_DATA_URL      = 'https://new.hfcc.org/data/';   // + b26/b26allx2.zip
const SWL_POWER_SCHEDULE_RE   = /all00\.txt$/i;                 // the schedule inside the zip (B26all00.TXT)
const SWL_POWER_SITES_FILE    = 'site.txt';
const SWL_POWER_MIN_ROWS      = 300;            // fewer readable broadcasts than this is not the schedule
const SWL_POWER_MAX_KW        = 2000;
const SWL_POWER_COLUMNS       = ['FREQ', 'STRT', 'STOP', 'LOC', 'POWR', 'AZIMUTH', 'ANT', 'FDATE', 'TDATE'];   // the ones read
const SWL_POWER_ALLROUND_ANT  = [920, 989];     // antenna codes of all-round (not beamed) antennas, see antenna.txt
const SWL_POWER_SITE_RE       = /^(\S{1,3})\s+(\S.*?)\s+[A-Z0-9]{1,3}\s+(\d{2})([NS])(\d{2})\s+(\d{3})([EW])(\d{2})\s*$/;   // "BCQ Monticello, ME   USA 46N20 067W50"
const ZIP_MAX_ENTRY_BYTES     = 20 * 1024 * 1024;
const ZIP_MAX_ENTRIES         = 50;

// PSK Reporter live feed (mqtt.pskreporter.info, run by Tom Fanning M0LTE with PSK Reporter's
// permission): every reception report as an MQTT message. Its terms of use (read 2026-12-29):
//   * free, no account, no need to ask; "one connection per user, filtered to that user's own
//     callsign or grid" — so Spot On subscribes only to receivers in the squares around the Home Grid
//   * the client id starts with the program's name
//   * reconnect gently: wait a few seconds, longer each time, up to a couple of minutes
//   * credit must be shown to the user (PSK_CREDIT)
// Do NOT poll PSK Reporter's query API faster than once every five minutes (its own rule), and do
// not subscribe to whole bands or the whole feed.
const PSK_HOST               = 'mqtt.pskreporter.info';
const PSK_PORT               = 1884;             // MQTT over TLS
const PSK_TLS                = true;
const PSK_CLIENT_NAME        = 'spot-on';        // client id = this name + a random part
const PSK_TOPIC_PREFIX       = 'pskr/filter/v2'; // complete spots only
const PSK_CREDIT             = 'Data from PSK Reporter by Philip Gladstone. Live spots from mqtt.pskreporter.info by Tom Fanning M0LTE.';
const PSK_KEEPALIVE_S        = 60;
const PSK_STALL_MS           = 150 * 1000;       // nothing at all (not even a ping answer) this long = dead
const PSK_HANDSHAKE_MS       = 20 * 1000;
const PSK_RECONNECT_MIN_MS   = 5000;
const PSK_RECONNECT_MAX_MS   = 2 * 60 * 1000;
const PSK_STABLE_MS          = 2 * 60 * 1000;    // a connection that lasted this long resets the reconnect delay
const PSK_WINDOW_MS          = 15 * 60 * 1000;   // stations heard this recently are kept
const PSK_BROADCAST_MS       = 15 * 1000;        // browsers get one summary this often, never each report
const PSK_PACKET_MAX_BYTES   = 64 * 1024;        // a larger MQTT packet is not a spot: drop the connection
const PSK_CALLS_PER_BAND_MAX = 600;              // most recent stations sent to the browser per band
const PSK_STATIONS_MAX       = 20000;            // stations kept in memory at most
const PSK_FUTURE_LEEWAY_MS   = 2 * 60 * 1000;    // a report stamped later than this is not believed

// DMR activity: BrandMeister's public "last heard" stream (socket.io over WebSocket — the feed its
// own Hoseline web player uses). Opened only while a browser is showing the DMR tab. Do NOT fetch
// BrandMeister's dashboard web pages (they refuse scripted access) and do NOT connect to Hoseline's
// audio stream: "Listen" links open Hoseline itself in the browser.
const DMR_NETWORK_NAME       = 'BrandMeister';
const DMR_STREAM_URL         = 'wss://api.brandmeister.network/lh/socket.io/?EIO=4&transport=websocket';
const DMR_TALKGROUP_URL      = 'https://api.brandmeister.network/v2/talkgroup';
const DMR_LISTEN_URL         = 'https://hose.brandmeister.network/?tg=';   // + talkgroup number
const DMR_WINDOW_MS          = 15 * 60 * 1000;   // "busiest talkgroups" looks back this far
const DMR_BROADCAST_MS       = 3000;             // browsers get one summary this often, never the raw stream
const DMR_MIN_TALK_MS        = 2000;             // shorter key-ups (kerchunks) are neither shown nor counted
const DMR_SESSION_TIMEOUT_MS = 4 * 60 * 1000;    // a transmission whose end was never reported is dropped
const DMR_STALL_MS           = 60000;            // stream silent this long (it pings every 25 s) = dead
const DMR_HANDSHAKE_MS       = 15000;
const DMR_RECONNECT_MIN_MS   = 5000;
const DMR_RECONNECT_MAX_MS   = 5 * 60 * 1000;
const DMR_IDLE_STOP_MS       = 10 * 60 * 1000;   // nobody on the DMR tab this long: close the stream
const DMR_TALKGROUP_POLL_MS  = 24 * HOUR_MS;
const DMR_TOP_TALKGROUPS     = 100;
const DMR_MAX_TALKING        = 200;
const DMR_MAX_FAVORITES      = 100;
const DMR_SEARCH_MAX_RESULTS  = 200;
const DMR_MAX_TALKGROUP_ID   = 16777215;         // DMR IDs are 24-bit
const DMR_TEXT_MAX           = 80;

// DX Spider sh/dx history appends " DD Mon" after the time; make that optional
const RE_LIVE     = /^DX de ([\w\d/\-]+):\s+([\d.]+)\s+([\w\d/\-]+)\s+(.*?)\s+(\d{4}Z)(?:\s+(\d{1,2})\s+([A-Za-z]{3}))?\s*$/;
const RE_HIST     = /^([\d.]+)\s+([\w\d/\-]+)\s+(\d{1,2}-[A-Za-z]{3}-\d{4})\s+(\d{4}Z)\s+(.*?)\s*<([\w\d/\-]+)>\s*$/;
const RE_HIST_ALT = /^([\d.]+)\s+([\w\d/\-]+)\s+(\d{1,2}-[A-Za-z]{3}-\d{4})\s+(\d{4}Z)\s+(.*?)\s*\[([\w\d/\-]+)\]\s*$/;
// DX Summit: SPOTTER  FREQ  DXCALL  COMMENT  HHMM  DD  MON  (no year, no Z on time)
const RE_DXSUMMIT = /^(\S+)\s+([\d.]+)\s+(\S+)(.*?)\s*(\d{4})\s+(\d{1,2})\s+([A-Za-z]{3})\s*$/;
// RBN: DX de SKIMMER:  FREQ  HEARDCALL  MODE  SIGNAL dB [SPEED UNIT]  [TYPE]  HHMMZ
// Skimmer callsigns may include -# or -@ suffixes; TYPE (CQ/NCDXF/etc.) is absent on FT8 spots
const RE_RBN = /^DX de ([\w\d\/\-#@]+):\s+([\d.]+)\s+([\w\d\/\-]+)\s+(\w+)\s+(-?\d+)\s+dB(?:\s+(\d+)\s+\w+)?(?:\s+(\w+))?\s+(\d{4}Z)/;
// sh/skimmer response line: CALLSIGN GRID [other fields] — grid is 4- or 6-char Maidenhead
const RE_SKIMMER_LINE = /^([\w\d\/\-#@]+)\s+([A-R][A-R]\d\d(?:[A-X][A-X])?)\b/i;

const BANDS = [
  [1800,   2000,   '160m'],
  [3500,   4000,   '80m'],
  [5330,   5405,   '60m'],
  [7000,   7300,   '40m'],
  [10100,  10150,  '30m'],
  [14000,  14350,  '20m'],
  [18068,  18168,  '17m'],
  [21000,  21450,  '15m'],
  [24890,  24990,  '12m'],
  [28000,  29700,  '10m'],
  [50000,  54000,  '6m'],
  [144000, 148000, '2m'],
  [420000, 450000, '70cm'],
];

const FT8_FREQS = [1840, 3573, 5357, 7074, 10136, 14074, 18100, 21074, 24915, 28074, 50313, 144174, 432174];
const FT4_FREQS = [3575, 7047, 10140, 14080, 18104, 21140, 24919, 28180, 50318, 144170, 432170];
const DIG_TOL   = 3;

const CW_RANGES = [
  [1800,   1840],   [3500,   3600],   [7000,   7125],
  [10100,  10150],  [14000,  14150],  [18068,  18110],
  [21000,  21200],  [24890,  24930],  [28000,  28300],
  [50000,  50100],  [144000, 144100], [420000, 432100],
];

const PHONE_RANGES = [
  [1840,   2000],   [3600,   4000],   [5330,   5405],
  [7125,   7300],   [14150,  14350],  [18110,  18168],
  [21200,  21450],  [24930,  24990],  [28300,  29700],
  [50100,  54000],  [144200, 148000], [432200, 450000],
];

// --- Pure utilities ---

function stripTelnetIAC(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    if (buf[i] === 0xFF && i + 2 < buf.length) { i += 3; }
    else { out.push(buf[i]); i++; }
  }
  return Buffer.from(out);
}

function stripAnsi(str) {
  return str
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/\x1b[()][AB012]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function freqToBand(freqKhz) {
  const f = parseFloat(freqKhz);
  for (const [lo, hi, name] of BANDS) {
    if (f >= lo && f <= hi) return name;
  }
  return 'unknown';
}

function detectMode(comment, freqKhz) {
  if (comment) {
    const c = comment.toUpperCase();
    if (/\bFT8\b/.test(c))           return 'FT8';
    if (/\bFT4\b/.test(c))           return 'FT4';
    if (/RTTY|PSK|JS8|DIGI/.test(c)) return 'Digital';
    if (/\bCW\b/.test(c))            return 'CW';
    if (/SSB|USB|LSB|PHONE/.test(c)) return 'Voice';
  }
  const f = parseFloat(freqKhz);
  if (isNaN(f)) return 'Unknown';
  if (FT8_FREQS.some(wh => Math.abs(f - wh) <= DIG_TOL)) return 'FT8';
  if (FT4_FREQS.some(wh => Math.abs(f - wh) <= DIG_TOL)) return 'FT4';
  if (CW_RANGES.some(([lo, hi]) => f >= lo && f <= hi))   return 'CW';
  if (PHONE_RANGES.some(([lo, hi]) => f >= lo && f <= hi)) return 'Voice';
  return 'Unknown';
}

// --- Spot parsing ---

function buildSpot(freq, call, date, time, comment, spotter, raw) {
  return {
    freq,
    call:    call.trim(),
    date:    date || '',
    time:    time || '',
    comment: (comment || '').trim(),
    spotter: (spotter || '').trim(),
    band:    freqToBand(freq),
    mode:    detectMode(comment, freq),
    raw:     raw.trim(),
  };
}

// Month abbreviation in any case -> month index, or undefined
const monthIndex = mon => MONTH_IDX[String(mon || '').charAt(0).toUpperCase() + String(mon || '').slice(1, 3).toLowerCase()];

// "DD" + "Mon" with no year -> "DD-Mon-YYYY", picking the year that puts the date nearest to now
// (on 1 Jan a "31 Dec" spot is from last year). '' when the day or month is not real.
function dateWithNearestYear(day, mon, now = Date.now()) {
  const mo = monthIndex(mon), d = parseInt(day, 10);
  if (mo === undefined || !(d >= 1 && d <= 31)) return '';
  const y = new Date(now).getUTCFullYear();
  const year = [y - 1, y, y + 1].reduce((best, yr) =>
    Math.abs(Date.UTC(yr, mo, d) - now) < Math.abs(Date.UTC(best, mo, d) - now) ? yr : best, y);
  return `${String(d).padStart(2, '0')}-${MONTH_ABBR[mo]}-${year}`;
}

// A spot is only accepted when its values are believable: frequency within the ham bands we can
// show, a real time of day, a real date (when one is given) and callsigns that look like callsigns.
const SPOTTER_SUFFIX_RE = /-[#@]\d*$/;   // RBN / DX Summit skimmer marks: "OH2BH-#", "K9OB-@"
function spotLooksReal(spot) {
  const f = Number(spot.freq);
  if (!(f >= SPOT_FREQ_MIN_KHZ && f <= SPOT_FREQ_MAX_KHZ)) return false;
  const t = /^(\d{2})(\d{2})Z$/.exec(spot.time);
  if (!t || Number(t[1]) > 23 || Number(t[2]) > 59) return false;
  if (spot.date) {
    const d = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(spot.date);
    if (!d || monthIndex(d[2]) === undefined || !(Number(d[1]) >= 1 && Number(d[1]) <= 31)) return false;
  }
  if (!CALLSIGN_RE.test(spot.call.toUpperCase())) return false;
  return CALLSIGN_RE.test(spot.spotter.toUpperCase().replace(SPOTTER_SUFFIX_RE, ''));
}

function tryParseSpot(rawLine) {
  // Shorten runs of spaces and refuse over-long lines BEFORE the regexes: a line padded with
  // thousands of spaces made them backtrack for minutes and froze the server. Runs become two
  // spaces, not one: a cluster line with no comment needs two separators between call and time.
  const line = String(rawLine).replace(/[ \t]{3,}/g, '  ').replace(/\t/g, ' ').trim();
  if (line.length > SPOT_LINE_MAX_CHARS) return null;
  const raw = rawLine.length <= SPOT_LINE_MAX_CHARS ? rawLine : line;
  let spot = null;
  let m = RE_LIVE.exec(line);
  if (m) {
    const [, spotter, freq, call, comment, time, day, mon] = m;
    const date = (day && mon) ? dateWithNearestYear(day, mon) : '';
    if (day && mon && !date) return null;
    spot = buildSpot(freq, call, date, time, comment, spotter, raw);
  } else if ((m = RE_HIST.exec(line) || RE_HIST_ALT.exec(line))) {
    const [, freq, call, date, time, comment, spotter] = m;
    spot = buildSpot(freq, call, date, time, comment, spotter, raw);
  } else if ((m = RE_DXSUMMIT.exec(line))) {
    const [, spotter, freq, call, comment, time, day, mon] = m;
    const date = dateWithNearestYear(day, mon);
    if (!date) return null;
    spot = buildSpot(freq, call, date, time + 'Z', comment.trim(), spotter, raw);
  }
  return spot && spotLooksReal(spot) ? spot : null;
}

// --- Multi-source state ---

// sourceStates: name -> { type, config, socket?, buffer?, loginTimer?, pollTimer?, status }
const sourceStates = new Map();

// Latest spot list of each JSON-API source (POTA): src -> { message, spots }. Each source keeps its
// own list and browsers get the union, so two POTA sources never overwrite each other. A stopped
// source's list is kept until a running source's next good poll (see stopSource).
const jsonSpotLists = new Map();

// recentSpots: dedupeKey -> spot (for cross-source dedup within DEDUP_WINDOW_MS)
const recentSpots = new Map();
let spotSeq = 0;
let rbnSeq  = 0;

// Special Events cache — one entry per source, merged for broadcast
const specialEventsBySource = new Map(); // srcName -> normalized event[]
let specialEvents = [];
let specialEventsLastRefresh = 0;
const seSourceHealth = new Map();        // srcName -> health record (see seHealthFor)
const seCallIndex    = new Map();        // CALLSIGN -> merged event[] (fast live-spot lookup)
const seHeard        = new Map();        // CALLSIGN -> heard record (Heard Today section)
let seHeardTimer     = null;

// Propagation data cache (HamQSL solar XML)
let propData = null;
const PROP_POLL_MS = 15 * 60 * 1000; // 15 minutes
const PROP_BAND_CONDITIONS = ['Good', 'Fair', 'Poor'];   // the words the solar feed uses in its band forecast

const MONTH_ABBR = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const MONTH_IDX   = {Jan:0,Feb:1,Mar:2,Apr:3,May:4,Jun:5,Jul:6,Aug:7,Sep:8,Oct:9,Nov:10,Dec:11};

// "Mon D" display string -> { mo, day } or null
function parseMonDay(str) {
  const m = /([A-Za-z]{3})\s+(\d{1,2})/.exec(String(str || '').trim());
  if (!m) return null;
  const mo = MONTH_IDX[m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase()];
  if (mo === undefined) return null;
  return { mo, day: parseInt(m[2], 10) };
}

const isoOf = ms => new Date(ms).toISOString().slice(0, 10);

// "YYYY-MM-DD" -> "Mon D" display string ('' if not a valid ISO date)
function displayFromIso(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  if (!m) return '';
  return `${MONTH_ABBR[parseInt(m[2], 10) - 1]} ${parseInt(m[3], 10)}`;
}

// Sources that list only "Mon D" (no year) need the year inferred. Calendars list current and
// upcoming events, so pick the earliest occurrence that did not end more than 30 days ago.
function inferIsoRange(startDate, endDate, now = Date.now()) {
  const sp = parseMonDay(startDate);
  const ep = parseMonDay(endDate);
  const y  = new Date(now).getUTCFullYear();
  const cutoff = now - 30 * DAY_MS;
  const at = (p, year) => Date.UTC(year, p.mo, p.day);
  for (let year = y - 1; year <= y + 1; year++) {
    if (sp && ep) {
      const s = at(sp, year);
      let   e = at(ep, year);
      if (e < s) e = at(ep, year + 1);          // range crosses New Year
      if (e >= cutoff) return { startIso: isoOf(s), endIso: isoOf(e) };
    } else if (sp) {
      // Start only: an event that began in the last few months may still be running, so it stays
      // in its own year; only a start more than SE_START_ONLY_MAX_AGE_MS ago means next year's.
      if (at(sp, year) >= now - SE_START_ONLY_MAX_AGE_MS) return { startIso: isoOf(at(sp, year)), endIso: '' };
    } else if (ep) {
      if (at(ep, year) >= cutoff) return { startIso: '', endIso: isoOf(at(ep, year)) };
    }
  }
  return { startIso: '', endIso: '' };
}

// Compute date metadata for a normalized event record.
// Pass startIso/endIso when the source states the year; otherwise the year is inferred.
function computeDateFields(startDate, endDate, startIso = '', endIso = '') {
  if (!startIso && !endIso) ({ startIso, endIso } = inferIsoRange(startDate, endDate));
  let dateQuality, dateWarning;
  if (startIso && endIso)  { dateQuality = 'Exact';   dateWarning = ''; }
  else if (endIso)         { dateQuality = 'Partial'; dateWarning = 'Start date not listed'; }
  else if (startIso)       { dateQuality = 'Partial'; dateWarning = 'End date not listed'; }
  else                     { dateQuality = 'Unknown'; dateWarning = 'No dates listed'; }
  const sortStartUtc = startIso || endIso || '9999-12-31';
  return { dateQuality, dateWarning, sortStartUtc, startIso, endIso };
}

// True when two events' date ranges overlap. An event with no usable dates matches any range
// (same callsign with unknown dates is treated as the same event, never shown twice).
function seRangesOverlap(a, b) {
  const aS = a.startIso || a.endIso, aE = a.endIso || a.startIso;
  const bS = b.startIso || b.endIso, bE = b.endIso || b.startIso;
  if (!aS || !bS) return true;
  return aS <= bE && bS <= aE;
}

// Fold a lower-priority duplicate into the winning record: winner keeps its own details,
// gains the extra source, any fields it was missing, and the union of frequencies/bands.
function foldSpecialEvent(winner, other) {
  if (!winner.sources.includes(other.source)) winner.sources.push(other.source);
  if (other.sourceUrl && !winner.sourceUrls.includes(other.sourceUrl)) winner.sourceUrls.push(other.sourceUrl);
  for (const f of ['frequencies', 'bands', 'callSigns']) {
    winner[f] = [...new Set([...(winner[f] || []), ...(other[f] || [])])];
  }
  for (const f of ['website', 'qslInfo', 'certificateInfo', 'entity', 'locationText', 'startTimeUtc', 'endTimeUtc']) {
    if (!winner[f] && other[f]) winner[f] = other[f];
  }
  winner.confidence = Math.max(winner.confidence || 0, other.confidence || 0);
  // Borrow dates the winner lacks, then recompute date quality
  if ((!winner.startIso && other.startIso) || (!winner.endIso && other.endIso)) {
    if (!winner.startIso && other.startIso) { winner.startIso = other.startIso; winner.startDate = other.startDate; }
    if (!winner.endIso   && other.endIso)   { winner.endIso   = other.endIso;   winner.endDate   = other.endDate; }
    Object.assign(winner, computeDateFields(winner.startDate, winner.endDate, winner.startIso, winner.endIso));
  }
  if (other.description && other.description !== winner.description) {
    winner.supplemental.push({ source: other.source, text: other.description });
  }
}

// Merge events from all sources. Two records are the same event when the callsign matches and
// the date ranges overlap. Source priority: Manual (1.00) → ARRL (0.95) → VA3RJ (0.90) → 425DX (0.85).
// The highest-confidence record wins; lower ones are folded in as supplemental info.
function mergeAllSpecialEvents() {
  const all = [];
  for (const evs of specialEventsBySource.values()) all.push(...evs);
  all.sort((a, b) => (b.confidence || 0) - (a.confidence || 0));   // stable: ties keep source order

  const byCall = new Map();   // CALLSIGN -> winning records
  const merged = [];
  const foldedCount = new Map();
  for (const ev of all) {
    const call = (ev.callSign || '').toUpperCase();
    const kept = byCall.get(call) || [];
    const winner = kept.find(k => seRangesOverlap(k, ev));
    if (winner) {
      foldSpecialEvent(winner, ev);
      foldedCount.set(ev.source, (foldedCount.get(ev.source) || 0) + 1);
      continue;
    }
    const rec = {
      ...ev,
      callSigns:    [...(ev.callSigns && ev.callSigns.length ? ev.callSigns : [ev.callSign])],
      frequencies:  [...(ev.frequencies || [])],
      bands:        [...(ev.bands || [])],
      sources:      [ev.source],
      sourceUrls:   ev.sourceUrl ? [ev.sourceUrl] : [],
      supplemental: [],
    };
    kept.push(rec);
    byCall.set(call, kept);
    merged.push(rec);
  }

  for (const [name, h] of seSourceHealth) h.merged = foldedCount.get(name) || 0;

  seCallIndex.clear();
  for (const [call, recs] of byCall) if (call) seCallIndex.set(call, recs);

  // Sort by sortStartUtc ascending so clients receive a predictable order
  return merged.sort((a, b) =>
    (a.sortStartUtc || '9999-12-31').localeCompare(b.sortStartUtc || '9999-12-31')
  );
}

// --- Special Events: source health ---

function seHealthFor(srcName, type) {
  let h = seSourceHealth.get(srcName);
  if (!h) {
    h = { source: srcName, type, status: 'LOADING', lastAttempt: 0, lastRefresh: 0,
          parsed: 0, accepted: 0, rejected: 0, rejectReasons: {}, merged: 0, error: '', durationMs: 0 };
    seSourceHealth.set(srcName, h);
  }
  return h;
}

function seStatePayload() {
  return { events: specialEvents, lastRefresh: specialEventsLastRefresh,
           health: [...seSourceHealth.values()], heard: seHeardList() };
}

function broadcastSeState() {
  broadcast({ type: 'special_events_refresh', data: seStatePayload() });
}

// --- Special Events: Heard Today (SE callsigns spotted live in the last 24 h) ---

const SE_HEARD_WINDOW_MS = DAY_MS;
const SE_CALL_SUFFIX = /\/[A-Z0-9]{1,3}$/;   // K3Y/3, 9A44FF/P, GB5NCL/QRP

// Find the special event a spotted callsign belongs to, if that event is on the air now
// (±1 day margin, or dates unknown). Returns the merged event record or null.
function findLiveSpecialEvent(call, now = Date.now()) {
  const c = String(call || '').toUpperCase();
  const recs = seCallIndex.get(c) || seCallIndex.get(c.replace(SE_CALL_SUFFIX, ''));
  if (!recs) return null;
  const lo = isoOf(now - DAY_MS), hi = isoOf(now + DAY_MS);
  return recs.find(ev => {
    const s = ev.startIso || ev.endIso, e = ev.endIso || ev.startIso;
    if (!s) return true;
    if (!ev.endIso)   return s <= hi;           // open-ended: started (or about to)
    if (!ev.startIso) return e >= lo;
    return s <= hi && e >= lo;
  }) || null;
}

// The time a spot was heard, epoch ms, from its "1234Z" time and (when the source gives one) its
// "07-Jan-2027" date. Never in the future. With no date: the latest of yesterday / today / tomorrow
// at that time that is not more than SPOT_FUTURE_LEEWAY_MS ahead (a spotter's clock running a few
// minutes fast just before midnight means "now", not "almost a day ago"). Unreadable -> now.
function spotTimeMs(timeStr, now = Date.now(), dateStr = '') {
  const m = /^(\d{2})(\d{2})/.exec(String(timeStr || ''));
  if (!m) return now;
  const hh = parseInt(m[1], 10), mm = parseInt(m[2], 10);
  if (hh > 23 || mm > 59) return now;
  const dm = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(String(dateStr || ''));
  if (dm && monthIndex(dm[2]) !== undefined) {
    const t = Date.UTC(Number(dm[3]), monthIndex(dm[2]), Number(dm[1]), hh, mm);
    if (t <= now + SPOT_FUTURE_LEEWAY_MS) return Math.min(t, now);
    // a dated spot far in the future has a wrong date: fall back to the time of day alone
  }
  const d = new Date(now);
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hh, mm);
  const t = [today + DAY_MS, today, today - DAY_MS].find(c => c <= now + SPOT_FUTURE_LEEWAY_MS);
  return Math.min(t, now);
}

function seHeardList() {
  const cutoff = Date.now() - SE_HEARD_WINDOW_MS;
  for (const [call, rec] of seHeard) if (rec.lastHeard < cutoff) seHeard.delete(call);
  return [...seHeard.values()].sort((a, b) => b.lastHeard - a.lastHeard);
}

// Record a live spot of a special-event callsign. Never throws — a bad spot must not break ingest.
function noteSeHeard(spot) {
  try {
    const ev = findLiveSpecialEvent(spot.call);
    if (!ev) return false;
    const heardAt = spot.heardAt || Date.now();
    if (heardAt < Date.now() - SE_HEARD_WINDOW_MS) return false;
    const key = ev.callSign.toUpperCase();
    let rec = seHeard.get(key);
    if (!rec) {
      rec = { call: key, eventId: ev.eventId, title: ev.title, firstHeard: heardAt, lastHeard: 0,
              count: 0, freq: '', band: '', mode: '', spotter: '', spotSource: '', comment: '', bands: [], modes: [] };
      seHeard.set(key, rec);
    }
    rec.count++;
    rec.firstHeard = Math.min(rec.firstHeard, heardAt);
    if (spot.band && spot.band !== 'unknown' && !rec.bands.includes(spot.band)) rec.bands.push(spot.band);
    if (spot.mode && spot.mode !== 'Unknown' && !rec.modes.includes(spot.mode)) rec.modes.push(spot.mode);
    if (heardAt >= rec.lastHeard) {
      Object.assign(rec, { lastHeard: heardAt, freq: String(spot.freq || ''), band: spot.band || '', mode: spot.mode || '',
                           spotter: String(spot.spotter || '').replace(/-[#@]\d*$/, ''), spotSource: spot.source || '', comment: spot.comment || '',
                           eventId: ev.eventId, title: ev.title });
    }
    // Throttle: spots arrive in bursts (cluster history, RBN)
    if (!seHeardTimer) {
      seHeardTimer = setTimeout(() => {
        seHeardTimer = null;
        broadcast({ type: 'se_heard', data: { heard: seHeardList() } });
      }, SE_HEARD_BROADCAST_MS);
    }
    return true;
  } catch (e) {
    console.error('[se] Heard Today could not record a spot:', e.message);
    return false;
  }
}

// Spots that arrived before the event list finished loading were not recognized as special
// events at the time. After each merge, count any still-recent spots that now match.
function rescanRecentSpotsForSe() {
  for (const spot of recentSpots.values()) {
    if (spot._seNoted) continue;
    spot._seNoted = noteSeHeard({ ...spot, source: spot.sources[0], heardAt: spot._heardAt });
  }
}

// Purge stale dedup entries
setInterval(() => {
  const cutoff = Date.now() - DEDUP_WINDOW_MS;
  for (const [key, spot] of recentSpots) {
    if (spot._receivedAt < cutoff) recentSpots.delete(key);
  }
}, DEDUP_PURGE_MS);

// The spotter goes into the key without station marks, so the same spot relayed by a cluster
// ("OH2BH") and DX Summit ("OH2BH-@") merges: "-#" / "-@" skimmer marks and "-N" SSIDs are dropped.
function makeDedupeKey(call, spotter, freq) {
  const bucket = Math.round(parseFloat(freq) / 0.5) * 0.5;
  const spotterBase = spotter.toUpperCase().replace(SPOTTER_SUFFIX_RE, '').replace(/-\d{1,2}$/, '');
  return `${call.toUpperCase()}:${spotterBase}:${bucket}`;
}

// --- WebSocket broadcast ---

let wss = null;

function broadcast(obj) {
  if (!wss) return;
  const msg = JSON.stringify(obj);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      // A client can drop between the readyState check and the send. Its own close event
      // removes it, so the only thing to do here is keep delivering to the other clients.
      try { client.send(msg); } catch (e) { console.error('[ws] send failed:', e.message); }
    }
  }
}

// --- Spot handling (dedup + broadcast) ---

// Returns: 'new' | 'merged' | 'dup' | null
function handleRawSpot(rawLine, sourceName) {
  const parsed = tryParseSpot(rawLine);
  if (!parsed) return null;

  const key = makeDedupeKey(parsed.call, parsed.spotter, parsed.freq);
  const now = Date.now();
  const existing = recentSpots.get(key);

  if (existing && now - existing._receivedAt < DEDUP_WINDOW_MS) {
    if (!existing.sources.includes(sourceName)) {
      existing.sources.push(sourceName);
      existing.rawLines.push(rawLine.trim());
      broadcast({ type: 'spot_update', data: { id: existing.id, sources: existing.sources } });
      return 'merged';
    }
    return 'dup';
  }

  const spot = {
    id:          ++spotSeq,
    ...parsed,
    sources:     [sourceName],
    rawLines:    [rawLine.trim()],
    _receivedAt: now,
    _heardAt:    spotTimeMs(parsed.time, now, parsed.date),
  };
  // Heard Today: one sighting per spot (the same spot relayed by a second source is not counted again)
  spot._seNoted = noteSeHeard({ ...parsed, source: sourceName, heardAt: spot._heardAt });
  recentSpots.set(key, spot);

  broadcast({ type: 'spot', data: publicSpotOf(spot) });
  return 'new';
}

// A spot as the browser receives it ('spot' messages and the reconnect backlog): internal fields
// left out; heardAt = the spot's own UTC time (epoch ms), so an old history spot does not look new.
function publicSpotOf(spot) {
  const { _receivedAt, _heardAt, _seNoted, ...publicSpot } = spot;
  // skcc: the SKCC member this CW spot is of ({ nr, name, spc }); left out of the message when none
  return { ...publicSpot, heardAt: _heardAt, skcc: skccMemberFor(spot.call, spot.mode) };
}

// The most recent spots, oldest first, for a browser that has just (re)connected
function spotsBacklog() {
  return [...recentSpots.values()].sort((a, b) => a.id - b.id).slice(-SPOTS_BACKLOG_MAX).map(publicSpotOf);
}

// --- Composite status ---

function getCompositeStatus() {
  if (sourceStates.size === 0) {
    return { status: 'disconnected', connected: [], running: [] };
  }

  const connected = [];
  const errored   = [];
  const details   = {};   // name -> plain-text reason, for errored sources that have one
  const retry     = {};   // name -> { reason, inMs }: a lost telnet link waiting to connect again
  const running   = [];   // sources that are working or starting (an errored one can be started again)
  let hasLive = false, hasError = false, hasConnecting = false;

  for (const [name, src] of sourceStates) {
    // A cluster that is logged in but sends nothing readable (src.warning) is not healthy
    const failing = src.status === 'error' || (src.status === 'live' && !!src.warning);
    if (src.status === 'live' && !failing)                                  { hasLive = true; connected.push(name); }
    if (failing) {
      hasError = true; errored.push(name);
      if (src.detail || src.warning) details[name] = src.detail || src.warning;
      // Time left, not a clock time: the browser's clock may differ from this PC's (LAN mode)
      if (src.status === 'error' && src.retryAt) retry[name] = { reason: src.lostReason || '', inMs: Math.max(0, src.retryAt - Date.now()) };
    } else running.push(name);
    if (['connecting', 'logging_in', 'polling'].includes(src.status))        hasConnecting = true;
  }

  let status;
  if      (hasLive && !hasError) status = 'connected';
  else if (hasLive && hasError)  status = 'partial';
  else if (hasError && !hasLive) status = 'error';
  else if (hasConnecting)        status = 'connecting';
  else                           status = 'disconnected';

  return { status, connected, errored, details, retry, running };
}

function broadcastCompositeStatus() {
  broadcast({ type: 'status', data: getCompositeStatus() });
}

// --- Stop sources ---

// Release everything a running source holds (timers, socket). Safe to call more than once.
function stopSource(src) {
  for (const timer of ['loginTimer', 'settleTimer', 'firstSpotTimer', 'skimmerFirstTimer', 'skimmerTimeout',
                       'pollTimer', 'reconnectTimer']) {
    if (src[timer]) { clearTimeout(src[timer]); src[timer] = null; }
  }
  if (src.skimmerInterval) { clearInterval(src.skimmerInterval); src.skimmerInterval = null; }
  if (src.socket)          { src.socket.destroy(); src.socket = null; }
  // A stopped POTA source's last list stays (open and newly loaded pages show the same spots, with
  // their ages) until a running source loads a fresh list, which replaces it (pollJsonSpotSource).
}

function stopAllSources() {
  for (const src of sourceStates.values()) stopSource(src);
  sourceStates.clear();
  broadcastCompositeStatus();
}

// True while `src` is still the instance registered under its name. Socket and timer callbacks
// check this so a source that was stopped or restarted can never touch its successor
// (pressing Connect twice used to let the old socket's close event break the new connection).
const isCurrentSource = src => sourceStates.get(src.config.name) === src;

// --- Telnet connections (shared by DX Cluster and RBN) ---

// What a telnet source is, in plain words for messages
const telnetNoun = src => (src.type === 'rbn-telnet' ? 'the RBN server' : 'the cluster');
const capitalize = s => s.charAt(0).toUpperCase() + s.slice(1);
// A delay in plain words: "45 seconds", "1 minute", "10 minutes"
const countWord   = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const formatDelay = ms => (ms < 60 * 1000 ? countWord(Math.max(1, Math.round(ms / 1000)), 'second')
                                          : countWord(Math.round(ms / 60000), 'minute'));
const sayTo = (srcName, line) => broadcast({ type: 'console', data: { line, parsed: false, source: srcName } });

// The link to a telnet source was lost (closed, failed or silent too long). Say which source and
// why, show it as an error, and connect again after a delay: TELNET_RECONNECT_MIN_MS at first
// (clusters refuse a second login with the same callsign for a while), doubling on each failure
// up to TELNET_RECONNECT_MAX_MS, back to the minimum after a login that lasted. A source the user
// stopped or restarted is no longer current, so it never reconnects.
function telnetLost(src, reason) {
  if (!isCurrentSource(src)) return;
  stopSource(src);
  const lasted = src.liveSince && Date.now() - src.liveSince >= TELNET_STABLE_LOGIN_MS;
  const delay  = (lasted || !src.retryDelayMs) ? TELNET_RECONNECT_MIN_MS : src.retryDelayMs;
  src.retryDelayMs = Math.min(delay * 2, TELNET_RECONNECT_MAX_MS);
  Object.assign(src, { status: 'error', liveSince: 0, warning: '', lostReason: reason, retryAt: Date.now() + delay,
                       detail: `${reason} Trying again in ${formatDelay(delay)}.` });
  sayTo('', `${src.config.name}: ${src.detail}`);
  broadcastCompositeStatus();
  src.reconnectTimer = setTimeout(() => {
    src.reconnectTimer = null;
    if (!isCurrentSource(src)) return;
    sayTo('', `${src.config.name}: connecting again to ${src.config.host}:${src.config.port}…`);
    openTelnetSocket(src);
    broadcastCompositeStatus();
  }, delay);
}

const LOGIN_PROMPT_RE = /login:|call\s*sign:|please enter your call/i;

// Send the login callsign: once per connection, however many prompts (or the no-prompt fallback) ask
function sendLoginCallsign(src) {
  if (src.callsignSent || !src.socket) return false;
  src.socket.write(src.callsign + '\r\n');
  src.callsignSent = true;
  return true;
}

// Add a chunk to a telnet source's buffer and return the complete lines in it (telnet and ANSI
// codes removed, trimmed, empty lines dropped). A line ends at \n, \r\n or a lone \r. Text with no
// line end longer than TELNET_MAX_BUFFER_CHARS is thrown away: a feed that never ends a line must
// not grow memory without limit (it once froze the server at 2 GB).
function takeTelnetLines(src, chunk) {
  src.buffer += stripTelnetIAC(chunk).toString('latin1');
  const parts = src.buffer.split(/\r\n|\r|\n/);
  src.buffer = parts.pop();
  // A login prompt ("login: ") has no line end: hand it on as a line so it is answered at once,
  // instead of after LOGIN_PROMPT_WAIT_MS (and then a second time when the next line arrives).
  if (src.status === 'logging_in' && !src.callsignSent && LOGIN_PROMPT_RE.test(src.buffer)) {
    parts.push(src.buffer);
    src.buffer = '';
  }
  if (src.buffer.length > TELNET_MAX_BUFFER_CHARS) {
    // Said once per connection: a feed that does this usually keeps doing it
    if (!src.overflowNoted) sayTo(src.config.name, `Ignoring data that has no line ends — ${telnetNoun(src)} is not sending normal text lines.`);
    src.overflowNoted = true;
    src.buffer = '';
  }
  return parts.map(l => stripAnsi(l.slice(0, TELNET_LINE_MAX_CHARS)).trim()).filter(Boolean);
}

// Open (or re-open) the TCP connection for a telnet-style source and wire the handlers both kinds
// share. The handlers are kept on the source so an automatic reconnect uses the same ones.
//   onData(srcName, chunk)  incoming bytes
//   onConnected()           optional, TCP connect succeeded
//   onNoPrompt(sock)        no login prompt arrived within LOGIN_PROMPT_WAIT_MS
//   idleTimeoutMs           drop the link (and reconnect) after this much silence
function openTelnetSocket(src, handlers = src.telnetHandlers) {
  src.telnetHandlers = handlers;
  const { onData, onConnected, onNoPrompt, idleTimeoutMs } = handlers;
  const srcName = src.config.name;
  Object.assign(src, { status: 'connecting', buffer: '', detail: '', warning: '', callsignSent: false, overflowNoted: false, retryAt: 0 });
  const sock = net.createConnection({ host: src.config.host, port: src.config.port }, () => {
    if (!mine()) return;
    src.status = 'logging_in';
    if (onConnected) onConnected();
    src.loginTimer = setTimeout(() => {
      src.loginTimer = null;
      if (mine() && src.status === 'logging_in') onNoPrompt(sock);
    }, LOGIN_PROMPT_WAIT_MS);
  });
  // Events of an earlier socket of the same source (before a reconnect or restart) are ignored
  const mine = () => isCurrentSource(src) && src.socket === sock;

  sock.setKeepAlive(true, TELNET_KEEPALIVE_MS);
  sock.setTimeout(idleTimeoutMs);
  sock.on('timeout', () => {
    if (mine()) telnetLost(src, `Nothing was received from ${telnetNoun(src)} for ${formatDelay(idleTimeoutMs)} — the link may have dropped.`);
    else sock.destroy();
  });
  sock.on('data', (chunk) => { if (mine()) onData(srcName, chunk); });
  sock.on('error', (err) => { if (mine()) telnetLost(src, `${plainNetError(err, telnetNoun(src))}.`); });
  sock.on('close', () => {
    if (mine()) telnetLost(src, `${capitalize(telnetNoun(src))} closed the connection — it may not allow logging in again right away.`);
  });
  src.socket = sock;
}

// --- DX Cluster (telnet) source ---

// Login finished: the source is live. Ask for recent spots, and watch that readable spots arrive.
function sendHistoryCommand(src) {
  if (!isCurrentSource(src) || src.status !== 'logging_in') return;
  Object.assign(src, { status: 'live', liveSince: Date.now(), spotsParsed: 0 });
  src.firstSpotTimer = setTimeout(() => {
    src.firstSpotTimer = null;
    if (!isCurrentSource(src) || src.status !== 'live' || src.spotsParsed) return;
    src.warning = 'Logged in, but the cluster has not sent any readable spots — check the address and port in Configure.';
    sayTo('', `${src.config.name}: ${src.warning}`);
    broadcastCompositeStatus();
  }, CLUSTER_FIRST_SPOT_WAIT_MS);
  broadcastCompositeStatus();
  if (src.socket) src.socket.write(CLUSTER_HISTORY_COMMAND + '\r\n');
}

function advanceLoginStateFor(srcName, line) {
  const src = sourceStates.get(srcName);
  if (!src || !src.socket || src.status !== 'logging_in') return;
  if (LOGIN_PROMPT_RE.test(line)) {
    sendLoginCallsign(src);
    return;
  }
  if (/dxspider\s*>|de\s+\w+-\d+/i.test(line)) {
    if (src.loginTimer) { clearTimeout(src.loginTimer); src.loginTimer = null; }
    sendHistoryCommand(src);
  }
}

function onTelnetData(srcName, chunk) {
  const src = sourceStates.get(srcName);
  if (!src) return;

  for (const trimmed of takeTelnetLines(src, chunk)) {
    let parsed = false;
    if (src.status === 'logging_in') {
      advanceLoginStateFor(srcName, trimmed);
    } else if (src.status === 'live') {
      parsed = handleRawSpot(trimmed, srcName) !== null;
      if (parsed) {
        src.spotsParsed = (src.spotsParsed || 0) + 1;
        if (src.warning) { src.warning = ''; broadcastCompositeStatus(); }
      }
    }
    broadcast({ type: 'console', data: { line: trimmed, parsed, source: srcName } });
  }
}

function openTelnetSource(config, callsign) {
  const srcName = config.name;
  const src = { type: 'telnet', config, callsign, socket: null, buffer: '', loginTimer: null, status: 'connecting' };
  sourceStates.set(srcName, src);
  broadcastCompositeStatus();
  openTelnetSocket(src, {
    onData: onTelnetData,
    idleTimeoutMs: CLUSTER_IDLE_TIMEOUT_MS,
    onNoPrompt: () => {
      sendLoginCallsign(src);
      // Kept on the source so stopSource cancels it: an untracked timer once marked a NEW
      // connection (Disconnect + Connect within 3 s) live before its login.
      src.settleTimer = setTimeout(() => { src.settleTimer = null; sendHistoryCommand(src); }, LOGIN_SETTLE_MS);
    },
  });
}

// --- HTTP fetch ---

// A network error as a sentence the user can act on (never "ECONNREFUSED" or "socket hang up").
// `what` names the other end: 'site' for web fetches, 'cluster' / 'RBN server' for telnet.
// Errors that already carry a plain sentence (no system code) pass through unchanged.
function plainNetError(e, what = 'site') {
  const code = (e && e.code) || '';
  const msg  = String((e && e.message) || e || '');
  const the  = /^the /i.test(what) ? what : `the ${what}`;
  if (e instanceof SyntaxError) return `${capitalize(the)} sent something that is not the expected data`;
  if (['ENOTFOUND', 'EAI_AGAIN', 'ENONET', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN'].includes(code)) {
    return `No internet connection, or the name of ${the} could not be found`;
  }
  if (code === 'ECONNREFUSED')                                   return `${capitalize(the)} refused the connection`;
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT')        return `${capitalize(the)} did not answer in time`;
  if (['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(code) || /socket hang up/i.test(msg)) {
    return 'The connection was dropped';
  }
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID' || /certificate/i.test(msg)) return `${capitalize(the)}'s security certificate is not valid`;
  // Our own errors are plain Error objects with a sentence and no code: they pass through. Anything
  // else (an unknown system code such as EACCES, an HTTP parser error, a TypeError) becomes one
  // general sentence; the raw text goes to the server log only.
  const ours = e instanceof Error && e.constructor === Error && !code;
  if (ours && msg) return msg;
  if (msg || code) console.error(`[net] ${what} error shown to the user in general words: ${code ? code + ' ' : ''}${msg}`);
  return `${capitalize(the)} could not be reached, or it sent something unexpected`;
}

// JSON.parse for feed bodies: a page that is not JSON (an error page, HTML) becomes a plain sentence
function parseFeedJson(text) {
  try { return JSON.parse(text); }
  catch (e) { throw new Error(plainNetError(e)); }
}

const plainHttpError = (message, code) => Object.assign(new Error(message), { code });

// GET a URL as text. Bounded on every axis: time, redirect hops and response size, so a
// misbehaving site cannot hang a poll, loop forever or exhaust memory. Rejects with a plain
// sentence (plainNetError), also when the site answers with an error page (status 400 and up).
// `encoding` is how the reply's bytes are read as text: utf8 unless the site is known to use another
function httpGet(url, extraHeaders = {}, redirectsLeft = HTTP_MAX_REDIRECTS, encoding = 'utf8') {
  return new Promise((resolve, rejectRaw) => {
    const reject = e => rejectRaw(new Error(plainNetError(e)));
    let target;
    try { target = new URL(url); } catch (_) { return reject(new Error(`This is not a valid web address: ${url}`)); }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      return reject(new Error(`Only http:// and https:// web addresses can be used (not ${target.protocol})`));
    }
    const mod  = target.protocol === 'https:' ? https : http;
    const opts = { timeout: HTTP_TIMEOUT_MS, headers: { 'User-Agent': HTTP_USER_AGENT, ...extraHeaders } };
    const req = mod.get(target, opts, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) return reject(new Error('The site sent the request elsewhere too many times'));
        let next;
        // location may be relative; a malformed one used to throw here and kill the server
        try { next = new URL(res.headers.location, target).toString(); }
        catch (_) { return reject(new Error('The site sent the request to an address that is not valid')); }
        return httpGet(next, extraHeaders, redirectsLeft - 1, encoding).then(resolve, rejectRaw);
      }
      if (res.statusCode >= 400) {
        res.resume();
        return reject(new Error(`The site answered with an error (${res.statusCode} ${res.statusMessage || http.STATUS_CODES[res.statusCode] || ''})`.replace(' )', ')')));
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > HTTP_MAX_BYTES) { req.destroy(new Error('The site sent far more data than expected')); return; }
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString(encoding)));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(plainHttpError('timed out', 'ETIMEDOUT')); });
  });
}

function httpLog(srcName, text) {
  broadcast({ type: 'console', data: { line: text, parsed: false, source: srcName, http: true } });
}

// Mark a polled source failed and tell the user which one and why
// (A source stopped while its poll was in flight reports nothing: it is no longer the user's.)
function reportPollError(src, e) {
  if (!isCurrentSource(src)) return;
  src.status = 'error';
  src.detail = `${plainNetError(e)}. ${retryAfterFailedPoll(src)}`.replace(/\.\. /, '. ');
  broadcast({ type: 'error', data: { message: `${src.config.name}: ${src.detail}` } });
  broadcastCompositeStatus();
}

// A failed poll of any polled source is tried again soon — FETCH_RETRY_DELAYS_MS (1, 2, 5, 10
// minutes, then every 10 minutes until one succeeds), never later than its normal interval — so one
// short network stall does not leave a 6-hourly source failed for 6 hours. Sets src.retryAt (read by
// runPollLoop and the status message) and returns "Trying again in …." for the message.
function retryAfterFailedPoll(src) {
  src.failedPolls = (src.failedPolls || 0) + 1;
  const step  = FETCH_RETRY_DELAYS_MS[Math.min(src.failedPolls, FETCH_RETRY_DELAYS_MS.length) - 1];
  const delay = Math.min(step, src.config.pollSeconds * 1000);
  src.retryAt = Date.now() + delay;
  return `Trying again in ${formatDelay(delay)}.`;
}

// A poll succeeded: the source is live again
function markPollOk(src) {
  src.status = 'live';
  src.detail = '';
  src.failedPolls = 0;
  src.retryAt = 0;
  broadcastCompositeStatus();
}

// "1234Z" / "07-Jan-2027" stamps for a spot time
function utcStamps(dt) {
  return {
    time: `${String(dt.getUTCHours()).padStart(2, '0')}${String(dt.getUTCMinutes()).padStart(2, '0')}Z`,
    date: `${String(dt.getUTCDate()).padStart(2, '0')}-${MONTH_ABBR[dt.getUTCMonth()]}-${dt.getUTCFullYear()}`,
  };
}

// API timestamps arrive without a zone designator; they are UTC
const parseUtcTimestamp = raw => (raw ? new Date(raw.endsWith('Z') ? raw : raw + 'Z') : new Date());

// --- DX Summit (HTTP text) source ---

async function pollHttpSource(srcName) {
  const src = sourceStates.get(srcName);
  if (!src || src.type !== 'http') return;

  try {
    const body = await httpGet(src.config.url);
    if (!isCurrentSource(src)) return;   // stopped (Disconnect) while the page was loading
    // Split by line FIRST then strip HTML on each line individually. Stripping the whole body
    // lets <[^>]+> match across newlines when a comment contains a bare '<' (grid path <ES>),
    // which collapses the page into one unparseable string.
    const candidates = body.split('\n').map(l => stripHtml(l).trim()).filter(l => l.length > 8);

    let newCount = 0, mergedCount = 0, unparsed = 0;
    for (const line of candidates) {
      const result = handleRawSpot(line, srcName);
      if      (result === 'new')    newCount++;
      else if (result === 'merged') mergedCount++;
      else if (result === null)     unparsed++;
    }

    httpLog(srcName, `Poll done: ${candidates.length} lines → ${newCount} new, ${mergedCount} merged, ${unparsed} not spots`);
    // Honest state: a page that answers but holds no readable spot at all (an error page, a web
    // page, binary data) is a failure. A page whose spots are all ones already shown is fine.
    if (candidates.length === unparsed) {
      throw new Error('The site answered, but its page has no readable spots — the address may be wrong or the site may have changed');
    }
    markPollOk(src);
  } catch (e) {
    reportPollError(src, e);
  }
}

// --- POTA API source ---

function parsePotaSpot(raw, srcName) {
  const freqNum = parseFloat(raw.frequency);   // POTA API returns kHz
  if (!(freqNum >= SPOT_FREQ_MIN_KHZ && freqNum <= SPOT_FREQ_MAX_KHZ)) return null;
  if (!CALLSIGN_RE.test(String(raw.activator || '').trim().toUpperCase())) return null;
  const freqKhz = String(freqNum.toFixed(1));
  const rawTime = String(raw.spotTime || '');
  const spotDate = parseUtcTimestamp(rawTime);
  if (isNaN(spotDate.getTime())) return null;   // unreadable time: counted as an unreadable row
  return {
    spotId:   raw.spotId,
    activator: String(raw.activator || '').trim(),
    frequency: raw.frequency || '',
    freq:      freqKhz,
    band:      freqToBand(freqKhz),
    mode:      detectMode(raw.mode || raw.comments || '', freqKhz),
    reference: String(raw.reference || '').trim(),
    parkName:  String(raw.name || raw.parkName || '').trim(),
    location:  String(raw.locationDesc || '').trim(),
    spotTime:  rawTime,
    ...utcStamps(spotDate),
    comments:  String(raw.comments || '').trim(),
    spotter:   String(raw.spotter || '').trim(),
    source:    srcName,
  };
}

// "JSON array of spots" APIs: one entry per source type (row parser + the message its spots go out as)
const JSON_SPOT_APIS = {
  'pota-api': { label: 'POTA', parse: parsePotaSpot, message: 'pota_refresh' },
};

// All running sources' latest spots for one message type; a spot listed by two sources once
function jsonSpotUnion(message) {
  const seen = new Set(), out = [];
  for (const { message: m, spots } of jsonSpotLists.values()) {
    if (m !== message) continue;
    for (const s of spots) {
      const id = s.spotId !== undefined && s.spotId !== null ? `id:${s.spotId}` : null;
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      out.push(s);
    }
  }
  return out;
}

async function pollJsonSpotSource(srcName) {
  const src = sourceStates.get(srcName);
  const api = src && JSON_SPOT_APIS[src.type];
  if (!api) return;
  try {
    const body = await httpGet(src.config.url);
    if (!isCurrentSource(src)) return;   // stopped (Disconnect) while the list was loading
    const rawSpots = parseFeedJson(body);
    if (!Array.isArray(rawSpots)) throw new Error(`The ${api.label} site did not send a list of spots`);
    const parsed = [];
    let unreadable = 0;
    for (const raw of rawSpots) {
      let spot = null;
      // One malformed row must not discard the rest of the poll; it is counted and reported below
      try { spot = api.parse(raw || {}, srcName); } catch (_) { spot = null; }
      if (spot) parsed.push(spot); else unreadable++;
    }
    httpLog(srcName, `Fetched ${rawSpots.length} ${api.label} spots: ${parsed.length} usable, ${unreadable} unreadable`);
    // Entries came back but not one was a spot: the feed has changed or been withdrawn.
    // Showing that as "connected, 0 spots" would look like a quiet band, so report it as a failure.
    if (rawSpots.length && !parsed.length) {
      throw new Error(`${api.label} feed returned ${rawSpots.length} entries but none were readable spots — the feed may have changed`);
    }
    for (const [other, list] of jsonSpotLists) {
      if (list.message === api.message && !isCurrentSource(other)) jsonSpotLists.delete(other);   // stopped sources' old lists
    }
    jsonSpotLists.set(src, { message: api.message, spots: parsed });
    broadcast({ type: api.message, data: jsonSpotUnion(api.message) });
    markPollOk(src);
  } catch (e) {
    reportPollError(src, e);
  }
}

// --- Polled sources: one lifecycle for every source that is fetched on a timer ---

// Poll function for a source type, or undefined when the type is not a polled source
function pollerFor(type) {
  if (type === 'http')        return pollHttpSource;
  if (JSON_SPOT_APIS[type])   return pollJsonSpotSource;
  if (isSeSourceType(type))   return pollSeSource;
  return undefined;
}

// Poll, then schedule the next poll — for as long as this exact source instance is running.
// The identity check stops a poll that finishes after Disconnect/Connect from starting a
// second, never-cancelled timer chain.
// After a failed poll the next one comes sooner (retryAfterFailedPoll). Returns true when the poll
// succeeded. A manual refresh runs it too: any timer already set is replaced, so there is only ever
// one chain per source.
async function runPollLoop(src) {
  try {
    await pollerFor(src.type)(src.config.name);
  } catch (e) {
    // Pollers report their own fetch failures; this is the net for anything unexpected, so one
    // bad poll is shown to the user and the next poll still happens.
    reportPollError(src, e);
  }
  if (!isCurrentSource(src)) return false;
  const failed = src.status === 'error';
  const delay = failed && src.retryAt ? Math.max(0, src.retryAt - Date.now()) : src.config.pollSeconds * 1000;
  clearTimeout(src.pollTimer);
  src.pollTimer = setTimeout(() => runPollLoop(src), delay);
  return !failed;
}

function startPolledSource(config) {
  const src = { type: config.type, config, pollTimer: null, status: 'polling' };
  sourceStates.set(config.name, src);
  if (isSeSourceType(config.type)) broadcast({ type: 'se_loading', data: { source: config.name } });
  broadcastCompositeStatus();
  runPollLoop(src);
}

// --- RBN telnet source ---

function parseRbnSpot(line, srcName) {
  if (line.length > SPOT_LINE_MAX_CHARS) return null;   // never run the regex on a huge line
  const m = RE_RBN.exec(line);
  if (!m) return null;
  const [, skimmer, freq, heardCall, mode, signalDb, speed, type, time] = m;
  return {
    id:          ++rbnSeq,
    heardCall:   heardCall.trim(),
    freq,
    band:        freqToBand(freq),
    mode:        detectMode(mode, freq),
    signalDb:    parseInt(signalDb, 10),
    speed:       speed ? parseInt(speed, 10) : null,
    type:        (type || '').trim(),
    skimmerCall: skimmer.replace(/-[#@]\d*$/, '').trim(),
    time,
    spotTime:    new Date().toISOString(),
    source:      srcName || '',
    raw:         line.trim(),
  };
}

// Shortly after the callsign is sent the feed is usable, whether or not the node says anything more.
// Timers live on the source so stopSource cancels them and they can never act on a successor.
function setRbnLiveSoon(src) {
  if (src.settleTimer) clearTimeout(src.settleTimer);
  src.settleTimer = setTimeout(() => {
    src.settleTimer = null;
    if (isCurrentSource(src) && src.status === 'logging_in') setRbnLive(src);
  }, LOGIN_SETTLE_MS);
}

function advanceRbnLoginFor(srcName, line) {
  const src = sourceStates.get(srcName);
  if (!src || !src.socket || src.status !== 'logging_in') return;
  if (LOGIN_PROMPT_RE.test(line) && sendLoginCallsign(src)) setRbnLiveSoon(src);
}

function setRbnLive(src) {
  if (!isCurrentSource(src) || src.status === 'live') return;
  const srcName = src.config.name;
  src.status = 'live';
  src.liveSince = Date.now();
  broadcastCompositeStatus();
  src.skimmerFirstTimer = setTimeout(() => { src.skimmerFirstTimer = null; issueShSkimmer(srcName); }, RBN_SKIMMER_FIRST_QUERY_MS);
  src.skimmerInterval = setInterval(() => issueShSkimmer(srcName), RBN_SKIMMER_REQUERY_MS);
}

function issueShSkimmer(srcName) {
  const src = sourceStates.get(srcName);
  if (!src || !src.socket || src.status !== 'live') return;
  src.inSkimmerList = true;
  src.skimmerBuf = [];
  if (src.skimmerTimeout) { clearTimeout(src.skimmerTimeout); src.skimmerTimeout = null; }
  src.socket.write('sh/skimmer\r\n');
  broadcast({ type: 'console', data: { line: 'Issuing sh/skimmer…', parsed: false, source: srcName } });
  src.skimmerTimeout = setTimeout(() => {
    const s = sourceStates.get(srcName);
    if (s && s.inSkimmerList) {
      s.inSkimmerList = false;
      s.skimmerTimeout = null;
      processSkimmerList(srcName, s.skimmerBuf || []);
      s.skimmerBuf = [];
    }
  }, RBN_SKIMMER_REPLY_WAIT_MS);
}

function processSkimmerList(srcName, entries) {
  if (!entries.length) return;
  httpLog(srcName, `sh/skimmer: received ${entries.length} skimmer entries`);
  broadcast({ type: 'skimmer_list', data: entries });
}

function onRbnData(srcName, chunk) {
  const src = sourceStates.get(srcName);
  if (!src) return;
  for (const trimmed of takeTelnetLines(src, chunk)) {
    if (src.status === 'logging_in') advanceRbnLoginFor(srcName, trimmed);
    if (src.inSkimmerList) {
      const sm = RE_SKIMMER_LINE.exec(trimmed);
      if (sm) {
        src.skimmerBuf.push({ call: sm[1].toUpperCase(), grid: sm[2].toUpperCase() });
      } else if (trimmed.length <= SPOT_LINE_MAX_CHARS && RE_RBN.test(trimmed)) {
        if (src.skimmerTimeout) { clearTimeout(src.skimmerTimeout); src.skimmerTimeout = null; }
        src.inSkimmerList = false;
        processSkimmerList(srcName, src.skimmerBuf || []);
        src.skimmerBuf = [];
      }
    }
    const spot = parseRbnSpot(trimmed, srcName);
    if (spot) {
      if (src.status === 'logging_in') setRbnLive(src);
      broadcast({ type: 'rbn_spot', data: { ...spot, skcc: skccMemberFor(spot.heardCall, spot.mode) } });
      noteSeHeard({ call: spot.heardCall, freq: spot.freq, band: spot.band, mode: spot.mode,
                    spotter: spot.skimmerCall, source: srcName, comment: '' });
    }
    broadcast({ type: 'console', data: { line: trimmed, parsed: !!spot, source: srcName } });
  }
}

function openRbnSource(config, callsign) {
  const srcName = config.name;
  const src = {
    type: 'rbn-telnet', config, callsign,
    socket: null, buffer: '', loginTimer: null, status: 'connecting',
    inSkimmerList: false, skimmerBuf: [], skimmerTimeout: null, skimmerInterval: null,
  };
  sourceStates.set(srcName, src);
  broadcastCompositeStatus();
  const say = line => broadcast({ type: 'console', data: { line, parsed: false, source: srcName } });
  say(`Connecting to ${config.host}:${config.port}…`);
  openTelnetSocket(src, {
    onData: onRbnData,
    idleTimeoutMs: RBN_IDLE_TIMEOUT_MS,
    onConnected: () => say('TCP connected — waiting for login prompt…'),
    onNoPrompt: () => {
      if (!src.callsignSent) say(`No prompt received — sending callsign ${callsign}`);
      sendLoginCallsign(src);
      setRbnLiveSoon(src);
    },
  });
}

// --- Special Events: shared parsing helpers ---

// Language that marks a calendar entry as a special event rather than an ordinary DXpedition
const SE_KEYWORDS = ['special event','special call','anniversary','celebrat','commemorat','award',' ses ',
                     'certificate','centenary','birthday','jubilee','memorial','years of','[c]'];
const ONE_BY_ONE_RE = /^[AKNW]\d[A-Z]$/i;

function hasSeLanguage(text) {
  const t = ` ${String(text || '').toLowerCase()} `;
  return SE_KEYWORDS.some(kw => t.includes(kw));
}

function stripHtml(s) {
  return s.replace(/<[^>]+>/g, ' ')
          .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;|&#160;/g, ' ')
          .replace(/\s+/g, ' ').trim();
}

// Shorten text to at most maxChars at a word boundary, marking the cut with "…"
function cutAtWord(text, maxChars) {
  const t = String(text || '').trim();
  if (t.length <= maxChars) return t;
  const cut = t.slice(0, maxChars - 1);
  const atWord = cut.replace(/\s+\S*$/, '');
  return (atWord.length >= maxChars / 2 ? atWord : cut).replace(/[\s.,;:\-–—]+$/, '') + '…';
}

const reject = (reasons, why) => { reasons[why] = (reasons[why] || 0) + 1; };

// A callsign as printed in a calendar -> upper-case call, or '' when it is a placeholder
// ("VU4x", "PI75xx") or not a callsign at all. Such entries can never match a live spot.
function normalizeAnnouncedCall(raw) {
  const t = String(raw || '').trim().replace(/\/(p|m|mm|qrp)$/, x => x.toUpperCase());
  if (/[a-z]/.test(t)) return '';
  return /^[A-Z0-9\/]{3,}$/.test(t) && /\d/.test(t) && /[A-Z]/.test(t) ? t : '';
}

// HF/VHF bands named in free text: "160-10m" ranges and single "20m" mentions
const BAND_ORDER = ['160m','80m','60m','40m','30m','20m','17m','15m','12m','10m','6m','2m'];
function bandsFromText(text) {
  const found = new Set();
  const t = String(text || '');
  for (const m of t.matchAll(/\b(\d{1,3})\s*-\s*(\d{1,3})\s*m\b/gi)) {
    const a = BAND_ORDER.indexOf(m[1] + 'm'), b = BAND_ORDER.indexOf(m[2] + 'm');
    if (a >= 0 && b >= 0) BAND_ORDER.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(x => found.add(x));
  }
  for (const m of t.matchAll(/\b(\d{1,3})\s*m\b/gi)) {
    if (BAND_ORDER.includes(m[1] + 'm')) found.add(m[1] + 'm');
  }
  return BAND_ORDER.filter(b => found.has(b));
}

// --- Special Events: ARRL (HTML) ---

const ARRL_BASE_URL = 'https://www.arrl.org/special_events/search/page:PAGENUM/model:Event';

function parseSingleSpecialEvent(liHtml, srcName) {
  try {
    // Title from <h3>; its <span> prefix carries the start date with the year: "06/06/2026 | "
    const h3m = /<h3>([\s\S]*?)<\/h3>/i.exec(liHtml);
    if (!h3m) return null;
    const titleClean = h3m[1]
      .replace(/<span>[^<]*<\/span>/gi, '')
      .replace(/<[^>]+>/g, '')
      .trim();
    const spanM = /<span>\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/i.exec(h3m[1]);

    // <p> body
    const pm = /<p>([\s\S]*?)<\/p>/i.exec(liHtml);
    if (!pm) return null;
    const pHtml = pm[1];

    // Bold section: "Jun 6-Jun 7, 1400Z-1830Z, K8E"
    const boldM = /<[Bb]>([\s\S]*?)<\/[Bb]>/i.exec(pHtml);
    let startDate = '', endDate = '', startTimeUtc = '', endTimeUtc = '', callSign = '';
    if (boldM) {
      const bParts = boldM[1].split(',').map(s => s.trim());
      // Date range: "Jun 6-Jun 7" — split at digit-dash-letter boundary
      if (bParts[0]) {
        const di = bParts[0].search(/\d-[A-Za-z]/);
        startDate = di >= 0 ? bParts[0].slice(0, di + 1).trim() : bParts[0].trim();
        endDate   = di >= 0 ? bParts[0].slice(di + 2).trim()    : bParts[0].trim();
      }
      // Time range: "1400Z-1830Z"
      if (bParts[1]) {
        const tp = bParts[1].split('-');
        startTimeUtc = tp[0] ? tp[0].trim() : '';
        endTimeUtc   = tp[1] ? tp[1].trim() : '';
      }
      callSign = bParts[2] ? bParts[2].trim().toUpperCase() : '';
    }

    // Exact dates: year comes from the <h3> span; an end before the start crosses New Year
    let startIso = '', endIso = '';
    if (spanM) {
      const year = parseInt(spanM[3], 10);
      const sMs  = Date.UTC(year, parseInt(spanM[1], 10) - 1, parseInt(spanM[2], 10));
      startIso = isoOf(sMs);
      const ep = parseMonDay(endDate);
      if (ep) {
        let eMs = Date.UTC(year, ep.mo, ep.day);
        if (eMs < sMs) eMs = Date.UTC(year + 1, ep.mo, ep.day);
        endIso = isoOf(eMs);
      }
    }

    // Website from anchor
    const ancM = /<[Aa]\s[^>]*[Hh][Rr][Ee][Ff]="([^"]*)"[^>]*>([\s\S]*?)<\/[Aa]>/i.exec(pHtml);
    let website = '';
    if (ancM) {
      const href = ancM[1].trim();
      if (!href.startsWith('mailto:') && /^https?:\/\/\S+\.\S+/i.test(href) && !/\s/.test(href)) website = href;
      if (!website) {
        const vis = ancM[2].replace(/<[^>]+>/g, '').trim().split(/\s+/)[0] || '';
        if (vis && !/^mailto:/i.test(vis) && /\.\w{2,4}/.test(vis)) website = /^https?:/i.test(vis) ? vis : 'http://' + vis;
      }
    }

    // Plain text after </B>
    const afterBoldHtml = pHtml.replace(/^[\s\S]*?<\/[Bb]>/i, '');
    const bodyText = afterBoldHtml
      .replace(/<[Aa][^>]*>[\s\S]*?<\/[Aa]>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
      .replace(/\s+/g, ' ').trim()
      .replace(/^,\s*/, '');

    // Location: first sentence (first '. ' boundary, not a decimal in a number)
    let city = '', state = '', locationText = '';
    let dotIdx = -1;
    for (let i = 0; i < bodyText.length - 1; i++) {
      if (bodyText[i] === '.' && bodyText[i + 1] === ' ') {
        const prev = bodyText[i - 1] || '';
        const next = bodyText[i + 2] || '';
        if (/\d/.test(prev) && /\d/.test(next)) continue; // decimal in number
        dotIdx = i; break;
      }
    }
    if (dotIdx > 0) {
      locationText = bodyText.slice(0, dotIdx).trim();
      const lp = locationText.split(',').map(s => s.trim());
      city  = lp[0] || '';
      state = lp[1] || '';
    }

    // Frequencies (MHz-format decimals in plausible ham range 1–2999 MHz)
    const freqMs = bodyText.match(/\b\d{1,4}\.\d{2,4}\b/g) || [];
    const frequencies = freqMs.filter(f => {
      const mhz = parseFloat(f);
      return mhz >= 1 && mhz <= 2999;
    });
    const bands = [...new Set(
      frequencies.map(f => freqToBand(parseFloat(f) * 1000)).filter(b => b !== 'unknown')
    )];

    const qslInfo         = /\bQSL\b/i.test(bodyText)         ? 'QSL'         : '';
    const certificateInfo = /\bCertificate\b/i.test(bodyText) ? 'Certificate' : '';

    const rawText = liHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const eventId = ([callSign, startIso || startDate, endDate].filter(Boolean).join('_') ||
                    `se_${Date.now()}_${Math.random().toString(36).slice(2)}`).replace(/\s+/g, '_');

    return {
      eventId, title: titleClean, callSign, callSigns: callSign ? [callSign] : [],
      startDate, endDate, startTimeUtc, endTimeUtc,
      city, state, locationText, entity: '',
      frequencies, bands,
      qslInfo, certificateInfo,
      website, description: bodyText,
      source: srcName, sourceUrl: 'https://www.arrl.org/special-event-stations', rawText,
      confidence: 0.95,
      ...computeDateFields(startDate, endDate, startIso, endIso),
      lastUpdated: Date.now(),
    };
  } catch (_) { return null; }
}

// Returns { events, parsed, rejectReasons } for one ARRL results page
function parseArrlSpecialEventsPage(html, srcName) {
  const out = { events: [], parsed: 0, rejectReasons: {} };
  // Use index-based extraction to avoid lazy regex stopping at first nested </div>
  const list2Idx = html.indexOf('class="list2"');
  if (list2Idx < 0) return out;
  const ulStart = html.indexOf('<ul>', list2Idx);
  if (ulStart < 0) return out;
  const ulEnd = html.indexOf('</ul>', ulStart);
  if (ulEnd < 0) return out;
  const ulHtml = html.slice(ulStart + 4, ulEnd);
  const liRe = /<li>([\s\S]*?)<\/li>/gi;
  let m;
  while ((m = liRe.exec(ulHtml)) !== null) {
    out.parsed++;
    const ev = parseSingleSpecialEvent(m[1], srcName);
    if (!ev)               reject(out.rejectReasons, 'unreadable entry');
    else if (!ev.callSign) reject(out.rejectReasons, 'no callsign');
    else                   out.events.push(ev);
  }
  return out;
}

function getArrlPageCount(html, maxPages) {
  const totM = /Results\s+\d+\s+to\s+\d+\s+of\s+(\d+)/i.exec(html);
  if (!totM) return 1;
  return Math.min(Math.ceil(parseInt(totM[1], 10) / 8), maxPages);
}

async function fetchArrlEvents(src, srcName) {
  const maxPages = src.config.maxPages || 10;
  const baseUrl  = src.config.url || ARRL_BASE_URL;
  const total    = { events: [], parsed: 0, rejectReasons: {} };
  const addPage  = (page) => {
    total.parsed += page.parsed;
    for (const [why, n] of Object.entries(page.rejectReasons)) total.rejectReasons[why] = (total.rejectReasons[why] || 0) + n;
    return page.events;
  };

  httpLog(srcName, `Fetching ARRL Special Events page 1…`);
  const page1Html  = await httpGet(baseUrl.replace('PAGENUM', '1'));
  const totalPages = getArrlPageCount(page1Html, maxPages);
  httpLog(srcName, `${totalPages} page(s) to fetch`);
  let allEvents = addPage(parseArrlSpecialEventsPage(page1Html, srcName));
  httpLog(srcName, `Page 1: ${allEvents.length} events`);

  for (let p = 2; p <= totalPages; p++) {
    try {
      await new Promise(r => setTimeout(r, 1500)); // polite delay
      httpLog(srcName, `Fetching page ${p}…`);
      const pageEvents = addPage(parseArrlSpecialEventsPage(await httpGet(baseUrl.replace('PAGENUM', p)), srcName));
      httpLog(srcName, `Page ${p}: ${pageEvents.length} events`);
      allEvents = allEvents.concat(pageEvents);
    } catch (e) {
      httpLog(srcName, `Page ${p} error: ${e.message}`);
      reject(total.rejectReasons, 'page fetch failed');
    }
  }

  // Deduplicate by eventId
  const seen = new Set();
  total.events = allEvents.filter(e => {
    if (seen.has(e.eventId)) { reject(total.rejectReasons, 'listed twice'); return false; }
    seen.add(e.eventId); return true;
  });
  return total;
}

// --- Special Events: 425 DX News (HTML) ---

// Period cell -> dates. Forms seen: "till 31/12", "till 05/01 2027", "26/12-01/01 2027", "28/12",
// "December", "January 2027", "till April 2027", "till ??/01 2027". A year, when printed, belongs
// to the end date; a missing year is inferred. Month-only periods are approximate.
function parse425Period(periodRaw, now = Date.now()) {
  const txt  = String(periodRaw || '').replace(/\s+/g, ' ').trim();
  const till = /^till\b/i.test(txt);
  const nowY = new Date(now).getUTCFullYear();
  const yM   = /\b(20\d{2})\b/.exec(txt);
  const year = yM && Math.abs(parseInt(yM[1], 10) - nowY) <= 2 ? parseInt(yM[1], 10) : 0;  // ignore typos ("2017")
  const body = txt.replace(/\b20\d{2}\b/g, ' ');

  let st = null, en = null, approx = false;   // { mo, day } — day 0 = last day of the month
  const dm = [...body.matchAll(/(\d{1,2}|\?\?)\/(\d{1,2})/g)]
    .map(m => ({ day: m[1] === '??' ? 0 : parseInt(m[1], 10), mo: parseInt(m[2], 10) - 1 }))
    .filter(d => d.mo >= 0 && d.mo <= 11 && d.day <= 31);
  const months = [...body.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/gi)]
    .map(m => MONTH_IDX[m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase()]);
  if (dm.length) {
    if (till)                en = dm[dm.length - 1];
    else if (dm.length >= 2) { st = dm[0]; en = dm[1]; }
    else                     st = en = dm[0];
  } else if (months.length) {
    en = { mo: months[months.length - 1], day: 0 };
    if (!till) st = { mo: months[0], day: 1 };
  }
  if (!st && !en) return { startDate: '', endDate: '', startIso: '', endIso: '', approx: false };

  const lastDay = (y, mo) => new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  const fix = (d) => {
    if (d && d.day === 0) { approx = true; return { mo: d.mo, day: lastDay(year || nowY, d.mo) }; }
    return d;
  };
  if (st && st.day === 0) { st = { mo: st.mo, day: 1 }; approx = true; }
  st = fix(st); en = fix(en);
  const startDate = st ? `${MONTH_ABBR[st.mo]} ${st.day}` : '';
  const endDate   = en ? `${MONTH_ABBR[en.mo]} ${en.day}` : '';

  let startIso = '', endIso = '';
  if (year && en) {
    const eMs = Date.UTC(year, en.mo, en.day);
    endIso = isoOf(eMs);
    if (st) {
      let sMs = Date.UTC(year, st.mo, st.day);
      if (sMs > eMs) sMs = Date.UTC(year - 1, st.mo, st.day);
      startIso = isoOf(sMs);
    }
  } else {
    ({ startIso, endIso } = inferIsoRange(startDate, endDate, now));
  }
  return { startDate, endDate, startIso, endIso, approx };
}

// Each calendar row: <td>period</td><td><p><b>HEADLINE</b></p><code>ENTITY - description</code></td>
// HEADLINE is "CALL[, CALL and CALL]: special callsign" or "CALL: Place (IOTA)". The headline names
// the on-air callsigns; the description also mentions operators and QSL managers, so it is not
// used for callsigns unless the headline has none ("active as CALL" fallback).
// One event is produced per announced callsign.
function parse425DxPage(html, srcName, srcUrl) {
  const out = { events: [], parsed: 0, rejectReasons: {} };
  const seen = new Set();
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch;
  while ((trMatch = trRe.exec(html)) !== null) {
    const rowHtml = trMatch[1];
    if (/<th[^>]*>/i.test(rowHtml)) continue;

    const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    const cells = [];
    let tdMatch;
    while ((tdMatch = tdRe.exec(rowHtml)) !== null) cells.push(tdMatch[1]);
    if (cells.length < 2) continue;

    const periodRaw = cells[0].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
    const opHtml    = cells[1];

    const codeM = /<code[^>]*>([\s\S]*?)<\/code>/i.exec(opHtml);
    if (!codeM) continue;
    out.parsed++;
    try {
      // Words hyphenated across a line break ("his-<br>tory") are rejoined
      const codeText = stripHtml(codeM[1].replace(/([a-z])-\s*<br\s*\/?>\s*/gi, '$1'));
      const headM    = /<b>([\s\S]*?)<\/b>/i.exec(opHtml);
      const headline = headM ? stripHtml(headM[1]) : '';

      // "ENTITY - description" or "TOPIC ---> description"
      const sepM = /\s-{1,3}\s?>\s|\s-\s/.exec(codeText);
      const entity      = sepM ? codeText.slice(0, sepM.index).trim() : '';
      const description = sepM ? codeText.slice(sepM.index + sepM[0].length).trim() : codeText;

      // SE classification — skip regular DXpeditions without SE language
      const colonIdx  = headline.indexOf(':');
      const headLabel = colonIdx >= 0 ? headline.slice(colonIdx + 1) : headline;
      if (!hasSeLanguage(`${headLabel} ${description}`)) { reject(out.rejectReasons, 'DXpedition, not a special event'); continue; }

      // Callsigns: the headline before the colon, split on commas / "and"
      const headCalls = (colonIdx >= 0 ? headline.slice(0, colonIdx) : headline)
        .replace(/\([^)]*\)/g, ' ').split(/,|\band\b|\s-\s|(?<=\/\w+)-/i);
      let callSigns = [...new Set(headCalls.map(normalizeAnnouncedCall).filter(Boolean))];
      if (!callSigns.length) {
        const activeAsM = /active as\s+([A-Z0-9]+(?:\/[A-Z0-9]+)?)/.exec(description);
        const c = activeAsM ? normalizeAnnouncedCall(activeAsM[1]) : '';
        if (c) callSigns = [c];
      }
      if (!callSigns.length) { reject(out.rejectReasons, 'callsign not announced'); continue; } // can't match live spots

      const period = parse425Period(periodRaw);
      const dates  = computeDateFields(period.startDate, period.endDate, period.startIso, period.endIso);
      if (period.approx) dates.dateWarning = dates.dateWarning || 'Dates are approximate (month only)';

      const freqMs = description.match(/\b\d{1,2}\.\d{3}\b/g) || [];
      const frequencies = freqMs.filter(f => { const mhz = parseFloat(f); return mhz >= 1 && mhz <= 30; });
      const bands = [...new Set([
        ...frequencies.map(f => freqToBand(parseFloat(f) * 1000)).filter(b => b !== 'unknown'),
        ...bandsFromText(description.replace(/(\d)\s*metres?\b/gi, '$1m')),
      ])];
      const rawText = `${periodRaw} ${headline} ${codeText}`.replace(/\s+/g, ' ').trim();
      const title   = `${entity && entity.length <= 8 ? entity + ': ' : ''}${cutAtWord(description, SE_TITLE_MAX_CHARS)}`;

      for (const callSign of callSigns) {
        const eventId = `425dx-${callSign}-${dates.startIso || dates.endIso || 'undated'}`;
        if (seen.has(eventId)) { reject(out.rejectReasons, 'listed twice'); continue; }
        seen.add(eventId);
        out.events.push({
          eventId, source: srcName, sourceUrl: srcUrl,
          title, callSign, callSigns,
          startDate: period.startDate, endDate: period.endDate, startTimeUtc: '', endTimeUtc: '',
          city: '', state: '', locationText: entity, entity,
          frequencies, bands,
          qslInfo: /\bQSL\b/i.test(description) ? 'QSL' : '',
          certificateInfo: /\bCertificate\b/i.test(description) ? 'Certificate' : '',
          website: '', description, rawText, confidence: 0.85,
          ...dates,
          lastUpdated: Date.now(),
        });
      }
    } catch (_) { reject(out.rejectReasons, 'unreadable entry'); }
  }
  return out;
}

async function fetch425DxEvents(src, srcName) {
  const url = src.config.url || 'https://www.425dxn.org/index.php?op=wcal';
  httpLog(srcName, `Fetching 425 DX News calendar…`);
  return parse425DxPage(await httpGet(url), srcName, url);
}

// --- Special Events: VA3RJ DX Calendar (HTML) ---

const VA3RJ_URL = 'https://www.qsl.net/va3rj/dx_cal.html';
const VA3RJ_ISO_RE = /(\d{4}-\d{2}-\d{2})(\?)?/;

// One table row per callsign, cells are unclosed <td>s:
//   Call | DXCC (title="288  (UR-UZ) Ukraine") | IOTA | Start YYYY-MM-DD | End YYYY-MM-DD[?] | Comment
// The calendar mixes DXpeditions with special events; only special events are kept.
function parseVa3rjPage(html, srcName, srcUrl) {
  const out = { events: [], parsed: 0, rejectReasons: {} };
  const tblIdx = html.indexOf('summary="DX Calendar"');
  if (tblIdx < 0) return out;
  const tblEnd = html.indexOf('</table>', tblIdx);
  const rows   = html.slice(tblIdx, tblEnd < 0 ? undefined : tblEnd).split(/<tr[^>]*>/i).slice(1);
  const todayLo = isoOf(Date.now() - 30 * DAY_MS);
  const seen = new Set();

  for (const row of rows) {
    const cells = row.split(/<td/i).slice(1).map(c => c.slice(c.indexOf('>') + 1));
    if (cells.length < 6) continue;            // header row uses <th>
    out.parsed++;
    try {
      const callSign = normalizeAnnouncedCall(stripHtml(cells[0]));
      if (!callSign) { reject(out.rejectReasons, 'callsign not announced'); continue; }
      const titleM = /title="([^"]*)"/i.exec(row.split(/<td/i)[2] || '');
      const entity = titleM ? titleM[1].replace(/^\s*\d+\s*\([^)]*\)\s*/, '').trim() : stripHtml(cells[1]);
      const iota   = stripHtml(cells[2]);
      const sM = VA3RJ_ISO_RE.exec(stripHtml(cells[3]));
      const eM = VA3RJ_ISO_RE.exec(stripHtml(cells[4]));
      const startIso = sM ? sM[1] : '';
      const endIso   = eM ? eM[1] : '';
      const description = stripHtml(cells.slice(5).join(' ').replace(/-\s*<br\s*\/?>\s*/gi, '-'));

      if (endIso && endIso < todayLo) { reject(out.rejectReasons, 'already ended'); continue; }

      // Special event when the comment says so, or the callsign itself is an obvious special call
      const baseCall = callSign.split('/').sort((a, b) => b.length - a.length)[0];
      let confidence = 0;
      if (hasSeLanguage(description))                                              confidence = 0.90;
      else if (/\d{3,}/.test(baseCall) || baseCall.length >= 7 || ONE_BY_ONE_RE.test(baseCall)) confidence = 0.80;
      if (!confidence) { reject(out.rejectReasons, 'DXpedition, not a special event'); continue; }

      const eventId = `va3rj-${callSign}-${startIso || endIso}`;
      if (seen.has(eventId)) { reject(out.rejectReasons, 'listed twice'); continue; }
      seen.add(eventId);

      const qslM  = /\bQSL\b.*$/i.exec(description);
      const title = cutAtWord((qslM ? description.slice(0, qslM.index) : description).replace(/[\s.,;:]+$/, ''), SE_VA3RJ_TITLE_MAX_CHARS) || callSign;
      const dates = computeDateFields(displayFromIso(startIso), displayFromIso(endIso), startIso, endIso);
      if (eM && eM[2]) dates.dateWarning = 'End date is approximate';

      out.events.push({
        eventId, source: srcName, sourceUrl: srcUrl,
        title, callSign, callSigns: [callSign],
        startDate: displayFromIso(startIso), endDate: displayFromIso(endIso), startTimeUtc: '', endTimeUtc: '',
        city: '', state: '', entity,
        locationText: iota && !/^none$/i.test(iota) ? `${entity} (${iota})` : entity,
        frequencies: [], bands: bandsFromText(description),
        qslInfo: qslM ? qslM[0].replace(/\s*\[C\]\s*/gi, ' ').trim() : '',
        certificateInfo: /\[C\]|certificate/i.test(description) ? 'Certificate' : '',
        website: '', description,
        rawText: stripHtml(row), confidence,
        ...dates,
        lastUpdated: Date.now(),
      });
    } catch (_) { reject(out.rejectReasons, 'unreadable entry'); }
  }
  return out;
}

async function fetchVa3rjEvents(src, srcName) {
  const url = src.config.url || VA3RJ_URL;
  httpLog(srcName, `Fetching VA3RJ DX Calendar…`);
  return parseVa3rjPage(await httpGet(url), srcName, url);
}

// --- Special Events: source runner (shared by every SE source type) ---

// Each fetcher resolves to { events, parsed, rejectReasons }
const SE_FETCHERS = {
  'special-events-html': fetchArrlEvents,
  '425dx-se':            fetch425DxEvents,
  'va3rj-se':            fetchVa3rjEvents,
};
const isSeSourceType = type => Object.prototype.hasOwnProperty.call(SE_FETCHERS, type);

async function pollSeSource(srcName) {
  const src = sourceStates.get(srcName);
  if (!src || !isSeSourceType(src.type)) return;
  const h = seHealthFor(srcName, src.type);
  h.lastAttempt = Date.now();
  try {
    const { events, parsed, rejectReasons } = await SE_FETCHERS[src.type](src, srcName);
    if (!isCurrentSource(src)) return;   // stopped (Disconnect) while the pages were loading
    // A page that yields no rows at all means the site layout changed — keep the cached events
    if (!parsed) throw new Error(SE_LAYOUT_UNKNOWN_MSG);
    const rejected = Object.values(rejectReasons).reduce((a, n) => a + n, 0);
    Object.assign(h, { status: 'OK', lastRefresh: Date.now(), parsed, accepted: events.length,
                       rejected, rejectReasons, error: '', durationMs: Date.now() - h.lastAttempt });
    httpLog(srcName, `${events.length} special events accepted, ${rejected} rejected (of ${parsed})`);
    specialEventsBySource.set(srcName, events);
    specialEvents = mergeAllSpecialEvents();
    specialEventsLastRefresh = Date.now();
    rescanRecentSpotsForSe();
    Object.assign(src, { status: 'live', detail: '', failedPolls: 0, retryAt: 0 });
  } catch (e) {
    if (!isCurrentSource(src)) return;   // a stopped source reports nothing
    // Fault tolerance: keep showing cached events from this source, flag it in Source Health
    const cached = specialEventsBySource.has(srcName);
    const why = plainNetError(e) + (e.message === SE_LAYOUT_UNKNOWN_MSG && cached ? ' Showing the last list that loaded.' : '');
    Object.assign(h, { status: cached ? 'STALE' : 'FAILED', error: why, durationMs: Date.now() - h.lastAttempt });
    httpLog(srcName, `Error: ${why}`);
    src.status = 'error';
    src.detail = `${why.replace(/\.$/, '')}. ${retryAfterFailedPoll(src)}`;
    broadcast({ type: 'error', data: { message: `${srcName}: ${src.detail}` } });
  }
  broadcastSeState();
  broadcastCompositeStatus();
}

// --- Config files ---

// Write a file so a crash or power loss mid-write can never leave it half-written:
// the content goes to a temp file beside the target, then replaces it in one rename.
function writeFileAtomic(file, content) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rm(tmp, { force: true }, () => {});   // best effort: the original error is what matters
    throw e;
  }
}

// Map with a size cap and an entry lifetime, so lookups cached during a long session
// cannot grow without bound or serve day-old answers.
function makeBoundedCache(maxEntries, ttlMs) {
  const map = new Map();
  return {
    get(key) {
      const hit = map.get(key);
      if (!hit) return undefined;
      if (Date.now() - hit.at > ttlMs) { map.delete(key); return undefined; }
      return hit.value;
    },
    set(key, value) {
      map.delete(key);                                   // re-insert so the newest entry is last
      map.set(key, { value, at: Date.now() });
      if (map.size > maxEntries) map.delete(map.keys().next().value);   // drop the oldest
    },
  };
}

// --- QRZ XML Lookup ---

const ENV_FILE = path.join(__dirname, '.env');

const qrz = {
  username:   '',
  password:   '',
  enabled:    false,
  sessionKey: null,
  cache:      makeBoundedCache(LOOKUP_CACHE_MAX_ENTRIES, LOOKUP_CACHE_TTL_MS),
};

function loadEnvFile() {
  try {
    const text = fs.readFileSync(ENV_FILE, 'utf8');
    const unreadable = [];
    text.split('\n').forEach((line, i) => {
      const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
      if (m) process.env[m[1]] = m[2];
      else if (line.trim() && !line.trim().startsWith('#')) unreadable.push(i + 1);
    });
    // Line numbers only: the values may be the QRZ login and must never reach a log
    if (unreadable.length) console.error(`[qrz] .env: line(s) ${unreadable.join(', ')} are not NAME=value and were ignored`);
  } catch (e) {
    // No .env yet is normal on first run (QRZ simply stays unconfigured); anything else is worth knowing
    if (e.code !== 'ENOENT') console.error('[qrz] could not read .env:', e.message);
  }
  qrz.username = process.env.QRZ_USERNAME || '';
  qrz.password = process.env.QRZ_PASSWORD || '';
  qrz.enabled  = process.env.QRZ_ENABLED === 'true';
}

// Throws when the values cannot be stored or the file cannot be written; in-memory settings
// change only after the file is safely on disk.
function saveEnvFile(username, password, enabled) {
  if (/[\r\n]/.test(username + password)) throw new Error('QRZ username and password cannot contain line breaks');
  const content = [
    `QRZ_USERNAME=${username}`,
    `QRZ_PASSWORD=${password}`,
    `QRZ_ENABLED=${enabled ? 'true' : 'false'}`,
  ].join('\n') + '\n';
  writeFileAtomic(ENV_FILE, content);
  qrz.username   = username;
  qrz.password   = password;
  qrz.enabled    = enabled;
  qrz.sessionKey = null;
}

// --- Saved settings (settings.json) and the installer's setup answers ---

let savedSettings = null;   // null: no settings.json yet (the browser then uploads what it holds)

// Windows tools often put a byte-order mark at the start of a file; JSON.parse refuses it
const readJsonFile = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

// Only the browser's own setting names with text values are kept
function cleanSettings(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [name, value] of Object.entries(obj)) {
    if (SETTINGS_KEY_RE.test(name) && typeof value === 'string') out[name] = value;
  }
  return out;
}

// Throws when the file cannot be written; the in-memory copy changes only after it is saved
function saveSettings(next) {
  const text = JSON.stringify(next, null, 1);
  if (Buffer.byteLength(text) > SETTINGS_MAX_BYTES) {
    const e = new Error('there is too much to save.');
    e.tooBig = true;
    throw e;
  }
  writeFileAtomic(SETTINGS_FILE, text);
  savedSettings = next;
  pskFollowHomeGrid();   // the live feed listens around the Home Grid
}

function loadSettings() {
  try {
    savedSettings = cleanSettings(readJsonFile(SETTINGS_FILE));
    return;
  } catch (e) {
    if (e.code !== 'ENOENT') {
      // A damaged file is set aside, not lost; Spot On then starts from the defaults (or from what
      // the browser still holds) instead of refusing to start.
      console.error('[settings] settings.json could not be read and was set aside as settings.json.damaged:', e.message);
      try { fs.copyFileSync(SETTINGS_FILE, SETTINGS_FILE + '.damaged'); fs.unlinkSync(SETTINGS_FILE); }
      catch (e2) { console.error('[settings] could not set the damaged settings.json aside:', e2.message); }
    }
  }
  try {
    saveSettings(cleanSettings(readJsonFile(DEFAULT_SETTINGS_FILE)));
    console.log('[settings] settings.json created from default-settings.json');
  } catch (e) {
    // No default-settings.json is normal when Spot On was not installed by the installer:
    // the built-in defaults apply and the browser's own copy is uploaded on its first visit.
    if (e.code !== 'ENOENT') console.error('[settings] default-settings.json could not be used:', e.message);
  }
}

function settingsBootScript() {
  return '(function(){var saved=' + JSON.stringify(savedSettings) + ';' +
    'window.spotOnSettingsOnServer=!!saved;if(!saved)return;' +
    'try{var i,k,drop=[];for(i=0;i<localStorage.length;i++){k=localStorage.key(i);' +
    'if(k.indexOf("dxspots_")===0&&!Object.prototype.hasOwnProperty.call(saved,k))drop.push(k);}' +
    'for(i=0;i<drop.length;i++)localStorage.removeItem(drop[i]);' +
    'for(k in saved)if(Object.prototype.hasOwnProperty.call(saved,k)&&localStorage.getItem(k)!==saved[k])localStorage.setItem(k,saved[k]);}' +
    'catch(e){console.error("Spot On could not load the saved settings into this browser:",e);}})();';
}

// Apply what the installer's wizard asked (once), then delete the answers file. Each part is on
// its own: one answer that cannot be used is logged in plain words and never stops the others or
// the server; it can be put right later in Configure.
function applySetupAnswers() {
  let answers;
  try {
    answers = readJsonFile(SETUP_ANSWERS_FILE);
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('[setup] setup-answers.json could not be read:', e.message);
    return;   // no answers file is the normal case
  }
  if (!answers || typeof answers !== 'object') answers = {};
  const text = v => (typeof v === 'string' ? v.trim() : '');

  try {
    const call = text(answers.callsign).toUpperCase();
    const grid = text(answers.homeGrid);
    const next = { ...(savedSettings || {}) };
    if (CALLSIGN_RE.test(call)) { next[SETTING_CALLSIGN] = call; next[SETTING_HOME_CALL] = call; }
    else if (call) console.error('[setup] the callsign typed during setup is not a callsign; set it in Configure');
    if (SETUP_GRID_RE.test(grid)) next[SETTING_HOME_GRID] = grid.slice(0, 2).toUpperCase() + grid.slice(2, 4) + grid.slice(4).toLowerCase();
    else if (grid) console.error('[setup] the grid square typed during setup is not a grid square; set it in Configure');
    saveSettings(next);
  } catch (e) {
    console.error('[setup] could not save the callsign from setup:', e.message);
  }

  try {
    const user = text(answers.qrzUsername);
    const pass = text(answers.qrzPassword);
    if (user && pass) saveEnvFile(user, pass, true);
  } catch (e) {
    console.error('[setup] could not save the QRZ login from setup:', e.message);
  }

  try {
    let defaults = {};
    try { defaults = readJsonFile(DEFAULT_DUPE_FILE); }
    catch (e) { if (e.code !== 'ENOENT') console.error('[setup] default-dupe-config.json could not be read:', e.message); }
    const cfg = {};
    for (const field of ['windowType', 'customValue', 'customUnit']) {
      if (defaults && defaults[field] !== undefined && !dupeSettingProblem(field, defaults[field])) cfg[field] = defaults[field];
    }
    let mdb = text(answers.hrdPath);
    if (mdb.toLowerCase() === DEFAULT_HRD_LOG_PATH.toLowerCase()) mdb = '';
    const problem = mdbPathProblem(mdb);
    if (problem) console.error('[setup] the HRD logbook chosen during setup cannot be used:', problem);
    else {
      cfg.mdbPath = mdb;
      cfg.enabled = answers.hrdEnabled === true;
    }
    saveDupeConfig(cfg);
  } catch (e) {
    console.error('[setup] could not save the HRD logbook settings from setup:', e.message);
  }

  try {
    fs.unlinkSync(SETUP_ANSWERS_FILE);   // it holds the QRZ password; .env has it now
    console.log('[setup] the answers from setup were applied');
  } catch (e) {
    console.error('[setup] setup-answers.json could not be deleted:', e.message);
  }
}

function xmlVal(xml, tag) {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return m ? m[1].trim() : '';
}

// Ask QRZ for a session key with the given login. Throws with QRZ's own message when refused.
async function qrzSessionKey(username, password) {
  const xml = await httpGet(
    `${QRZ_XML_URL}?username=${encodeURIComponent(username)};password=${encodeURIComponent(password)};agent=${QRZ_AGENT}`
  );
  const key = xmlVal(xml, 'Key');
  const err = xmlVal(xml, 'Error');
  if (err) throw new Error(err);
  if (!key) throw new Error('No session key returned');
  return key;
}

async function qrzLogin() {
  qrz.sessionKey = await qrzSessionKey(qrz.username, qrz.password);
}

// Suffixes that say where a station is operating, not who it is: QRZ lists the base callsign
const QRZ_PORTABLE_SUFFIX_RE = /^(P|M|MM|AM|QRP|A|\d)$/;
const looksLikeCallsign = part => /^[A-Z0-9]{3,}$/.test(part) && /\d/.test(part) && /[A-Z]/.test(part);

// The callsign to ask QRZ for first: W1AW/P -> W1AW, W1AW/4 -> W1AW; anything else unchanged
function qrzQueryCall(call) {
  const parts = call.split('/');
  return parts.length === 2 && QRZ_PORTABLE_SUFFIX_RE.test(parts[1]) && looksLikeCallsign(parts[0]) ? parts[0] : call;
}

// One QRZ callsign query (logs in again once when the session has expired). Returns the XML.
async function qrzFetchCall(call) {
  if (!qrz.sessionKey) await qrzLogin();
  const doFetch = () => httpGet(
    `${QRZ_XML_URL}?s=${qrz.sessionKey};callsign=${encodeURIComponent(call)}`
  );
  let xml = await doFetch();
  if (/Session Timeout|Invalid session/i.test(xml)) {
    await qrzLogin();
    xml = await doFetch();
  }
  return xml;
}

// Throws with err.notFound = true and a plain sentence when QRZ has no record of the callsign
async function qrzLookup(call) {
  const cached = qrz.cache.get(call);
  if (cached) return cached;

  let queried = qrzQueryCall(call);
  let xml = await qrzFetchCall(queried);
  let err = xmlVal(xml, 'Error');
  if (err && /not found/i.test(err) && call.includes('/')) {
    // VE3/W1AW, W1AW/VE3, W1AW/P5 ...: try once more with the longest part that looks like a callsign
    const longest = call.split('/').filter(looksLikeCallsign).sort((a, b) => b.length - a.length)[0];
    if (longest && longest !== queried) {
      queried = longest;
      xml = await qrzFetchCall(queried);
      err = xmlVal(xml, 'Error');
    }
  }
  if (err && /not found/i.test(err)) {
    const notFound = new Error(`${call} was not found on QRZ.`);
    notFound.notFound = true;
    throw notFound;
  }
  if (err) throw new Error(err);

  const data = {
    call:    xmlVal(xml, 'call') || queried,
    fname:   xmlVal(xml, 'fname'),
    name:    xmlVal(xml, 'name'),
    city:    xmlVal(xml, 'addr2'),
    state:   xmlVal(xml, 'state'),
    country: xmlVal(xml, 'country'),
    grid:    xmlVal(xml, 'grid'),
    county:  xmlVal(xml, 'county'),
    cqzone:  xmlVal(xml, 'cqzone'),
    ituzone: xmlVal(xml, 'ituzone'),
    url:     `https://www.qrz.com/db/${encodeURIComponent(queried)}`,
  };

  qrz.cache.set(call, data);
  return data;
}

// --- HRD Logbook Dupe Check ---

const DUPE_CONFIG_PATH = path.join(__dirname, 'dupe-config.json');

// Where Ham Radio Deluxe keeps its logbook for the current Windows user (changeable in Configure)
const DEFAULT_HRD_LOG_PATH = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'HRDLLC', 'HRD Logbook', 'HRD My Logbook.mdb');

const DUPE_WINDOWS = {
  '24h':  { ms: 24 * HOUR_MS, label: 'last 24 hours' },
  '48h':  { ms: 48 * HOUR_MS, label: 'last 48 hours' },
  '72h':  { ms: 72 * HOUR_MS, label: 'last 72 hours' },
  '1w':   { ms: 7 * DAY_MS,   label: 'last week' },
  'ever': { ms: Infinity,     label: 'ever' },
};
const DUPE_CUSTOM_UNITS  = { hours: HOUR_MS, days: DAY_MS, weeks: 7 * DAY_MS };
const DUPE_DEFAULT_WINDOW = '24h';
const isDupeWindowType = t => t === 'custom' || Object.prototype.hasOwnProperty.call(DUPE_WINDOWS, t);

// mdbPath '' means "the default path" (DEFAULT_HRD_LOG_PATH), so the default can always be restored
const DUPE_DEFAULTS = {
  enabled:     false,
  mdbPath:     '',
  windowType:  DUPE_DEFAULT_WINDOW,
  customValue: 7,
  customUnit:  'days',
};
let dupeConfig = { ...DUPE_DEFAULTS };
let dupeConfigWarning = '';   // plain text for Configure when the saved settings could not all be used

const hrdLogPath = (cfg = dupeConfig) => cfg.mdbPath || DEFAULT_HRD_LOG_PATH;

// Why an HRD log path cannot be used, as a plain sentence; '' when it can ('' itself = default path)
function mdbPathProblem(p) {
  if (typeof p !== 'string') return 'The HRD logbook path must be text.';
  if (p === '') return '';
  if (/^[\\/]{2}/.test(p)) return 'The HRD logbook must be on this PC, not on a network share. Type a path that starts with a drive letter, like C:\\.';
  if (!/^[A-Za-z]:[\\/]/.test(p) || !isSafeMdbPath(p)) {
    return 'The HRD logbook path must be the full path of a .mdb or .accdb file, starting with a drive letter (for example C:\\...\\HRD My Logbook.mdb).';
  }
  return '';
}

// Why one dupe-check setting cannot be used, as a plain sentence; '' when it is fine
function dupeSettingProblem(field, value) {
  switch (field) {
    case 'enabled':     return typeof value === 'boolean' ? '' : 'Dupe Mode must be either on or off.';
    case 'mdbPath':     return mdbPathProblem(value);
    case 'windowType':  return typeof value === 'string' && isDupeWindowType(value) ? '' : 'Choose a dupe window from the list.';
    case 'customValue': return Number.isInteger(value) && value >= DUPE_CUSTOM_MIN && value <= DUPE_CUSTOM_MAX ? ''
                             : `The custom dupe window must be a whole number from ${DUPE_CUSTOM_MIN} to ${DUPE_CUSTOM_MAX}.`;
    case 'customUnit':  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(DUPE_CUSTOM_UNITS, value) ? ''
                             : 'Choose hours, days or weeks for the custom dupe window.';
    default:            return '';
  }
}

// Each saved setting is checked on its own: a bad one falls back to its default, the rest are kept,
// and Configure is told (configWarning) so the change is not silent.
function loadDupeConfig() {
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(DUPE_CONFIG_PATH, 'utf8'));
  } catch (e) {
    // No file yet is normal on first run; a damaged file falls back to defaults, loudly
    if (e.code === 'ENOENT') return;
    console.error('[dupe] could not read dupe-config.json, using defaults:', e.message);
    dupeConfigWarning = 'The saved dupe-check settings could not be read, so the defaults are in use. Check them and press Save.';
    return;
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) saved = {};
  const reset = [];
  for (const field of Object.keys(DUPE_DEFAULTS)) {
    if (saved[field] === undefined) continue;
    if (dupeSettingProblem(field, saved[field])) reset.push(field);
    else dupeConfig[field] = saved[field];
  }
  if (reset.length) {
    console.error(`[dupe] dupe-config.json: unusable value(s) for ${reset.join(', ')}; defaults used for those`);
    dupeConfigWarning = 'Some saved dupe-check settings could not be used and were reset to their defaults. Check them and press Save.';
  }
}

// Throws when the file cannot be written; the in-memory settings change only after it is saved
function saveDupeConfig(cfg) {
  const next = { ...dupeConfig, ...cfg };
  writeFileAtomic(DUPE_CONFIG_PATH, JSON.stringify(next, null, 2));
  dupeConfig = next;
  dupeConfigWarning = '';
}

// The log path is placed inside a database connection string and a PowerShell script, so it must
// be a plain Access database path with none of the characters that could break out of either.
function isSafeMdbPath(p) {
  // A network (UNC) path would make Windows send this PC's login to whatever server it names
  return typeof p === 'string' && p.length <= 400 && /\.(mdb|accdb)$/i.test(p) && !/[;"\r\n\0]/.test(p) && !/^[\\/]{2}/.test(p);
}

// { ms, label, text } for the configured dupe window. text reads after a sentence:
// "in the last 24 hours", "in the last 3 days", "ever".
function dupeWindow(cfg) {
  let w;
  if (cfg.windowType === 'custom') {
    const count = Number(cfg.customValue) || 7;
    const unit  = Object.prototype.hasOwnProperty.call(DUPE_CUSTOM_UNITS, cfg.customUnit) ? cfg.customUnit : 'days';
    w = { ms: count * DUPE_CUSTOM_UNITS[unit], label: `last ${count} ${count === 1 ? unit.replace(/s$/, '') : unit}` };
  } else {
    w = DUPE_WINDOWS[cfg.windowType] || DUPE_WINDOWS[DUPE_DEFAULT_WINDOW];
  }
  return { ...w, text: w.ms === Infinity ? 'ever' : `in the ${w.label}` };
}

const HRD_MODE_MAP = {
  'CW':     'CW',
  'SSB':    'Voice', 'USB':    'Voice', 'LSB':    'Voice',
  'AM':     'Voice', 'FM':     'Voice', 'DSTAR':  'Voice', 'D-STAR': 'Voice',
  'FT8':    'Digital', 'FT4':  'Digital', 'RTTY':  'Digital',
  'PSK':    'Digital', 'JS8':  'Digital', 'DIGITAL':'Digital',
};

function normalizeHrdMode(mode) {
  if (!mode) return 'Digital';
  const upper = String(mode).trim().toUpperCase();
  return HRD_MODE_MAP[upper] || 'Digital';
}

// Mode as shown on a spot row -> the three classes the dupe check compares (CW / Voice / Digital)
function normalizeSpotMode(mode) {
  if (!mode) return 'Digital';
  const upper = String(mode).trim().toUpperCase();
  if (upper === 'CW') return 'CW';
  if (['VOICE','SSB','USB','LSB','AM','FM','PHONE'].includes(upper)) return 'Voice';
  return 'Digital';
}

// The Access driver's own messages, turned into what the user can do about them
const HRD_NO_PROVIDER_RE = /provider cannot be found|not registered|class not registered|80040154/i;
const HRD_LOCKED_RE      = /already opened exclusively|already in use|could not lock|locked|cannot open or write to the file/i;
const HRD_NOT_DB_RE      = /unrecognized database format|not a valid (database|file)|cannot open a database created with a previous version/i;
const HRD_NO_FILE_RE     = /could not find file|is not a valid path/i;
const HRD_NO_TABLE_RE    = /cannot find the (input )?table|TABLE_HRD_CONTACTS_V01/i;

function hrdOpenProblem(mdbPath, aceError, jetError) {
  const aceMissing = !aceError || HRD_NO_PROVIDER_RE.test(aceError);
  const jetMissing = !jetError || HRD_NO_PROVIDER_RE.test(jetError);
  if (aceMissing && jetMissing) {
    return "The Microsoft Access database driver is not installed. Install 'Microsoft Access Database Engine 2016 Redistributable' (64-bit), then try again.";
  }
  const reason = aceMissing ? jetError : aceError;   // the real error, not "provider not found"
  console.error('[HRD] logbook could not be opened:', reason);
  if (HRD_NO_FILE_RE.test(reason)) return `Your HRD logbook was not found at ${mdbPath}. Check the path in Configure.`;
  if (HRD_LOCKED_RE.test(reason)) {
    return `Your HRD logbook at ${mdbPath} is locked by another program or Windows did not allow reading it. Close any program that has it open on its own and try again.`;
  }
  if (HRD_NOT_DB_RE.test(reason)) {
    return `The file at ${mdbPath} is not a valid Access database, so it cannot be your HRD logbook. Check the path in Configure.`;
  }
  return `The logbook could not be read: ${reason}`;
}

async function queryHrdContacts(call) {
  const mdbPath = hrdLogPath();
  const pathProblem = mdbPathProblem(mdbPath);
  if (pathProblem) throw new Error(pathProblem);
  if (!fs.existsSync(mdbPath)) throw new Error(`Your HRD logbook was not found at ${mdbPath}. Check the path in Configure.`);

  // Sanitize inputs for embedding in a PowerShell script string
  const safeCall  = call.toUpperCase().replace(/[^A-Z0-9/\-]/g, '');

  // PowerShell script — uses ADODB COM object + ConvertTo-Json (PS 5.1+)
  // Table is TABLE_HRD_CONTACTS_V01; COL_TIME_ON holds full datetime; COL_FREQ is in Hz.
  // The path arrives in an environment variable (never pasted into the script text), and the
  // output is UTF-8 so a path or message with accents (é, ü) comes back unmangled.
  const ps1 = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$hrdPath = $env:SPOTON_HRD_PATH
try {
  $conn = New-Object -ComObject ADODB.Connection
  # Mode=17 = adModeRead(1) | adModeShareDenyNone(16)
  # Opens read-only without holding any locks, so HRD can keep writing concurrently.
  $opened = $false
  $aceError = ''
  # The ACE provider is tried first; when it is not installed the Jet provider below is used instead.
  # Both errors are reported, so Node can tell "driver missing" from "file locked / not a database".
  try { $conn.Open("Provider=Microsoft.ACE.OLEDB.12.0;Data Source=$hrdPath;Mode=17;Jet OLEDB:Database Locking Mode=0"); $opened = $true }
  catch { $aceError = $_.Exception.Message }
  if (-not $opened) {
    try { $conn.Open("Provider=Microsoft.Jet.OLEDB.4.0;Data Source=$hrdPath;Mode=17;Jet OLEDB:Database Locking Mode=0") }
    catch {
      Write-Output (ConvertTo-Json @{openError=@{ace=$aceError; jet=$_.Exception.Message}} -Compress)
      exit
    }
  }
  $sql = "SELECT COL_CALL,COL_BAND,COL_MODE,COL_FREQ,COL_TIME_ON FROM TABLE_HRD_CONTACTS_V01 WHERE COL_CALL='${safeCall}' ORDER BY COL_TIME_ON DESC"
  $rs = $conn.Execute($sql)
  $rows = [System.Collections.Generic.List[object]]::new()
  while (-not $rs.EOF) {
    $freqHz = [double]"$($rs.Fields('COL_FREQ').Value)"
    $rows.Add([PSCustomObject]@{
      call   = [string]$rs.Fields('COL_CALL').Value
      band   = [string]$rs.Fields('COL_BAND').Value
      mode   = [string]$rs.Fields('COL_MODE').Value
      timeOn = [string]$rs.Fields('COL_TIME_ON').Value
      freqMhz = [string][math]::Round($freqHz / 1000000, 4)
    })
    $rs.MoveNext()
  }
  $rs.Close(); $conn.Close()
  Write-Output (ConvertTo-Json @{contacts=$rows.ToArray()} -Compress -Depth 3)
} catch {
  Write-Output (ConvertTo-Json @{error=$_.Exception.Message} -Compress)
}
`;

  return new Promise((resolve, reject) => {
    // Unpredictable name + exclusive create: another program cannot pre-plant or swap the script
    const tmp = path.join(os.tmpdir(), `spoton_hrd_${crypto.randomBytes(8).toString('hex')}.ps1`);
    // With a byte-order mark Windows PowerShell 5.1 reads the script as UTF-8 (without one it
    // assumes the ANSI code page, which breaks any non-ASCII character in it).
    try { fs.writeFileSync(tmp, '﻿' + ps1, { encoding: 'utf8', flag: 'wx' }); }
    catch (e) { return reject(new Error('The dupe check could not start: a temporary file could not be written (' + e.message + ').')); }

    // execFile passes arguments directly (no command shell). ExecutionPolicy Bypass applies to
    // this one process only and is needed because the generated script is unsigned.
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmp];
    const env  = { ...process.env, SPOTON_HRD_PATH: mdbPath };
    execFile('powershell', args, { timeout: HRD_QUERY_TIMEOUT_MS, encoding: 'utf8', windowsHide: true, env }, (err, stdout, stderr) => {
      fs.unlink(tmp, (unlinkErr) => {
        if (unlinkErr) console.error('[HRD] could not remove temp script:', unlinkErr.message);
      });
      if (stderr && stderr.trim()) console.error('[HRD] stderr:', stderr.trim());
      const out = (stdout || '').replace(/^﻿/, '').trim();
      if (!out) {
        if (err && err.killed) {
          return reject(new Error(`The logbook did not answer within ${HRD_QUERY_TIMEOUT_MS / 1000} seconds. Try again; if it keeps happening, restart Ham Radio Deluxe.`));
        }
        const detail = err ? (stderr || '').trim() || err.message : 'Windows PowerShell gave no answer';
        return reject(new Error('The logbook could not be read: ' + detail));
      }
      let result;
      try { result = JSON.parse(out); }
      catch (e) {
        console.error('[HRD] unexpected answer from PowerShell:', e.message, out.slice(0, 300));
        return reject(new Error('The logbook could not be read: the database gave an answer Spot On does not understand.'));
      }
      if (result.openError) return reject(new Error(hrdOpenProblem(mdbPath, result.openError.ace, result.openError.jet)));
      if (result.error) {
        return reject(new Error(HRD_NO_TABLE_RE.test(result.error)
          ? `The file at ${mdbPath} is an Access database but not an HRD logbook (it has no HRD contacts table). Check the path in Configure.`
          : `The logbook could not be read: ${result.error}`));
      }
      resolve(result.contacts || []);
    });
  });
}

// Dupe checks run one at a time (each one starts a PowerShell and opens the logbook). A check for a
// callsign that is already waiting or running shares that one's answer instead of queueing again.
let hrdQueueTail = Promise.resolve();
const hrdPending = new Map();   // "path|CALL" -> promise of contacts

function queuedHrdQuery(call) {
  const key = `${hrdLogPath()}|${call}`;
  if (hrdPending.has(key)) return hrdPending.get(key);
  if (hrdPending.size >= HRD_QUEUE_MAX) {
    return Promise.reject(new Error('Too many dupe checks are waiting. Wait a few seconds and try again.'));
  }
  const job = hrdQueueTail.then(() => queryHrdContacts(call));
  hrdPending.set(key, job);
  // The next check waits for this one to end either way; its own caller receives any error
  hrdQueueTail = job.then(() => undefined, () => undefined);
  job.then(() => hrdPending.delete(key), () => hrdPending.delete(key));
  return job;
}

// Parse HRD COL_TIME_ON: "MM/DD/YYYY HH:MM:SS" (stored as UTC). Returns 0 when unreadable.
function parseHrdDate(timeOn) {
  const m = String(timeOn || '').trim().match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return 0;
  return new Date(`${m[3]}-${m[1]}-${m[2]}T${m[4]}:${m[5]}:${m[6]}Z`).getTime() || 0;
}

// --- Source requests from the browser ---

const isTelnetType = type => type === 'telnet' || type === 'rbn-telnet';

const cleanCallsign = raw => {
  const call = String(raw || '').trim().toUpperCase();
  return CALLSIGN_RE.test(call) ? call : '';
};

// Check a source definition sent by the browser and return a clean copy holding only the
// fields the server uses. Returns { config } or { problem } (a plain-English reason).
function sanitizeSource(raw) {
  if (!raw || typeof raw !== 'object') return { problem: 'not a source definition' };
  const name = String(raw.name || '').trim().slice(0, SOURCE_NAME_MAX_LENGTH);
  const type = String(raw.type || '');
  if (!name) return { problem: 'source has no name' };

  if (isTelnetType(type)) {
    const host = String(raw.host || '').trim();
    const port = Number(raw.port);
    if (!HOSTNAME_RE.test(host))                               return { problem: `${name}: host name is not valid` };
    if (!Number.isInteger(port) || port < 1 || port > 65535)   return { problem: `${name}: port must be 1-65535` };
    return { config: { name, type, host, port } };
  }

  if (pollerFor(type)) {
    const url = String(raw.url || '').trim();
    if (!/^https?:\/\/\S+$/i.test(url)) return { problem: `${name}: address must start with http:// or https://` };
    const fallback    = isSeSourceType(type) ? SE_DEFAULT_POLL_SECONDS : SPOT_DEFAULT_POLL_SECONDS;
    const wanted      = Number(raw.pollSeconds) || fallback;
    const pollSeconds = Math.min(MAX_POLL_SECONDS, Math.max(MIN_POLL_SECONDS, Math.round(wanted)));
    const config = { name, type, url, pollSeconds };
    const maxPages = parseInt(raw.maxPages, 10);
    if (maxPages > 0) config.maxPages = Math.min(maxPages, SE_MAX_PAGES_LIMIT);
    return { config };
  }

  return { problem: `${name}: unknown source type "${type}"` };
}

// Start one validated source. An instance already running under the same name is stopped first,
// so it can never be orphaned (its socket left open with nothing able to close it).
function startSource(config, callsign) {
  const existing = sourceStates.get(config.name);
  if (existing) { stopSource(existing); sourceStates.delete(config.name); }
  if      (config.type === 'telnet')     openTelnetSource(config, callsign);
  else if (config.type === 'rbn-telnet') openRbnSource(config, callsign);
  else                                   startPolledSource(config);
}

// --- Express app ---

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

// --- Request gate: only Spot On's own page may use the API and the WebSocket ---
// Any web page open in the browser could otherwise send requests to this local server (simple
// text/plain POSTs need no permission) or, through DNS rebinding, read its answers.
const LOOPBACK_NAMES = ['localhost', '127.0.0.1', '[::1]'];
const LAN_MODE = !['127.0.0.1', 'localhost', '::1'].includes(HOST);   // SPOTON_HOST set: explicit opt-in
const REFUSED_ORIGIN_MESSAGE = 'Refused: this request did not come from the Spot On page. Use Spot On in its own browser tab.';
const REFUSED_TYPE_MESSAGE   = 'Refused: Spot On only accepts requests sent by its own page.';

// Host header names this server (blocks DNS rebinding). In LAN mode any name is accepted.
function isAllowedHost(hostHeader) {
  if (LAN_MODE) return true;
  const host = String(hostHeader || '').toLowerCase();
  return LOOPBACK_NAMES.some(name => host === `${name}:${PORT}` || (PORT === 80 && host === name));
}

// No Origin header (curl, the launcher, Node) is allowed; a browser's Origin must be this server itself
function isOwnOrigin(origin, hostHeader, fetchSite) {
  if (fetchSite === 'cross-site') return false;
  if (origin === undefined) return true;
  return String(origin).toLowerCase() === `http://${String(hostHeader || '').toLowerCase()}`;
}

app.use('/api', (req, res, next) => {
  if (!isAllowedHost(req.headers.host) || !isOwnOrigin(req.headers.origin, req.headers.host, req.headers['sec-fetch-site'])) {
    return res.status(403).json({ error: REFUSED_ORIGIN_MESSAGE });
  }
  // A POST that carries a body must say it is JSON (a page cannot send that cross-site without permission)
  const hasBody = Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'] !== undefined;
  if (req.method !== 'GET' && req.method !== 'HEAD' && hasBody && !req.is('application/json')) {
    return res.status(415).json({ error: REFUSED_TYPE_MESSAGE });
  }
  next();
});
// The body is read only after the gate: a refused request gets its 403/415, never a 400/413 about its body
app.use(express.json({ limit: JSON_BODY_LIMIT }));

// One throttle per manual-refresh route: busy() is true within minMs of the last mark(). A refresh
// that then failed calls failed(): the site was not loaded, so a retry is allowed after only
// REFRESH_RETRY_GUARD_MS (a short guard against a stuck button), not the full minMs.
function makeThrottle(minMs) {
  let lastAt = 0, waitMs = minMs;
  return {
    busy:   () => Date.now() - lastAt < waitMs,
    mark:   () => { lastAt = Date.now(); waitMs = minMs; },
    failed: () => { waitMs = Math.min(minMs, REFRESH_RETRY_GUARD_MS); },
  };
}

app.post('/api/connect', (req, res) => {
  const { sources } = req.body || {};
  const callsign = cleanCallsign((req.body || {}).callsign);
  if (!callsign)                                return res.status(400).json({ error: 'A valid callsign is required' });
  if (!Array.isArray(sources) || !sources.length) return res.status(400).json({ error: 'At least one source is required' });
  if (sources.length > MAX_SOURCES)             return res.status(400).json({ error: `Too many sources (limit ${MAX_SOURCES})` });

  const configs = [], problems = [];
  for (const raw of sources) {
    const { config, problem } = sanitizeSource(raw);
    if (!config) problems.push(problem);
    // Names identify running sources: a second source with the same name (after the name is cut
    // to SOURCE_NAME_MAX_LENGTH) would replace the first and leave its connection orphaned
    else if (configs.some(c => c.name === config.name)) {
      problems.push(`there are two sources named "${config.name}" — give each source its own name in Configure`);
    } else configs.push(config);
  }
  if (!configs.length) return res.status(400).json({ error: `No usable sources: ${problems.join('; ')}` });

  // Connect replaces the sources it manages. An RBN feed is started and stopped from its own
  // tab, so one that is running and not part of this request is left alone (it used to be
  // silently dropped here, leaving the RBN tab showing spots from a feed that had stopped).
  const requested = new Set(configs.map(c => c.name));
  for (const [name, src] of sourceStates) {
    if (src.type === 'rbn-telnet' && !requested.has(name)) continue;
    stopSource(src);
    sourceStates.delete(name);
  }

  broadcast({ type: 'console', data: { line: `Starting: ${configs.map(s => `${s.name}(${s.type})`).join(', ')}`, parsed: false, source: '' } });
  for (const problem of problems) broadcast({ type: 'error', data: { message: `Source skipped — ${problem}` } });
  for (const config of configs) startSource(config, callsign);
  broadcastCompositeStatus();
  res.json({ status: 'connecting', started: configs.length, skipped: problems });
});

app.post('/api/disconnect', (_req, res) => {
  stopAllSources();
  res.json({ status: 'disconnected' });
});

app.post('/api/source/start', (req, res) => {
  const callsign = cleanCallsign((req.body || {}).callsign);
  if (!callsign) return res.status(400).json({ error: 'A valid callsign is required' });
  const { config, problem } = sanitizeSource((req.body || {}).source);
  if (!config) return res.status(400).json({ error: problem });
  // A source that failed (or is waiting to reconnect) is not running: Start replaces it now
  const existing = sourceStates.get(config.name);
  if (existing && existing.status !== 'error') return res.json({ status: 'already_running' });
  if (!existing && sourceStates.size >= MAX_SOURCES) {
    return res.status(400).json({ error: `Spot On can run at most ${MAX_SOURCES} sources at once. Stop one first.` });
  }
  startSource(config, callsign);
  res.json({ status: 'starting' });
});

app.post('/api/source/stop', (req, res) => {
  const { name } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name required' });
  const src = sourceStates.get(name);
  if (!src) return res.json({ status: 'not_running' });
  stopSource(src);
  sourceStates.delete(name);
  broadcastCompositeStatus();
  res.json({ status: 'stopped' });
});

// The saved settings as a small script the page loads before its own: it puts them into the
// browser's storage, so every browser on this PC starts from the same settings. Under /api so the
// request gate keeps other web sites from reading it.
app.get('/api/settings.js', (_req, res) => {
  res.type('application/javascript').set('Cache-Control', 'no-store').send(settingsBootScript());
});

// The page reports each setting it stores or removes: { set: { name: text }, remove: [name] }
app.post('/api/settings', (req, res) => {
  const body = req.body || {};
  const set = body.set === undefined ? {} : body.set;
  const remove = body.remove === undefined ? [] : body.remove;
  if (!set || typeof set !== 'object' || Array.isArray(set) || !Array.isArray(remove)) {
    return res.status(400).json({ error: 'The settings could not be saved: the request was not understood.' });
  }
  const next = { ...(savedSettings || {}) };
  for (const [name, value] of Object.entries(set)) {
    if (!SETTINGS_KEY_RE.test(name) || typeof value !== 'string') {
      return res.status(400).json({ error: `The setting "${String(name).slice(0, 60)}" is not one Spot On keeps.` });
    }
    next[name] = value;
  }
  for (const name of remove) delete next[name];
  try {
    saveSettings(next);
    res.json({ ok: true });
  } catch (e) {
    console.error('[settings] could not save settings.json:', e.message);
    res.status(e.tooBig ? 413 : 500).json({ error: `Your settings could not be saved: ${e.message}` });
  }
});

// Identifies this server to the launcher, which stops an old copy only when it answers as Spot On
// (and then only that process, by its pid) — never another program that happens to hold the port.
app.get('/api/ping', (_req, res) => {
  res.json({ app: APP_ID, pid: process.pid });
});

app.get('/api/version', (_req, res) => {
  res.json({ version: APP_VERSION });
});

// The newest published version, from the releases list of Spot On's own project page.
// Answers { current, latest, newer, downloadUrl, pageUrl, notes }.
function parseLatestRelease(data) {
  const latest = String((data && data.tag_name) || '').replace(/^v/, '');
  if (!VERSION_RE.test(latest)) throw new Error('The update site sent something that is not the expected data');
  const ours = url => (typeof url === 'string' && url.startsWith(UPDATE_DOWNLOAD_PREFIX)) ? url : '';
  const asset = (Array.isArray(data.assets) ? data.assets : []).find(a => a && UPDATE_INSTALLER_RE.test(String(a.name || '')) && ours(a.browser_download_url));
  return {
    latest,
    downloadUrl: asset ? asset.browser_download_url : '',
    fileName:    asset ? asset.name : '',
    pageUrl:     ours(data.html_url),
    notes:       String(data.body || '').slice(0, UPDATE_NOTES_MAX_CHARS),
  };
}
let updateCache = null;             // { at, release }
app.get('/api/update-check', async (_req, res) => {
  try {
    if (!updateCache || Date.now() - updateCache.at > UPDATE_CACHE_MS) {
      const text = await httpGet(UPDATE_RELEASE_API_URL, { Accept: 'application/vnd.github+json' });
      updateCache = { at: Date.now(), release: parseLatestRelease(parseFeedJson(text)) };
      httpLog('Updates', `Newest published version is ${updateCache.release.latest}; this is ${APP_VERSION || 'not known'}`);
    }
    const order = compareVersions(updateCache.release.latest, APP_VERSION);
    res.json({ current: APP_VERSION, ...updateCache.release, newer: order === null ? null : order > 0 });
  } catch (e) {
    httpLog('Updates', `Check failed: ${e.message}`);
    res.status(502).json({ error: `Spot On could not check for a newer version. ${e.message}.` });
  }
});

app.get('/api/qrz/status', (_req, res) => {
  res.json({ enabled: qrz.enabled, configured: !!(qrz.username && qrz.password) });
});

app.post('/api/qrz/credentials', (req, res) => {
  const { username = '', password = '', enabled = qrz.enabled } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'The QRZ username and password must be text.' });
  }
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'QRZ lookups must be either on or off.' });
  // Stray spaces from copy-and-paste are the usual reason a correct login is refused
  const finalUser = username.trim() || qrz.username;
  const finalPass = password.trim() || qrz.password;
  if (!finalUser || !finalPass) {
    return res.status(400).json({ error: enabled
      ? 'QRZ lookups need your QRZ login. Enter both your QRZ username and password, then save.'
      : 'Enter both your QRZ username and password.' });
  }
  try {
    saveEnvFile(finalUser, finalPass, enabled);
  } catch (e) {
    return res.status(500).json({ error: `QRZ settings were not saved: ${e.message}` });
  }
  res.json({ ok: true, enabled: qrz.enabled, configured: !!(qrz.username && qrz.password) });
});

// Tests the login typed in Configure when one is sent (blank fields fall back to the saved
// values), so Test Login works before Save. Nothing is stored by a test.
const qrzTestThrottle = makeThrottle(QRZ_TEST_MIN_MS);

app.post('/api/qrz/test', async (req, res) => {
  const { username = '', password = '' } = req.body || {};
  const user = String(username).trim() || qrz.username;
  const pass = String(password).trim() || qrz.password;
  if (!user || !pass) {
    return res.status(400).json({ error: 'Enter both your QRZ username and password.' });
  }
  if (qrzTestThrottle.busy()) {
    return res.status(429).json({ error: 'Tested a moment ago — please wait a few seconds and try again.' });
  }
  qrzTestThrottle.mark();
  try {
    const key = await qrzSessionKey(user, pass);
    if (user === qrz.username && pass === qrz.password) qrz.sessionKey = key;
    res.json({ ok: true, saved: user === qrz.username && pass === qrz.password });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/qrz/lookup', async (req, res) => {
  const call = String(req.query.call || '').trim().toUpperCase();
  if (!call) return res.status(400).json({ error: 'call is required' });
  if (!CALLSIGN_RE.test(call)) return res.status(400).json({ error: 'Not a valid callsign' });
  if (!qrz.enabled) return res.status(403).json({ error: 'QRZ lookup is disabled' });
  if (!qrz.username || !qrz.password) return res.status(403).json({ error: 'QRZ credentials not configured' });
  try { res.json(await qrzLookup(call)); }
  catch (e) { res.status(e.notFound ? 404 : 500).json({ error: e.message }); }
});

// Park detail lookups: validate the reference, fetch once, remember the answer
function referenceLookupRoute(route, refPattern, urlFor) {
  const cache = makeBoundedCache(LOOKUP_CACHE_MAX_ENTRIES, LOOKUP_CACHE_TTL_MS);
  app.get(route, async (req, res) => {
    const ref = String(req.query.ref || '').trim().toUpperCase();
    if (!ref) return res.status(400).json({ error: 'ref is required' });
    if (!refPattern.test(ref)) return res.status(400).json({ error: 'Invalid reference' });
    const cached = cache.get(ref);
    if (cached) return res.json(cached);
    try {
      const data = parseFeedJson(await httpGet(urlFor(ref)));
      cache.set(ref, data);
      res.json(data);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
}

// POTA reference: PROGRAM-NUMBER, e.g. US-1234
referenceLookupRoute('/api/pota/park',   /^[A-Z0-9]{1,6}-[A-Z0-9]{1,8}$/,  ref => `${POTA_PARK_URL}${encodeURIComponent(ref)}`);

// mdbPath is the saved path ('' = the default); defaultMdbPath says what the default is;
// windowText is the saved window in words; configWarning is set when saved settings were unusable.
app.get('/api/dupe-config', (_req, res) => {
  const { enabled, mdbPath, windowType, customValue, customUnit } = dupeConfig;
  res.json({ enabled, mdbPath, defaultMdbPath: DEFAULT_HRD_LOG_PATH, windowType, customValue, customUnit,
             windowText: dupeWindow(dupeConfig).text, configWarning: dupeConfigWarning });
});

// Partial updates are fine (the header checkbox sends only `enabled`); every field that is sent
// must have the right type and a usable value, or nothing is saved.
app.post('/api/dupe-config', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const next = { ...dupeConfig };
  for (const field of Object.keys(DUPE_DEFAULTS)) {
    if (body[field] === undefined) continue;
    const value = field === 'mdbPath' && typeof body[field] === 'string' ? body[field].trim() : body[field];
    const problem = dupeSettingProblem(field, value);
    if (problem) return res.status(400).json({ error: problem });
    next[field] = value;
  }
  // Turning dupe checking on needs a logbook that is really there
  if (next.enabled && !fs.existsSync(hrdLogPath(next))) {
    return res.status(400).json({ error: `Your HRD logbook was not found at ${hrdLogPath(next)}. Check the path in Configure.` });
  }
  try {
    saveDupeConfig(next);
  } catch (e) {
    return res.status(500).json({ error: `Dupe-check settings were not saved: ${e.message}` });
  }
  res.json({ ok: true, mdbPath: dupeConfig.mdbPath, windowText: dupeWindow(dupeConfig).text });
});

// windowType absent or 'config' = the window saved in Configure; any other window type overrides it.
// The answer says which window was used: windowType, windowFrom ('config' / 'panel'), windowText.
app.post('/api/dupe-check', async (req, res) => {
  const { call, band, mode, windowType } = req.body || {};
  const callUpper = typeof call === 'string' ? call.trim().toUpperCase() : '';
  if (!callUpper) return res.status(400).json({ error: 'Type a callsign to check.' });
  if (!CALLSIGN_RE.test(callUpper)) return res.status(400).json({ error: 'That does not look like a callsign.' });
  if (!dupeConfig.enabled) return res.status(403).json({ error: 'Dupe checking is turned off. Tick Dupe Mode (top of the window) or enable it in Configure.' });
  const useSaved = windowType === undefined || windowType === null || windowType === '' || windowType === 'config';
  if (!useSaved && !(typeof windowType === 'string' && isDupeWindowType(windowType))) {
    return res.status(400).json({ error: 'Choose a dupe window from the list.' });
  }

  try {
    const contacts = await queuedHrdQuery(callUpper);
    const nowMs    = Date.now();
    const effCfg   = useSaved ? dupeConfig : { ...dupeConfig, windowType };
    const { ms: windowMs, label, text: windowText } = dupeWindow(effCfg);
    const spotMode = mode ? normalizeSpotMode(mode) : '';  // '' = any mode

    const results = contacts.map(c => {
      const hrdNorm      = normalizeHrdMode(c.mode);
      const bandMatch    = !band    || (c.band && c.band.toLowerCase() === String(band).toLowerCase());
      const modeMatch    = !spotMode || hrdNorm === spotMode;
      const qsoMs        = parseHrdDate(c.timeOn);
      const withinWindow = windowMs === Infinity ? true : (nowMs - qsoMs) <= windowMs;
      const isDupe       = bandMatch && modeMatch && withinWindow;
      const workedBefore = bandMatch && modeMatch && !withinWindow;
      return { ...c, hrdNorm, bandMatch, modeMatch, withinWindow, isDupe, workedBefore, qsoMs };
    });

    const hasDupe      = results.some(r => r.isDupe);
    const workedBefore = !hasDupe && results.some(r => r.bandMatch && r.modeMatch);
    const bandStr      = band     || 'any band';
    const modeStr      = spotMode || 'any mode';

    let statusMsg;
    if      (hasDupe)      statusMsg = `DUPE: ${callUpper} already worked on ${bandStr} ${modeStr}${windowMs === Infinity ? '' : ' ' + windowText}`;
    else if (workedBefore) statusMsg = `WORKED BEFORE: ${callUpper} worked on ${bandStr} ${modeStr}, but not ${windowText}`;
    else                   statusMsg = `NOT A DUPE: ${callUpper} not worked on ${bandStr} ${modeStr} ${windowText}`;

    res.json({ call: callUpper, band, mode: spotMode, windowType: effCfg.windowType, windowFrom: useSaved ? 'config' : 'panel',
               windowLabel: label, windowText, hasDupe, workedBefore, statusMsg, contacts: results });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/special-events', (_req, res) => {
  res.json(seStatePayload());
});

const seRefreshThrottle = makeThrottle(SE_MANUAL_REFRESH_MIN_MS);

app.post('/api/special-events/refresh', async (_req, res) => {
  if (seRefreshThrottle.busy()) return res.status(429).json({ error: THROTTLED_MESSAGE });
  // Each source polls now and its timer restarts from this poll (soon again if it fails)
  const polls = [...sourceStates.values()].filter(src => isSeSourceType(src.type)).map(runPollLoop);
  if (!polls.length) return res.status(400).json({ error: 'No Special Events source is running. Press Connect first.' });
  seRefreshThrottle.mark();
  Promise.all(polls).then(results => { if (results.includes(false)) seRefreshThrottle.failed(); },
                          e => console.error('[se] refresh error:', e.message));
  res.json({ status: 'refreshing' });
});

const skimmersRefreshThrottle = makeThrottle(SKIMMERS_MANUAL_REFRESH_MIN_MS);

app.post('/api/rbn/refresh-skimmers', (_req, res) => {
  if (skimmersRefreshThrottle.busy()) return res.status(429).json({ error: THROTTLED_MESSAGE });
  skimmersRefreshThrottle.mark();
  // re-read the RBN skimmer directory (locations); pollRbnSkimmers reports its own failure and answers 0
  pollRbnSkimmers().then(count => { if (!count) skimmersRefreshThrottle.failed(); });
  let count = 0;
  for (const [name, src] of sourceStates) {
    if (src.type === 'rbn-telnet' && src.status === 'live') {
      issueShSkimmer(name);
      count++;
    }
  }
  res.json({ issued: count });
});

// --- Propagation data (HamQSL solar XML) ---

function parsePropXml(xml) {
  const sfi = xmlVal(xml, 'solarflux');
  const ssn = xmlVal(xml, 'sunspots');
  if (!sfi && !ssn) return null;
  // A missing value stays null so the dashboard shows it as unknown, never as zero
  const num = (tag, parse) => {
    const n = parse(xmlVal(xml, tag));
    return Number.isFinite(n) ? n : null;
  };
  return {
    ssn:    num('sunspots',  v => parseInt(v, 10)),
    sfi:    num('solarflux', v => parseInt(v, 10)),
    aIndex: num('aindex',    v => parseInt(v, 10)),
    kIndex: num('kindex',    parseFloat),
    xRay:   xmlVal(xml, 'xray') || null,
    bands:  parsePropBands(xml),
    eSkip:  parsePropESkip(xml),
    fetched: Date.now(),
  };
}

// The feed's own band forecast: { '80m-40m': { day: 'Good', night: 'Fair' }, '30m-20m': … }.
// Only the three words the feed uses are accepted; a group or time it does not give is left out.
function parsePropBands(xml) {
  const bands = {};
  for (const m of String(xml).matchAll(/<band\s+name="([^"]{1,20})"\s+time="(day|night)"\s*>\s*([A-Za-z]{1,10})\s*<\/band>/g)) {
    if (!PROP_BAND_CONDITIONS.includes(m[3])) continue;
    (bands[m[1]] = bands[m[1]] || {})[m[2]] = m[3];
  }
  return bands;
}

// The feed's 6-metre sporadic-E note for North America ("Band Closed", "50MHz ES"…), or null
function parsePropESkip(xml) {
  const m = /<phenomenon\s+name="E-Skip"\s+location="north_america"\s*>([^<]{1,40})<\/phenomenon>/.exec(String(xml));
  return m ? m[1].trim() : null;
}

// Health of the solar feed, sent as `propagation_status` after every fetch and to new browsers:
// { ok, error (plain text, '' when ok), lastGoodAt (ms, 0 = never) }. null until the first fetch.
let propStatus = null;

async function pollPropData() {
  try {
    const parsed = parsePropXml(await httpGet(HAMQSL_SOLAR_URL));
    if (!parsed) throw new Error('The solar data page was not in the expected layout');
    propData = parsed;
    propStatus = { ok: true, error: '', lastGoodAt: parsed.fetched };
    broadcast({ type: 'propagation', data: propData });
  } catch (e) {
    // The last good values stay on screen (they carry their own fetch time); say why they are not fresh
    const why = e.message || e.code || 'site could not be reached';
    console.error('[prop] fetch error:', why);
    httpLog('Propagation', `Solar data not updated: ${why}`);
    propStatus = { ok: false, error: why, lastGoodAt: propData ? propData.fetched : 0 };
  }
  broadcast({ type: 'propagation_status', data: propStatus });
}

// --- RBN skimmer directory (reversebeacon.net status page) ---
// RBN spots carry no location, so skimmer grids come from the network's own node list:
// one <tr> per skimmer with callsign (including -N suffix), 6-char grid, DXCC prefix and continent.
// Fetched at startup and every 6 hours (not tied to Connect); cached list sent to new WS clients.

const RBN_SKIMMER_URL     = 'https://www.reversebeacon.net/cont_includes/status.php?t=skt';
const RBN_SKIMMER_POLL_MS = 6 * 60 * 60 * 1000;
let rbnSkimmers = [];            // [{ call, grid, dxcc, country, cont }]
let rbnSkimmersLastFetch = 0;

function parseRbnSkimmerPage(html) {
  const out = [];
  const seen = new Set();
  for (const row of html.split(/<tr[\s>]/i).slice(1)) {
    const callM = /[?&]c=([^&"]+)&(?:amp;)?t=de/i.exec(row);
    const gridM = /<td[^>]*>\s*([A-R]{2}\d{2}(?:[A-X]{2})?)\s*<\/td>/i.exec(row);
    if (!callM || !gridM) continue;
    const call = decodeURIComponent(callM[1]).trim().toUpperCase();
    if (!call || seen.has(call)) continue;
    seen.add(call);
    const dxccM = /title="([^"]*?)\s+-\s+show spots from this dxcc"[^>]*>\s*([^<\s]+)/i.exec(row);
    const contM = /id_cont_de=([A-Z]{2})/i.exec(row);
    out.push({ call, grid: gridM[1].toUpperCase(),
               dxcc: dxccM ? dxccM[2].trim().toUpperCase() : '', country: dxccM ? dxccM[1].trim() : '',
               cont: contM ? contM[1].toUpperCase() : '' });
  }
  return out;
}

async function pollRbnSkimmers() {
  try {
    const list = parseRbnSkimmerPage(await httpGet(RBN_SKIMMER_URL));
    if (!list.length) throw new Error(SKIMMER_LAYOUT_UNKNOWN_MSG);
    rbnSkimmers = list;
    rbnSkimmersLastFetch = Date.now();
    httpLog('RBN Skimmers', `Skimmer directory loaded: ${list.length} skimmers with locations`);
    broadcast({ type: 'skimmer_list', data: rbnSkimmers });
    return list.length;
  } catch (e) {
    // Keep the previous list; the browser falls back to its built-in skimmer table
    httpLog('RBN Skimmers', `Skimmer directory error: ${e.message || e.code || 'site could not be reached'}`);
    broadcast({ type: 'error', data: { message: `RBN skimmer directory: ${e.message || e.code || 'site could not be reached'}` } });
    return 0;
  }
}

// --- Background fetches: normal interval after a good fetch, sooner after a failed one ---

const fetchFailures = new Map();   // fetch name -> failed fetches in a row

// Delay before the next fetch named `key`: the normal interval after a good fetch; after a failed
// one FETCH_RETRY_DELAYS_MS (1, 2, 5, 10 min), then the normal interval again.
function nextFetchDelay(key, failed, normalMs) {
  const n = failed ? (fetchFailures.get(key) || 0) + 1 : 0;
  fetchFailures.set(key, n);
  return n && n <= FETCH_RETRY_DELAYS_MS.length ? Math.min(FETCH_RETRY_DELAYS_MS[n - 1], normalMs) : normalMs;
}

// Fetch now, then keep fetching. `failed(result)` tells from the poll's result or state whether it failed.
function keepFetching(key, poll, normalMs, failed) {
  const run = async () => {
    let bad = true;
    try { bad = failed(await poll()); }
    catch (e) { console.error(`[${key}] fetch error:`, e.message); }   // polls handle their own errors; counted as a failure
    setTimeout(run, nextFetchDelay(key, bad, normalMs));
  };
  run();
}

// --- Active Nets ---

const NETS_CONFIG_FILE = path.join(__dirname, 'nets-config.json');
const DEFAULT_NETS_CONFIG = {
  enabled: true,
  netloggerEnabled: true,
  netfinderEnabled: true,
  refreshNetloggerMinutes: 15,
  refreshNetfinderMinutes: 15,
};

let netsConfig = { ...DEFAULT_NETS_CONFIG };
let netloggerCache = [];        // last good NetLogger parse
let netfinderCache = [];        // last good NetFinder parse
let netsCombined  = [];         // merged result broadcast to clients
let netsFavorites = [];         // user-defined favorites (from nets-config.json)
let netloggerPollTimer = null;
let netfinderPollTimer = null;

const netSourceHealth = {
  netlogger: { status: 'DISABLED', lastRefresh: null, parsed: 0, accepted: 0, rejected: 0, error: null },
  netfinder: { status: 'DISABLED', lastRefresh: null, parsed: 0, accepted: 0, rejected: 0, error: null },
};

function loadNetsConfig() {
  try {
    if (fs.existsSync(NETS_CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(NETS_CONFIG_FILE, 'utf8'));
      netsConfig   = { ...DEFAULT_NETS_CONFIG, ...(raw.settings || {}) };
      netsFavorites = Array.isArray(raw.favorites) ? raw.favorites : [];
    }
  } catch (e) {
    console.error('[nets] config load error:', e.message);
  }
}

// Throws when the file cannot be written; the favorites in memory change only after it is saved
function saveNetsConfig(favorites) {
  writeFileAtomic(NETS_CONFIG_FILE, JSON.stringify({ settings: netsConfig, favorites }, null, 2));
  netsFavorites = favorites;
}

// Detect mode from text
function modeFromText(text) {
  if (!text) return '';
  const t = String(text).toUpperCase();
  if (/\bFT8\b/.test(t))  return 'FT8';
  if (/\bFT4\b/.test(t))  return 'FT4';
  if (/\bRTTY\b/.test(t)) return 'Digital';
  if (/\bPSK\b/.test(t))  return 'Digital';
  if (/\bSSB\b|\bUSB\b|\bLSB\b|\bPHONE\b/.test(t)) return 'SSB';
  if (/\bCW\b/.test(t))   return 'CW';
  if (/\bFM\b/.test(t))   return 'FM';
  if (/\bAM\b/.test(t))   return 'AM';
  if (/\bC4FM\b|\bFUSION\b/.test(t)) return 'C4FM';
  if (/\bDMR\b/.test(t))  return 'DMR';
  if (/\bDSTAR\b|D-STAR/.test(t)) return 'D-STAR';
  if (/\bECHO\b|\bECHOLINK\b/.test(t)) return 'Echolink';
  if (/\bDIGI\b|\bDIGITAL\b|\bJS8\b/.test(t)) return 'Digital';
  return '';
}

// The frequency in a net listing's text, in kHz (null when there is none). The number may sit inside
// other words ("W3QV Repeater 147.030 MHz"): a number followed by MHz or kHz is preferred and its
// unit is used; otherwise the first stand-alone number (not part of a callsign such as W3QV) counts.
// Without a unit, listings mix MHz (3.961, 443.325) and kHz (3930); no net runs below 1000 kHz, so a
// number under NET_FREQ_MHZ_BELOW is MHz. "14,250" is fourteen thousand two hundred fifty.
function parseFreqKhz(text) {
  if (!text) return null;
  const s = String(text).replace(/(\d),(\d{3})(?!\d)/g, '$1$2');
  const withUnit = /(?<![\w.])(\d+(?:\.\d+)?)\s*(mhz|khz)\b/i.exec(s);
  const bare     = withUnit ? null : /(?<![\w.])(\d+(?:\.\d+)?)(?![\w.])/.exec(s);
  const n = parseFloat((withUnit || bare || [])[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const isMhz = withUnit ? /^mhz$/i.test(withUnit[2]) : n < NET_FREQ_MHZ_BELOW;
  return isMhz ? Math.round(n * 1000 * 10) / 10 : n;
}

// A band as a listing writes it ("2 Meters", "70 cm", "20m") in the app's own band names ("2m",
// "70cm"); text that is not one of those bands is kept as written ("Internet", "1.25 Meters").
function netBandName(text) {
  const raw = String(text || '').trim();
  const m = /^(\d+(?:\.\d+)?)\s*(m|meters?|metres?|cm|centimeters?|centimetres?)$/i.exec(raw);
  if (!m) return raw;
  const name = m[1] + (/^c/i.test(m[2]) ? 'cm' : 'm');
  return BANDS.some(([, , b]) => b === name) ? name : raw;
}

// Band of a listed net: from its frequency when that is inside a band, else the listing's band text
function netBand(freqKhz, bandText) {
  const fromFreq = freqKhz ? freqToBand(freqKhz) : 'unknown';
  return fromFreq !== 'unknown' ? fromFreq : netBandName(bandText);
}

// NetLogger names its own servers ("NETLOGGER", "NETLOGGER3") where other listings give a place.
// That is not a location, so it is left out.
function netLocation(text) {
  const t = String(text || '').trim();
  return /^net\s*logger\s*\d*$/i.test(t) ? '' : t;
}

function makeNetId(source, name, freq) {
  return `${source}-${String(name).toLowerCase().replace(/\s+/g, '-')}-${String(freq).replace(/[^0-9.]/g, '')}`;
}

// --- NetLogger parser ---
// Tries JSON API first, falls back to HTML table scraping
function parseNetLoggerHtml(html) {
  const nets = [];
  const seen = new Set();

  // Try JSON in a <pre> or script tag first
  try {
    const jsonM = /<pre[^>]*>([\s\S]*?)<\/pre>/i.exec(html) ||
                  /\[(\s*\{[\s\S]*?\})\s*\]/m.exec(html);
    if (jsonM) {
      const arr = JSON.parse('[' + jsonM[1].replace(/^\[/, '').replace(/\]$/, '') + ']');
      if (Array.isArray(arr) && arr.length) {
        for (const r of arr) {
          const name = (r.NetName || r.net_name || r.name || '').trim();
          if (!name) continue;
          const freqText = String(r.Frequency || r.frequency || r.freq || '');
          const freqKhz  = parseFreqKhz(freqText);
          const mode     = modeFromText(r.Mode || r.mode || r.NetMode || '');
          const key      = `${name}-${freqText}`;
          if (seen.has(key)) continue;
          seen.add(key);
          nets.push({
            netId:        makeNetId('netlogger', name, freqKhz || freqText),
            source:       'NetLogger',
            sourceUrl:    'https://www.netlogger.org/',
            name,
            frequency:    freqText,
            frequencyKhz: freqKhz,
            band:         netBand(freqKhz, r.Band || r.band),
            mode:         mode || modeFromText(r.Band || ''),
            status:       'ACTIVE',
            startUtc:     r.StartTime || r.start_time || r.StartUTC || null,
            elapsed:      r.Elapsed || r.elapsed || '',
            subscribers:  parseInt(r.Subscribers || r.subscribers || 0, 10) || null,
            openedBy:     (r.OpenedBy || r.opened_by || r.NetControl || '').trim(),
            location:     netLocation(r.Location || r.location || r.Server || r.server),
            description:  (r.Description || r.description || '').trim(),
            favorite:     false,
            confidence:   1.00,
            lastUpdatedUtc: new Date().toISOString(),
          });
        }
        if (nets.length) return nets;
      }
    }
  } catch (_) {
    // Not the JSON form of the page: fall through to reading it as an HTML table below
  }

  // HTML table scraping fallback
  const tableM = /<table[^>]*>([\s\S]*?)<\/table>/gi;
  let tableMatch;
  while ((tableMatch = tableM.exec(html)) !== null) {
    const tableHtml = tableMatch[1];
    // Skip tables with no data rows
    const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let rowMatch;
    const headers = [];
    let headerFound = false;

    while ((rowMatch = rowRe.exec(tableHtml)) !== null) {
      const rowHtml = rowMatch[1];
      const isHeader = /<th[^>]*>/i.test(rowHtml);

      if (isHeader && !headerFound) {
        const thRe = /<th[^>]*>([\s\S]*?)<\/th>/gi;
        let thM;
        while ((thM = thRe.exec(rowHtml)) !== null) {
          headers.push(stripHtml(thM[1]).toLowerCase().replace(/\s+/g, ' ').trim());
        }
        headerFound = true;
        continue;
      }

      if (!headerFound) continue;
      const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
      const cells = [];
      let tdM;
      while ((tdM = tdRe.exec(rowHtml)) !== null) {
        cells.push(stripHtml(tdM[1]).trim());
      }
      if (cells.length < 2) continue;

      const get = (...keys) => {
        for (const k of keys) {
          const idx = headers.findIndex(h => h.includes(k));
          if (idx >= 0 && idx < cells.length) return cells[idx];
        }
        return cells[keys[0]] || '';
      };

      const name    = get('net', 'name') || cells[0];
      if (!name || name.length < 2) continue;
      const freqText = get('freq', 'frequency', 'khz') || cells[1] || '';
      const freqKhz  = parseFreqKhz(freqText);
      const key      = `${name}-${freqText}`;
      if (seen.has(key)) continue;
      seen.add(key);

      nets.push({
        netId:        makeNetId('netlogger', name, freqKhz || freqText),
        source:       'NetLogger',
        sourceUrl:    'https://www.netlogger.org/',
        name:         name.trim(),
        frequency:    freqText,
        frequencyKhz: freqKhz,
        band:         netBand(freqKhz, get('band')),
        mode:         modeFromText(get('mode') || ''),
        status:       'ACTIVE',
        startUtc:     get('start', 'time', 'utc') || null,
        elapsed:      get('elapsed') || '',
        subscribers:  parseInt(get('sub', 'member', 'count') || 0, 10) || null,
        openedBy:     (get('opened', 'control', 'by') || '').trim(),
        location:     netLocation(get('location', 'server', 'cluster')),
        description:  '',
        favorite:     false,
        confidence:   1.00,
        lastUpdatedUtc: new Date().toISOString(),
      });
    }
    if (nets.length > 0) break;
  }
  return nets;
}

// --- NetFinder start times ---
// NetFinder writes a weekly start as "19:30 UTC Monday" (or a daily one as "19:30 UTC"). Returns
// the start of the occurrence that is running now or comes next, in epoch ms; null when the text
// is not a UTC time this reads (a full ISO date-time with Z is accepted too).
const WEEKDAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const NETFINDER_TIME_RE = /^(\d{1,2}):?(\d{2})\s*(?:UTC|GMT|Z)\b\s*,?\s*([A-Za-z]+)?/i;

function netFinderStartMs(text, now = Date.now()) {
  const s = String(text || '').trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?Z$/i.test(s)) return Date.parse(s);
  const m = NETFINDER_TIME_RE.exec(s);
  if (!m) return null;
  const hh = Number(m[1]), mm = Number(m[2]);
  if (hh > 23 || mm > 59) return null;
  let weekday = null;
  if (m[3]) {
    weekday = WEEKDAY_NAMES.indexOf(m[3].slice(0, 3).toLowerCase());
    if (weekday < 0) return null;            // a word that is not a day: do not guess
  }
  const d = new Date(now);
  let start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hh, mm);
  if (weekday !== null) start += ((weekday - d.getUTCDay() + 7) % 7) * DAY_MS;
  const period = weekday !== null ? 7 * DAY_MS : DAY_MS;
  // Step to the occurrence that has not finished yet: started less than a net's length ago, or later
  while (start > now - NET_ASSUMED_LENGTH_MS + period) start -= period;
  while (start <= now - NET_ASSUMED_LENGTH_MS) start += period;
  return start;
}

// Status of a scheduled net from its start time (null = unknown -> SCHEDULED, never "on the air")
function netStatusAt(startMs, now = Date.now()) {
  if (!Number.isFinite(startMs)) return 'SCHEDULED';
  const diffMs = startMs - now;
  if (diffMs <= NET_STARTING_SOON_MS && diffMs > -NET_ASSUMED_LENGTH_MS) return 'HAPPENING_NOW';
  if (diffMs > 0 && diffMs <= NET_UPCOMING_WINDOW_MS) return 'UPCOMING';
  return 'SCHEDULED';
}

// --- NetFinder parser ---
function parseNetFinderHtml(html) {
  const nets = [];
  const now  = Date.now();
  const seen = new Set();

  let unreadable = 0;

  const tableRe   = /<table[^>]*>([\s\S]*?)<\/table>/gi;
  let tableMatch;

  // Only schedule tables ("Nets Happening Now", "Upcoming Nets"): their header names the net, its
  // start time and its frequency. Other tables on the page ("Recently Added Nets": Name / Added By)
  // are not schedules and are skipped. Each row is classified by its start time.
  while ((tableMatch = tableRe.exec(html)) !== null) {
    const tableHtml = tableMatch[1];
    const rowRe     = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    const headers   = [];
    let headerFound = false;
    let rowMatch;

    while ((rowMatch = rowRe.exec(tableHtml)) !== null) {
      const rowHtml = rowMatch[1];
      if (/<th[\s>]/i.test(rowHtml) && !headerFound) {
        const thRe = /<th[^>]*>([\s\S]*?)<\/th>/gi;
        let thM;
        while ((thM = thRe.exec(rowHtml)) !== null) {
          headers.push(stripHtml(thM[1]).toLowerCase().replace(/\s+/g, ' ').trim());
        }
        headerFound = true;
        const has = re => headers.some(h => re.test(h));
        if (!(has(/name|\bnet\b/) && has(/start|time/) && has(/freq/))) break;   // not a schedule table
        continue;
      }
      if (!headerFound) continue;
      const tdRe  = /<td[^>]*>([\s\S]*?)<\/td>/gi;
      const cells = [];
      let tdM;
      while ((tdM = tdRe.exec(rowHtml)) !== null) cells.push(stripHtml(tdM[1]).trim());
      if (cells.length < 2) continue;

      const get = (...keys) => {
        for (const k of keys) {
          const idx = headers.findIndex(h => h.includes(k));
          if (idx >= 0 && idx < cells.length) return cells[idx];
        }
        return '';
      };

      const name     = get('net', 'name') || cells[0];
      if (!name || name.length < 2) continue;
      const freqText = get('freq', 'frequency', 'khz') || '';
      const freqKhz  = parseFreqKhz(freqText);
      const startStr = get('start', 'time', 'utc') || '';
      const startMs  = netFinderStartMs(startStr, now);
      // A row with neither a readable start time nor a readable frequency tells the user nothing
      // they could tune to: counted as unreadable (Source Health "rejected"), never listed
      if (startMs === null && !freqKhz) { unreadable++; continue; }
      const key      = `nf-${name}-${freqText}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const status  = netStatusAt(startMs, now);

      nets.push({
        netId:        makeNetId('netfinder', name, freqKhz || freqText),
        source:       'NetFinder',
        sourceUrl:    'https://netfinder.radio/',
        name:         name.trim(),
        frequency:    freqText,
        frequencyKhz: freqKhz,
        band:         netBand(freqKhz, get('band')),
        mode:         modeFromText(get('mode') || ''),
        status,
        startUtc:     startStr || null,
        startMs,                                  // next (or current) start, epoch ms; null when unknown
        elapsed:      '',
        subscribers:  null,
        openedBy:     (get('control', 'ncs', 'opened') || '').trim(),
        location:     netLocation(get('location', 'region', 'repeater')),
        description:  (get('desc', 'info', 'notes') || '').trim(),
        favorite:     false,
        confidence:   status === 'HAPPENING_NOW' ? 0.80 : 0.75,
        lastUpdatedUtc: new Date().toISOString(),
      });
    }
  }
  nets.unreadable = unreadable;   // rows that could not be read, for Source Health
  return nets;
}

// Merge NetLogger + NetFinder + Favorites, dedup by name+freq proximity
function mergeNets(nlNets, nfNets, favNets) {
  const result = [];
  const usedNf = new Set();

  // Start with NetLogger (highest confidence)
  for (const nl of nlNets) {
    const merged = { ...nl, sources: ['NetLogger'] };
    // Look for a matching NetFinder entry
    for (let i = 0; i < nfNets.length; i++) {
      if (usedNf.has(i)) continue;
      const nf = nfNets[i];
      const nameMatch = nl.name.toLowerCase().includes(nf.name.toLowerCase().slice(0, 8)) ||
                        nf.name.toLowerCase().includes(nl.name.toLowerCase().slice(0, 8));
      const freqMatch = nl.frequencyKhz && nf.frequencyKhz &&
                        Math.abs(nl.frequencyKhz - nf.frequencyKhz) < 2;
      if (nameMatch && (freqMatch || !nf.frequencyKhz)) {
        merged.sources.push('NetFinder');
        merged.location = merged.location || nf.location;
        merged.description = merged.description || nf.description;
        usedNf.add(i);
        break;
      }
    }
    result.push(merged);
  }

  // Add unmatched NetFinder entries
  for (let i = 0; i < nfNets.length; i++) {
    if (usedNf.has(i)) continue;
    result.push({ ...nfNets[i], sources: ['NetFinder'] });
  }

  // Mark favorites on every net with the same name (ignoring case, spaces and punctuation) and,
  // when both give one, the same frequency
  const netKey   = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const sameName = (a, b) => netKey(a) !== '' && netKey(a) === netKey(b);
  for (const fav of favNets) {
    const favKhz = parseFreqKhz(fav.frequency);
    const matches = result.filter(n => n.source !== 'Favorite' && sameName(n.name, fav.name) &&
      (!favKhz || !n.frequencyKhz || Math.abs(n.frequencyKhz - favKhz) < NET_FAVORITE_FREQ_TOLERANCE_KHZ));
    if (matches.length) {
      for (const n of matches) n.favorite = true;
    } else {
      // Add standalone favorite
      const freqKhz = parseFreqKhz(fav.frequency);
      result.push({
        netId:        makeNetId('favorite', fav.name, fav.frequency),
        source:       'Favorite',
        sourceUrl:    '',
        sources:      ['Favorite'],
        name:         fav.name,
        frequency:    fav.frequency || '',
        frequencyKhz: freqKhz,
        band:         fav.band || (freqKhz ? freqToBand(freqKhz) : ''),
        mode:         fav.mode || '',
        status:       'FAVORITE',
        startUtc:     null,
        elapsed:      '',
        subscribers:  null,
        openedBy:     '',
        location:     '',
        description:  fav.notes || '',
        favorite:     true,
        schedule:     fav.schedule || '',
        confidence:   0.70,
        lastUpdatedUtc: new Date().toISOString(),
      });
    }
  }

  return result;
}

function netsPayload() {
  return {
    nets: netsCombined,
    favorites: netsFavorites,
    sourceHealth: {
      netlogger: { ...netSourceHealth.netlogger },
      netfinder: { ...netSourceHealth.netfinder },
    },
  };
}

function broadcastNets() {
  netsCombined = mergeNets(netloggerCache, netfinderCache, netsFavorites);
  broadcast({ type: 'nets_refresh', data: netsPayload() });
}

// Record a failed refresh for one nets source. STALE = an earlier list is still being shown
// (each net keeps its own status and is flagged stale: true); FAILED = nothing has ever loaded.
function markNetSourceFailed(key, why, cache) {
  netSourceHealth[key].status = cache.length ? 'STALE' : 'FAILED';
  netSourceHealth[key].error  = why;
  console.error(`[nets] ${key} refresh failed: ${why}`);
}

function markNetSourceOk(key, count, unreadable = 0) {
  Object.assign(netSourceHealth[key], { parsed: count + unreadable, accepted: count, rejected: unreadable, error: null,
                                        status: 'OK', lastRefresh: Date.now() });
}

async function pollNetLogger() {
  if (!netsConfig.netloggerEnabled) return;
  try {
    let html = null, lastErr = null;
    for (const url of NETLOGGER_URLS) {
      try { html = await httpGet(url); break; }
      catch (e) { lastErr = e; console.warn(`[nets] NetLogger fetch failed for ${url}: ${e.message}`); }
    }
    if (html === null) throw new Error(lastErr ? (lastErr.message || lastErr.code || 'site could not be reached') : 'site could not be reached');
    const nets = parseNetLoggerHtml(html);
    // Zero nets is a failure: the page cannot tell "no nets on the air" from "layout changed",
    // and NetLogger is never empty in practice. The previous list stays, flagged stale.
    if (!nets.length) throw new Error(NET_LAYOUT_UNKNOWN_MSG);
    markNetSourceOk('netlogger', nets.length);
    netloggerCache = nets;
  } catch (e) {
    netloggerCache = netloggerCache.map(n => ({ ...n, stale: true, confidence: 0.60 }));
    markNetSourceFailed('netlogger', e.message, netloggerCache);
  }
  broadcastNets();
}

async function pollNetFinder() {
  if (!netsConfig.netfinderEnabled) return;
  try {
    const nets = parseNetFinderHtml(await httpGet(NETFINDER_URL));
    if (!nets.length) throw new Error(NET_LAYOUT_UNKNOWN_MSG);   // keep the last good list
    markNetSourceOk('netfinder', nets.length, nets.unreadable);
    netfinderCache = nets;
  } catch (e) {
    // Scheduled nets keep moving through the week, so each one's next start is worked out again from
    // its day/time text (a start fixed when the page was read would stay in the past for good)
    netfinderCache = netfinderCache.map(n => {
      const startMs = n.startUtc ? netFinderStartMs(n.startUtc) : n.startMs;
      return { ...n, stale: true, startMs, status: netStatusAt(startMs), confidence: Math.max(0.50, n.confidence - 0.10) };
    });
    markNetSourceFailed('netfinder', e.message || e.code || 'site could not be reached', netfinderCache);
  }
  broadcastNets();
}

const refreshMs = (minutes, fallbackMinutes) => (Number(minutes) > 0 ? Number(minutes) : fallbackMinutes) * 60 * 1000;

function scheduleNetLoggerPoll() {
  clearTimeout(netloggerPollTimer);
  netloggerPollTimer = setTimeout(async () => {
    await pollNetLogger();
    scheduleNetLoggerPoll();
  }, nextFetchDelay('netlogger', netSourceHealth.netlogger.status !== 'OK',
                    refreshMs(netsConfig.refreshNetloggerMinutes, DEFAULT_NETS_CONFIG.refreshNetloggerMinutes)));
}

function scheduleNetFinderPoll() {
  clearTimeout(netfinderPollTimer);
  netfinderPollTimer = setTimeout(async () => {
    await pollNetFinder();
    scheduleNetFinderPoll();
  }, nextFetchDelay('netfinder', netSourceHealth.netfinder.status !== 'OK',
                    refreshMs(netsConfig.refreshNetfinderMinutes, DEFAULT_NETS_CONFIG.refreshNetfinderMinutes)));
}

function startNetsPolling() {
  if (!netsConfig.enabled) return;
  netSourceHealth.netlogger.status = netsConfig.netloggerEnabled ? 'LOADING' : 'DISABLED';
  netSourceHealth.netfinder.status = netsConfig.netfinderEnabled ? 'LOADING' : 'DISABLED';
  if (netsConfig.netloggerEnabled) {
    pollNetLogger().then(() => scheduleNetLoggerPoll());
  }
  if (netsConfig.netfinderEnabled) {
    // Stagger the second site so both are not fetched in the same instant at startup
    setTimeout(() => pollNetFinder().then(() => scheduleNetFinderPoll()), NETFINDER_START_DELAY_MS);
  }
}

// A favorite as stored: known text fields only, trimmed and length-limited. null when it has no name.
function cleanFavorite(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const fav = {};
  for (const field of NET_FAVORITE_FIELDS) {
    if (raw[field] !== undefined && raw[field] !== null) fav[field] = String(raw[field]).trim().slice(0, NET_FAVORITE_FIELD_MAX);
  }
  return fav.name ? fav : null;
}

// REST endpoints for Active Nets
app.post('/api/nets/favorites', (req, res) => {
  const { favorites } = req.body || {};
  if (!Array.isArray(favorites)) return res.status(400).json({ error: 'favorites must be an array' });
  if (favorites.length > NET_FAVORITES_MAX) return res.status(400).json({ error: `Too many favorites (limit ${NET_FAVORITES_MAX})` });
  const cleaned = favorites.map(cleanFavorite).filter(Boolean);
  try {
    saveNetsConfig(cleaned);
  } catch (e) {
    return res.status(500).json({ error: `Favorites were not saved: ${e.message}` });
  }
  broadcastNets();
  res.json({ status: 'ok', count: netsFavorites.length });
});

const netsRefreshThrottle = makeThrottle(NETS_MANUAL_REFRESH_MIN_MS);

app.post('/api/nets/refresh', (_req, res) => {
  if (!netsConfig.enabled) return res.status(400).json({ error: 'Active Nets disabled' });
  if (netsRefreshThrottle.busy()) return res.status(429).json({ error: THROTTLED_MESSAGE });
  netsRefreshThrottle.mark();
  // Both polls record their own failures in Source Health; a site that did not load allows an
  // early retry. The catch is only for the unexpected.
  Promise.all([pollNetLogger(), pollNetFinder()])
    .then(() => {
      const failed = (netsConfig.netloggerEnabled && netSourceHealth.netlogger.status !== 'OK') ||
                     (netsConfig.netfinderEnabled && netSourceHealth.netfinder.status !== 'OK');
      if (failed) netsRefreshThrottle.failed();
    })
    .catch(e => console.error('[nets] refresh error:', e.message));
  res.json({ status: 'refreshing' });
});

// --- Ham Radio News (RSS feeds, ranked into Top News) ---
// Fetched at startup and every NEWS_POLL_MS (not tied to Connect). Each feed is parsed by the
// shared RSS reader, every article is classified (feature or routine item) and scored, and the
// ranked list is sent to the browser as WS `news_refresh`. Only headline, short excerpt and the
// link back to the publisher are kept — the article itself is read on the publisher's site.

const newsBySource = new Map();   // feed key -> article[] (last good copy)
const newsHealth   = new Map();   // feed key -> { name, role, status, lastRefresh, items, error }
let newsLastRefresh = 0;

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…',
                         ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”' };

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n) <= 0x10FFFF ? Number(n) : 0xFFFD))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16) <= 0x10FFFF ? parseInt(h, 16) : 0xFFFD))
    .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
}

// Text of one RSS element as plain text. Feeds carry text either inside CDATA (literal HTML)
// or entity-escaped; both end up as readable text with no markup.
function rssText(raw) {
  if (!raw) return '';
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(raw);
  const html  = cdata ? cdata[1] : decodeEntities(raw);
  return decodeEntities(stripHtml(html));
}

function rssTag(itemXml, tag) {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i').exec(itemXml);
  return m ? m[1] : '';
}

function rssTagAll(itemXml, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'gi');
  return [...itemXml.matchAll(re)].map(m => m[1]);
}

// Feed excerpts end with WordPress boilerplate ("[…]", "The post X appeared first on Y.")
function newsExcerpt(text) {
  let t = text.replace(/\s*The post .{0,200}? appeared first on .{0,120}$/i, '')
              .replace(/\s*\[(?:…|\.\.\.)\]\s*$/, '').trim();
  return cutAtWord(t, NEWS_EXCERPT_MAX_CHARS);
}

// What kind of article this is. Everything that is not a recognizably routine item is a feature.
function newsKind(title, categories) {
  const cats = categories.join(' | ');
  if (NEWS_GREETING_RE.test(title) || NEWS_NOTE_RE.test(title)) return 'note';
  if (NEWS_SHOW_RE.test(title))                                return 'show';
  if (NEWS_ROUNDUP_RE.test(title))                             return 'roundup';
  if (NEWS_SCHEDULE_RE.test(title) || NEWS_SCHEDULE_CATEGORY_RE.test(cats)) return 'schedule';
  return 'feature';
}

// One RSS feed -> article[] (unscored). Throws when the page is not a readable feed.
function parseNewsFeed(xml, feed) {
  const chunks = xml.split(/<item[\s>]/i).slice(1);
  const articles = [];
  for (const chunk of chunks) {
    const itemXml = chunk.split(/<\/item>/i)[0];
    const title = rssText(rssTag(itemXml, 'title'));
    const link  = rssText(rssTag(itemXml, 'link'));
    const published = Date.parse(rssText(rssTag(itemXml, 'pubDate')));
    if (!title || !/^https?:\/\//i.test(link) || !Number.isFinite(published)) continue;
    const categories = [...new Set(rssTagAll(itemXml, 'category').map(rssText).filter(Boolean))];
    const comments = parseInt(rssText(rssTag(itemXml, 'slash:comments')), 10);
    articles.push({
      id: `${feed.key}|${link}`,
      sourceKey: feed.key, source: feed.name, role: feed.role,
      title, link, published,
      author: rssText(rssTag(itemXml, 'dc:creator')),
      categories: categories.slice(0, NEWS_MAX_CATEGORIES),
      comments: Number.isFinite(comments) ? comments : 0,
      excerpt: newsExcerpt(rssText(rssTag(itemXml, 'description'))),
      kind: newsKind(title, categories),
    });
  }
  if (!articles.length) {
    throw new Error(chunks.length ? `feed has ${chunks.length} entries but none were readable` : 'page is not a readable news feed');
  }
  return articles;
}

// Score one article. Returns { score, why } — `why` is the breakdown shown as a tooltip.
function scoreNewsArticle(a, now) {
  const parts = [];
  const add = (label, pts) => { if (pts) parts.push(`${label} ${pts > 0 ? '+' : '−'}${Math.abs(pts)}`); return pts; };
  let score = 0;
  score += add(NEWS_KIND_LABELS[a.kind], NEWS_KIND_POINTS[a.kind]);
  score += add(a.source, NEWS_ROLE_POINTS[a.role]);

  const rest = `${a.categories.join(' | ')} | ${a.excerpt}`;
  let topic = 0;
  for (const re of NEWS_TOPIC_RES) {
    if (re.test(a.title)) topic += NEWS_TOPIC_TITLE_POINTS;
    else if (re.test(rest)) topic += NEWS_TOPIC_BODY_POINTS;
  }
  score += add('ham radio topics', Math.min(topic, NEWS_TOPIC_MAX_POINTS));
  score += add('reader comments', Math.min(a.comments, NEWS_COMMENT_MAX_POINTS));

  const days = Math.max(0, (now - a.published) / DAY_MS);
  const agePenalty = Math.min(Math.round(days * NEWS_AGE_POINTS_PER_DAY), NEWS_AGE_MAX_POINTS);
  score += add(days < 1 ? 'age (today)' : `age (${Math.floor(days)} d)`, -agePenalty);
  return { score, why: parts.join(' · ') };
}

// Every cached article, newest window only, re-posts collapsed, ranked best first.
function rankedNews(now = Date.now()) {
  const byTitle = new Map();
  for (const list of newsBySource.values()) {
    for (const a of list) {
      if (now - a.published > NEWS_MAX_AGE_DAYS * DAY_MS) continue;
      // A re-issued post ("... (Version 2.0)") replaces its earlier editions. The same headline
      // from two sources (AmateurRadio.com reprints other blogs) is listed once: the first to publish.
      const key = a.title.toLowerCase().replace(/\(version [\d.]+\)/g, '').replace(/\s+/g, ' ').trim();
      const seen = byTitle.get(key);
      const newer = !!seen && a.published > seen.published;
      if (!seen || (a.sourceKey === seen.sourceKey ? newer : !newer)) byTitle.set(key, a);
    }
  }
  return [...byTitle.values()]
    .map(a => ({ ...a, ...scoreNewsArticle(a, now) }))
    .sort((x, y) => y.score - x.score || y.published - x.published);
}

// health[].items is the number of that feed's articles in the list actually sent (after the age
// cut-off and re-issue collapse); itemsRead is how many the feed itself carried.
function newsPayload() {
  const articles = rankedNews();
  return {
    articles,
    lastRefresh: newsLastRefresh,
    health: NEWS_FEEDS.map(f => {
      const h = newsHealth.get(f.key) || {};
      return { key: f.key, ...h, itemsRead: h.items || 0, items: articles.filter(a => a.sourceKey === f.key).length };
    }),
  };
}

async function pollNewsFeed(feed) {
  const health = newsHealth.get(feed.key);
  try {
    const articles = parseNewsFeed(await httpGet(feed.url), feed);
    newsBySource.set(feed.key, articles);
    Object.assign(health, { status: 'OK', lastRefresh: Date.now(), items: articles.length, error: null });
    httpLog(feed.name, `News feed loaded: ${articles.length} articles read`);
  } catch (e) {
    // Keep showing the last good copy; the tab's source line says this feed is not fresh
    const why = e.message || e.code || 'site could not be reached';
    Object.assign(health, { status: newsBySource.has(feed.key) ? 'STALE' : 'FAILED', error: why });
    console.error(`[news] ${feed.name} refresh failed: ${why}`);
    httpLog(feed.name, `News feed not updated: ${why}`);
  }
}

async function pollNews() {
  // A slow feed (everyMs) that loaded recently is left alone; one that failed is always tried again
  const now = Date.now();
  const due = NEWS_FEEDS.filter(f => {
    const h = newsHealth.get(f.key);
    return !f.everyMs || !h.lastRefresh || h.error || now - h.lastRefresh >= f.everyMs - NEWS_POLL_SLACK_MS;
  });
  await Promise.all(due.map(pollNewsFeed));   // each feed records its own failure
  newsLastRefresh = Date.now();
  broadcast({ type: 'news_refresh', data: newsPayload() });
}

function startNewsPolling() {
  for (const f of NEWS_FEEDS) {
    newsHealth.set(f.key, { name: f.name, role: f.role, status: 'LOADING', lastRefresh: 0, items: 0, error: null });
  }
  keepFetching('news', pollNews, NEWS_POLL_MS, () => [...newsHealth.values()].some(h => h.error));
}

const newsRefreshThrottle = makeThrottle(NEWS_MANUAL_REFRESH_MIN_MS);

app.post('/api/news/refresh', (_req, res) => {
  if (newsRefreshThrottle.busy()) return res.status(429).json({ error: THROTTLED_MESSAGE });
  newsRefreshThrottle.mark();
  // never rejects: each feed handles its own errors; a feed that did not load allows an early retry
  pollNews().then(() => { if ([...newsHealth.values()].some(h => h.error)) newsRefreshThrottle.failed(); });
  res.json({ status: 'refreshing' });
});

// --- Contest calendar (WA7BNM Contest Calendar ICS feed) ---
// Fetched at startup and every CONTEST_POLL_MS (not tied to Connect). The feed covers the current
// 8-day contest week. Each contest links to its page on the calendar site, which carries the rules
// summary and the sponsor's rules link.

let contests = [];
const contestHealth = { name: CONTEST_SITE_NAME, status: 'LOADING', lastRefresh: 0, items: 0, error: null };

// "20261226T150000Z" -> epoch ms, or NaN. Only UTC stamps are accepted: a contest shown at the
// wrong hour is worse than a contest not shown.
function icsUtcMs(stamp) {
  const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(String(stamp || '').trim());
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : NaN;
}

function icsProp(eventText, name) {
  const m = new RegExp(`^${name}(?:;[^:\\r\\n]*)?:(.*)$`, 'm').exec(eventText);
  return m ? m[1].trim() : '';
}

const icsUnescape = s => s.replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1').trim();

// ICS text -> { contests, unreadable }. Throws when the text is not a calendar with events.
function parseContestCalendar(ics) {
  const unfolded = String(ics).replace(/\r?\n[ \t]/g, '');     // long lines are folded onto continuation lines
  const blocks = unfolded.split(/^BEGIN:VEVENT\s*$/m).slice(1);
  if (!/^BEGIN:VCALENDAR/m.test(unfolded) || !blocks.length) throw new Error('page is not a readable contest calendar');
  const list = [];
  let unreadable = 0;
  for (const block of blocks) {
    const text  = block.split(/^END:VEVENT\s*$/m)[0];
    const name  = icsUnescape(icsProp(text, 'SUMMARY'));
    const start = icsUtcMs(icsProp(text, 'DTSTART'));
    const end   = icsUtcMs(icsProp(text, 'DTEND'));
    if (!name || !Number.isFinite(start) || !Number.isFinite(end) || end < start) { unreadable++; continue; }
    const tags = new Set([...icsProp(text, 'DESCRIPTION').matchAll(/#([a-z]+)/gi)].map(m => m[1].toLowerCase()));
    const url  = icsProp(text, 'URL');
    list.push({
      id: icsProp(text, 'UID') || `${name}|${start}`,
      name, start, end,
      modes:  Object.keys(CONTEST_MODE_TAGS).filter(t => tags.has(t)).map(t => CONTEST_MODE_TAGS[t]),
      bands:  [tags.has('hf') ? 'HF' : '', tags.has('vhf') ? 'VHF+' : ''].filter(Boolean),
      weekly: tags.has('wkly'),
      url:    CONTEST_LINK_RE.test(url) ? url : CONTEST_SITE_URL,
    });
  }
  if (!list.length) throw new Error(`calendar has ${blocks.length} entries but none were readable`);
  list.sort((a, b) => a.start - b.start || a.name.localeCompare(b.name));
  return { contests: list, unreadable };
}

function contestsPayload() {
  return { contests, health: { ...contestHealth }, siteName: CONTEST_SITE_NAME, siteUrl: CONTEST_SITE_URL };
}

async function pollContests() {
  try {
    const parsed = parseContestCalendar(await httpGet(CONTEST_ICS_URL));
    contests = parsed.contests;
    Object.assign(contestHealth, { status: 'OK', lastRefresh: Date.now(), items: contests.length, error: null });
    httpLog('Contests', `Contest calendar loaded: ${contests.length} contests, ${parsed.unreadable} unreadable entries`);
  } catch (e) {
    // Keep the last good calendar on screen; the tab's source line says it is not fresh
    const why = e.message || e.code || 'site could not be reached';
    Object.assign(contestHealth, { status: contests.length ? 'STALE' : 'FAILED', error: why });
    console.error(`[contests] refresh failed: ${why}`);
    httpLog('Contests', `Contest calendar not updated: ${why}`);
  }
  broadcast({ type: 'contests_refresh', data: contestsPayload() });
}

function startContestPolling() {
  keepFetching('contests', pollContests, CONTEST_POLL_MS, () => !!contestHealth.error);
}

// --- SKCC member roster ---
// Fetched once the server is listening and every SKCC_ROSTER_POLL_MS (not tied to Connect). The
// roster stays on the server (31,000 members): each CW spot sent to the browser carries the member
// it belongs to, and the SKCC tab is built in the browser from those spots.

let skccMembers = new Map();   // callsign -> { nr, name, spc }
const skccHealth = { name: SKCC_SITE_NAME, status: 'LOADING', lastRefresh: 0, members: 0, error: null };

// Roster text -> Map of callsign -> { nr, name, spc }. The file is one member per line, fields
// separated by "|", first line naming the columns. Throws when it is not the roster.
function parseSkccRoster(text) {
  const lines = String(text).split(/\r?\n/);
  const cols = lines[0].trim().split('|');
  const at = Object.fromEntries(SKCC_ROSTER_COLUMNS.map(name => [name, cols.indexOf(name)]));
  if (SKCC_ROSTER_COLUMNS.some(name => at[name] < 0)) throw new Error('The site sent something that is not the SKCC member list');
  const clean = s => String(s || '').trim().slice(0, SKCC_FIELD_MAX_CHARS);
  const members = new Map();
  for (let i = 1; i < lines.length; i++) {
    const f = lines[i].split('|');
    const nr = clean(f[at.SKCCNR]).toUpperCase();
    const call = clean(f[at.CALL]).toUpperCase();
    // A call marked /SK or /EX is no longer that member's: the callsign may belong to someone else now
    if (!SKCC_NUMBER_RE.test(nr) || !CALLSIGN_RE.test(call) || SKCC_FORMER_CALL_RE.test(call)) continue;
    members.set(call, { nr, name: clean(f[at.NAME]), spc: clean(f[at.SPC]) });
  }
  if (members.size < SKCC_ROSTER_MIN_MEMBERS) throw new Error(`Only ${members.size} members could be read from the SKCC member list (the file may have changed)`);
  return members;
}

// The SKCC member a CW spot belongs to, or undefined. SKCC is a CW club: a member spotted on FT8 or
// voice is not SKCC activity. A portable call (W1AW/4, VE3/W1AW) is matched on its member part.
function skccMemberFor(call, mode) {
  if (mode !== 'CW' || !skccMembers.size) return undefined;
  const c = String(call || '').toUpperCase();
  if (SKCC_EVENT_CALL_RE.test(c)) return undefined;
  if (skccMembers.has(c)) return skccMembers.get(c);
  const part = c.split('/').sort((a, b) => b.length - a.length).find(p => skccMembers.has(p));
  return part ? skccMembers.get(part) : undefined;
}

function skccPayload() {
  return { health: { ...skccHealth }, siteName: SKCC_SITE_NAME, siteUrl: SKCC_SITE_URL, skedUrl: SKCC_SKED_URL, k3yUrl: SKCC_K3Y_URL, eventUrls: SKCC_EVENT_URLS };
}

async function pollSkccRoster() {
  try {
    skccMembers = parseSkccRoster(await httpGet(SKCC_ROSTER_URL));
    Object.assign(skccHealth, { status: 'OK', lastRefresh: Date.now(), members: skccMembers.size, error: null });
    httpLog('SKCC', `SKCC member list loaded: ${skccMembers.size} members`);
  } catch (e) {
    // Keep the last good roster in use; the tab's source line says it is not fresh
    const why = e.message || e.code || 'site could not be reached';
    Object.assign(skccHealth, { status: skccMembers.size ? 'STALE' : 'FAILED', error: why });
    console.error(`[skcc] member list not updated: ${why}`);
    httpLog('SKCC', `SKCC member list not updated: ${why}`);
  }
  broadcast({ type: 'skcc_status', data: skccPayload() });
}

function startSkccPolling() {
  keepFetching('skcc', pollSkccRoster, SKCC_ROSTER_POLL_MS, () => !!skccHealth.error);
}

// --- Shortwave broadcast schedules (EiBi) ---
// Loaded the first time a browser opens the Shortwave tab (GET /api/swl), then once a day while the
// server runs. The whole schedule (about 8,000 broadcasts) goes to the browser, which works out
// what is on the air now from its own clock. Terms of use: see the SWL_ constants.

let swlRows = [];              // see parseSwlSchedule
let swlCodes = { languages: {}, countries: {}, sites: {} };
let swlPowerRows = [];         // see parseHfccSchedule
let swlSeasonLoaded = null;    // the season of the schedule in swlRows
let swlFirstLoad = null;      // Promise of the first fetch, once the tab has been opened
const swlHealth = { name: SWL_SITE_NAME, status: 'IDLE', lastRefresh: 0, rows: 0, season: '', error: null, codesError: null, powerRows: 0, powerError: null };

// The broadcasting season at a moment: A (summer) from the last Sunday of March to the last Sunday
// of October, 0100 UTC; B (winter) the rest. January to March belongs to the B season of the year before.
function swlSeason(nowMs) {
  const d = new Date(nowMs), y = d.getUTCFullYear();
  const lastSunday = month => { const day = new Date(Date.UTC(y, month + 1, 0, 1)); day.setUTCDate(day.getUTCDate() - day.getUTCDay()); return day.getTime(); };
  const summer = nowMs >= lastSunday(2) && nowMs < lastSunday(9);
  const year = summer || nowMs >= lastSunday(9) ? y : y - 1;
  return { letter: summer ? 'a' : 'b', year };
}
function swlSeasonBefore(s) { return s.letter === 'a' ? { letter: 'b', year: s.year - 1 } : { letter: 'a', year: s.year }; }
function swlSeasonName(s)   { return `${s.letter}${String(s.year % 100).padStart(2, '0')}`; }

// The Days entry of a line -> { mask, note, date, unsure } or null for a line that is not a broadcast.
// mask: bit 0 = Monday ... bit 6 = Sunday. date: 'MMDD' when it is on one date only. unsure: the days
// cannot be worked out from the entry (first Saturday of the month, Ramadan, irregular...).
function parseSwlDays(text) {
  const t = String(text || '').trim();
  const all = { mask: SWL_ALL_DAYS, note: '', date: '', unsure: false };
  if (!t) return all;
  if (SWL_SKIP_DAYS_RE.test(t)) return null;
  if (/^[1-7]+$/.test(t)) return { ...all, mask: [...t].reduce((m, c) => m | (1 << (Number(c) - 1)), 0) };
  const range = t.match(/^(Mo|Tu|We|Th|Fr|Sa|Su)-(Mo|Tu|We|Th|Fr|Sa|Su)$/);
  if (range) {
    let mask = 0;
    for (let i = SWL_DAY_NAMES.indexOf(range[1]); ; i = (i + 1) % 7) { mask |= 1 << i; if (i === SWL_DAY_NAMES.indexOf(range[2])) break; }
    return { ...all, mask };
  }
  if (/^((Mo|Tu|We|Th|Fr|Sa|Su),?)+$/.test(t)) {
    return { ...all, mask: t.match(/Mo|Tu|We|Th|Fr|Sa|Su/g).reduce((m, name) => m | (1 << SWL_DAY_NAMES.indexOf(name)), 0) };
  }
  const oneDate = t.match(/^(\d{1,2})(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)$/);
  if (oneDate && Number(oneDate[1]) >= 1 && Number(oneDate[1]) <= 31) {
    return { ...all, date: String(SWL_MONTH_NAMES.indexOf(oneDate[2]) + 1).padStart(2, '0') + oneDate[1].padStart(2, '0') };
  }
  if (t === 'LSB' || t === 'USB') return { ...all, note: t === 'LSB' ? 'lower sideband' : 'upper sideband' };
  const words = { irr: 'irregular', tent: 'not confirmed', test: 'test broadcasts', Ram: 'Ramadan only', Haj: 'during the Haj only', Last7: 'last Sunday of the month' };
  const nth = t.match(/^([1-5])\.(Mo|Tu|We|Th|Fr|Sa|Su)$/);
  const note = words[t] || (nth ? `${['first', 'second', 'third', 'fourth', 'fifth'][nth[1] - 1]} ${SWL_DAY_WORDS[SWL_DAY_NAMES.indexOf(nth[2])]} of the month` : `some days only (${t.slice(0, 12)})`);
  return { ...all, note, unsure: true };
}

// A start or stop date of a part-season line ("1712" = 17 December) -> 'MMDD', or '' when there is none
function swlDate(text) {
  const m = String(text || '').trim().match(/^(\d{2})(\d{2})$/);
  return m && Number(m[1]) >= 1 && Number(m[1]) <= 31 && Number(m[2]) >= 1 && Number(m[2]) <= 12 ? m[2] + m[1] : '';
}

// Schedule text -> rows, each [kHz, startMin, endMin, dayMask, note, onlyDate, fromDate, toDate,
// country, station, language, target, site, unsure]. Its own format: one broadcast per line, eleven
// entries separated by ";", first line naming the columns. Lines that are not broadcasts for this
// season (inactive, other season, utility stations, spare frequencies) are left out; a line that
// cannot be read is counted. Throws when the text is not the schedule.
function parseSwlSchedule(text, seasonLetter) {
  const lines = String(text).split(/\r?\n/);
  if (!SWL_HEADER_RE.test(lines[0] || '')) throw new Error('The site sent something that is not the shortwave schedule');
  const clean = s => String(s || '').trim().slice(0, SWL_TEXT_MAX_CHARS);
  const otherSeason = seasonLetter === 'a' ? SWL_WINTER_ONLY : SWL_SUMMER_ONLY;
  const rows = [];
  let unreadable = 0;
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const f = lines[i].split(';');
    const khz = Number(f[0]), time = SWL_TIME_RE.exec((f[1] || '').trim()), persistence = Number((f[8] || '').trim());
    if (f.length !== SWL_FIELDS || !(khz >= SWL_FREQ_MIN_KHZ && khz <= SWL_FREQ_MAX_KHZ) || !time || !clean(f[4]) || !Number.isInteger(persistence)) { unreadable++; continue; }
    const language = clean(f[5]);
    if (persistence === SWL_INACTIVE || persistence === otherSeason || persistence >= SWL_UTILITY_FROM || SWL_SKIP_LANGUAGES.has(language)) continue;
    const days = parseSwlDays(f[2]);
    if (!days) continue;
    const start = Number(time[1]) * 60 + Number(time[2]), end = Number(time[3]) * 60 + Number(time[4]);
    if (start > 1440 || end > 1440) { unreadable++; continue; }
    rows.push([khz, start % 1440, end % 1440, days.mask, days.note, days.date, swlDate(f[9]), swlDate(f[10]),
      clean(f[3]), clean(f[4]), language, clean(f[6]), clean(f[7]), days.unsure ? 1 : 0]);
  }
  if (rows.length < SWL_MIN_ROWS) throw new Error(`Only ${rows.length} broadcasts could be read from the shortwave schedule (the file may have changed)`);
  return { rows, unreadable };
}

// README.TXT -> { languages: { E: 'English' }, countries: { CUB: 'Cuba' }, sites: { AFG: { k: [34.53, 69.33] } } }.
// Its own format: under the headings "I) Language codes." and "II) Country codes." one code per line,
// three spaces in; under "IV) Transmitter site codes." one country per block ("   AFG: k-Kabul 34N32-69E20",
// more sites on the lines below it, eight spaces in). A site's key is its code, or '' for a country's main
// site; its value is [latitude, longitude]. A site with no position is left out. Throws when the headings
// or most of the codes are not found (the schedule is still shown, with bare codes).
function parseSwlCodes(text) {
  const languages = {}, countries = {}, sites = {};
  let section = '', siteCountry = '';
  const noteSite = entry => {
    const at = SWL_SITE_COORD_RE.exec(entry);
    if (!at) return;
    const lat = (Number(at[1]) + Number(at[3] || 0) / 60 + Number(at[4] || 0) / 3600) * (at[2] === 'S' ? -1 : 1);
    const lon = (Number(at[5]) + Number(at[7] || 0) / 60 + Number(at[8] || 0) / 3600) * (at[6] === 'W' ? -1 : 1);
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return;
    const code = SWL_SITE_CODE_RE.exec(entry);
    (sites[siteCountry] = sites[siteCountry] || {})[code ? code[1] : ''] = [Math.round(lat * 100) / 100, Math.round(lon * 100) / 100];
  };
  for (const line of String(text).split(/\r?\n/)) {
    const head = line.match(/^\s+(I|II|III|IV)\)\s+(Language|Country|Target-area|Transmitter)/i);
    if (head) { section = head[1].toUpperCase(); continue; }
    if (section === 'I') {
      const m = line.match(/^ {3}([-A-Za-z0-9]{1,5}) {2,}(\S.*)$/);
      if (!m) continue;
      const name = m[2].replace(/\s*\[[a-z-]+\]\s*$/, '').split(':')[0].replace(/\s*\([^)]*(\d|see )[^)]*\)\s*$/, '').trim();
      if (name) languages[m[1]] = name.slice(0, SWL_TEXT_MAX_CHARS);
    } else if (section === 'II') {
      const m = line.match(/^ {3}([A-Z0-9]{1,3})\*? {1,}(\S.*)$/);
      if (m) countries[m[1]] = m[2].replace(/\s*\*\s*$/, '').trim().slice(0, SWL_TEXT_MAX_CHARS);
    } else if (section === 'IV') {
      const first = line.match(/^ {3}([A-Z0-9]{1,3}): {1,3}(\S.*)$/);
      if (first) { siteCountry = first[1]; noteSite(first[2]); continue; }
      const more = siteCountry && line.match(/^ {8}(\S.*)$/);
      if (more) noteSite(more[1]);
    }
  }
  if (Object.keys(languages).length < SWL_MIN_LANGUAGES || Object.keys(countries).length < SWL_MIN_COUNTRIES) {
    throw new Error('The list of language and country codes could not be read (its layout may have changed)');
  }
  return { languages, countries, sites };
}

// The files inside a zip archive: Map of name -> Buffer. Reads the archive's own list of contents
// (at its end), then each file it names. Only stored and deflated files, the two kinds every zip
// program writes. Throws a plain sentence for anything that is not a readable zip.
function unzipFiles(buf) {
  const bad = new Error('The site sent something that is not a readable zip file');
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw bad;
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  if (count > ZIP_MAX_ENTRIES) throw bad;
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) throw bad;
    const method = buf.readUInt16LE(at + 10), packed = buf.readUInt32LE(at + 20), size = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28), extraLen = buf.readUInt16LE(at + 30), noteLen = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('latin1', at + 46, at + 46 + nameLen);
    at += 46 + nameLen + extraLen + noteLen;
    if (size > ZIP_MAX_ENTRY_BYTES || local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw bad;
    const from = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (from + packed > buf.length) throw bad;
    const data = buf.subarray(from, from + packed);
    if (method === 0) files.set(name, data);
    else if (method === 8) {
      try { files.set(name, zlib.inflateRawSync(data, { maxOutputLength: ZIP_MAX_ENTRY_BYTES })); }
      catch (_) { throw bad; }   // damaged or over-long data: the same plain sentence, the detail adds nothing for the user
    }
  }
  return files;
}

// HFCC site.txt -> { BCQ: ['Monticello, ME', 46.33, -67.83] }. Its own format: one site per line,
// code, name, country, latitude and longitude in degrees and minutes ("46N20 067W50").
function parseHfccSites(text) {
  const sites = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.startsWith(';') ? null : SWL_POWER_SITE_RE.exec(line);
    if (!m) continue;
    const lat = (Number(m[3]) + Number(m[5]) / 60) * (m[4] === 'S' ? -1 : 1), lon = (Number(m[6]) + Number(m[8]) / 60) * (m[7] === 'W' ? -1 : 1);
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    sites[m[1]] = [m[2].slice(0, SWL_TEXT_MAX_CHARS), Math.round(lat * 100) / 100, Math.round(lon * 100) / 100];
  }
  return sites;
}

// HFCC season schedule -> rows, each [kHz, startMin, endMin, kW, bearing, siteName, lat, lon].
// Its own format: lines of fixed-width columns. The column positions are read from the file's own
// heading (the line of column names and the ruler of dashes and "+" under it), not assumed.
// bearing is the antenna's compass direction, or -1 for an all-round antenna. siteName/lat/lon are
// '' / null when the site is not in the site list. Only broadcasts valid on the day of `nowMs` are
// kept. Throws when the text is not the schedule.
function parseHfccSchedule(text, sites, nowMs) {
  const wrong = new Error('The site sent something that is not the transmitter power schedule');
  const lines = String(text).split(/\r?\n/);
  const head = lines.findIndex(l => /^;FREQ\s/.test(l));
  const ruler = head >= 0 ? lines[head + 1] || '' : '';
  if (!/^;-+\+/.test(ruler)) throw wrong;
  const names = lines[head].slice(1).replace('CIRAF ZONES', 'CIRAF').trim().split(/\s+/);
  const col = {};
  let from = 0;
  ruler.split('+').forEach((part, i) => { col[names[i]] = [from, from + part.length]; from += part.length + 1; });
  if (SWL_POWER_COLUMNS.some(n => !col[n])) throw wrong;
  const cell = (line, name) => line.slice(col[name][0], col[name][1]).trim();
  const dayOf = ddmmyy => /^\d{6}$/.test(ddmmyy) ? Date.UTC(2000 + Number(ddmmyy.slice(4)), Number(ddmmyy.slice(2, 4)) - 1, Number(ddmmyy.slice(0, 2))) : NaN;
  const minutes = hhmm => /^([01]\d|2[0-4])[0-5]\d$/.test(hhmm) ? Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(2)) : NaN;
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const rows = [];
  let unreadable = 0;
  for (const line of lines.slice(head + 2)) {
    if (!line.trim() || line.startsWith(';')) continue;
    const khz = Number(cell(line, 'FREQ')), start = minutes(cell(line, 'STRT')), end = minutes(cell(line, 'STOP'));
    const kw = Number(cell(line, 'POWR')), first = dayOf(cell(line, 'FDATE')), last = dayOf(cell(line, 'TDATE'));
    if (!(khz >= SWL_FREQ_MIN_KHZ && khz <= SWL_FREQ_MAX_KHZ) || !(start <= 1440) || !(end <= 1440) || !(kw > 0 && kw <= SWL_POWER_MAX_KW) || !(first <= last)) { unreadable++; continue; }
    if (today < first || today > last) continue;
    const ant = Number(cell(line, 'ANT')), az = cell(line, 'AZIMUTH');
    const allRound = (ant >= SWL_POWER_ALLROUND_ANT[0] && ant <= SWL_POWER_ALLROUND_ANT[1]) || !/^\d{1,3}$/.test(az) || Number(az) > 360;
    const site = sites[cell(line, 'LOC')];
    rows.push([khz, start % 1440, end % 1440, kw, allRound ? -1 : Number(az) % 360, site ? site[0] : '', site ? site[1] : null, site ? site[2] : null]);
  }
  if (rows.length < SWL_POWER_MIN_ROWS) throw new Error(`Only ${rows.length} broadcasts could be read from the transmitter power schedule (the file may have changed)`);
  return { rows, unreadable };
}

// The season's HFCC file: one zip holding the schedule and its site list
async function fetchSwlPower(season) {
  const name = swlSeasonName(season);
  const zip = Buffer.from(await httpGet(`${SWL_POWER_DATA_URL}${name}/${name}allx2.zip`, {}, HTTP_MAX_REDIRECTS, 'latin1'), 'latin1');
  const files = unzipFiles(zip);
  const find = test => { for (const [n, data] of files) if (test(n)) return data.toString('latin1'); return null; };
  const schedule = find(n => SWL_POWER_SCHEDULE_RE.test(n)), siteList = find(n => n.toLowerCase() === SWL_POWER_SITES_FILE);
  if (schedule === null) throw new Error('The transmitter power file does not hold a schedule (its contents may have changed)');
  return parseHfccSchedule(schedule, siteList === null ? {} : parseHfccSites(siteList), Date.now());
}

function swlPayload() {
  return { health: { ...swlHealth }, siteName: SWL_SITE_NAME, siteUrl: SWL_SITE_URL, languages: swlCodes.languages, countries: swlCodes.countries, sites: swlCodes.sites, rows: swlRows,
    power: { siteName: SWL_POWER_SITE_NAME, siteUrl: SWL_POWER_SITE_URL, rows: swlPowerRows } };
}

// The season's schedule file. Around a season change the new file may not be published yet (404):
// the season before is then still the right one.
async function fetchSwlSchedule() {
  const season = swlSeason(Date.now());
  const get = s => httpGet(`${SWL_DATA_URL}sked-${swlSeasonName(s)}.csv`, {}, HTTP_MAX_REDIRECTS, SWL_ENCODING);
  try { return { season, text: await get(season) }; }
  catch (e) {
    if (!/\(404/.test(e.message || '')) throw e;
    const before = swlSeasonBefore(season);
    return { season: before, text: await get(before) };
  }
}

async function pollSwl() {
  try {
    const { season, text } = await fetchSwlSchedule();
    const { rows, unreadable } = parseSwlSchedule(text, season.letter);
    swlRows = rows;
    swlSeasonLoaded = season;
    Object.assign(swlHealth, { status: 'OK', lastRefresh: Date.now(), rows: rows.length, season: swlSeasonName(season).toUpperCase(), error: null });
    httpLog('Shortwave', `Shortwave schedule loaded: ${rows.length} broadcasts (season ${swlHealth.season})${unreadable ? `, ${unreadable} lines could not be read` : ''}`);
  } catch (e) {
    // Keep the last good schedule in use; the tab's source line says it is not fresh
    const why = e.message || e.code || 'site could not be reached';
    Object.assign(swlHealth, { status: swlRows.length ? 'STALE' : 'FAILED', error: why });
    console.error(`[swl] schedule not updated: ${why}`);
    httpLog('Shortwave', `Shortwave schedule not updated: ${why}`);
  }
  if (swlRows.length) {
    // The code names are a help, not a need: without them the tab shows the bare codes
    try {
      swlCodes = parseSwlCodes(await httpGet(SWL_DATA_URL + SWL_CODES_FILE, {}, HTTP_MAX_REDIRECTS, SWL_ENCODING));
      swlHealth.codesError = null;
    } catch (e) {
      swlHealth.codesError = e.message || 'the list of codes could not be loaded';
      console.error(`[swl] code names not updated: ${swlHealth.codesError}`);
      httpLog('Shortwave', `Language and country names not updated: ${swlHealth.codesError}`);
    }
    // Transmitter power is a help too: without it the tab shows no power and rates every station as typical
    try {
      const { rows, unreadable } = await fetchSwlPower(swlSeasonLoaded);
      swlPowerRows = rows;
      Object.assign(swlHealth, { powerRows: rows.length, powerError: null });
      httpLog('Shortwave', `Transmitter power loaded for ${rows.length} broadcasts${unreadable ? `, ${unreadable} lines could not be read` : ''}`);
    } catch (e) {
      swlHealth.powerError = e.message || 'the transmitter power file could not be loaded';
      console.error(`[swl] transmitter power not updated: ${swlHealth.powerError}`);
      httpLog('Shortwave', `Transmitter power not updated: ${swlHealth.powerError}`);
    }
  }
  broadcast({ type: 'swl_status', data: { health: { ...swlHealth } } });
}

// Started by the first browser that opens the Shortwave tab; resolves when the first fetch is done
function ensureSwlLoading() {
  if (!swlFirstLoad) {
    swlHealth.status = 'LOADING';
    swlFirstLoad = new Promise(resolve => {
      keepFetching('swl', () => pollSwl().then(resolve), SWL_POLL_MS, () => !!swlHealth.error);
    });
  }
  return swlFirstLoad;
}

app.get('/api/swl', async (_req, res) => {
  await ensureSwlLoading();
  res.json(swlPayload());
});

// --- PSK Reporter live feed (band activity strip) ---
// PSK Reporter collects what thousands of stations running FT8 and other digital modes are decoding
// right now. Its live feed is an MQTT broker (mqtt.pskreporter.info). Spot On subscribes only to
// reports from RECEIVERS in the Home Grid's 4-character square and the 8 squares around it, so the
// band strip knows what is really being heard near the user, within seconds.
//
// Terms of the feed (read 2026-12-29 at mqtt.pskreporter.info) - keep to them:
//  * One connection per user, filtered to the user's own area. Never subscribe to whole bands or
//    to everything.
//  * The client id starts with the program's name.
//  * Reconnect gently: seconds at first, growing to a couple of minutes.
//  * The credit line PSK_CREDIT must be shown to the user.
// PSK Reporter's query API (retrieve.pskreporter.info) must not be asked more than once every five
// minutes; Spot On does not use it at all.
//
// The feed is read-only and needs no login. The only MQTT packets used are CONNECT, SUBSCRIBE,
// PINGREQ and DISCONNECT out; CONNACK, SUBACK, PUBLISH and PINGRESP in (MQTT 3.1.1).
// openPskStream is the only outbound MQTT connection.

const MQTT_CONNECT = 0x10, MQTT_CONNACK = 0x20, MQTT_PUBLISH = 0x30, MQTT_SUBSCRIBE = 0x82,
      MQTT_SUBACK = 0x90, MQTT_PINGREQ = 0xC0, MQTT_PINGRESP = 0xD0, MQTT_DISCONNECT = 0xE0;
const MQTT_SUBACK_REFUSED = 0x80;
const MQTT_LENGTH_MAX_BYTES = 4;
const GRID_FIELDS = 'ABCDEFGHIJKLMNOPQR';
const GRID_CELLS_PER_AXIS = GRID_FIELDS.length * 10;   // 180 squares east-west and north-south

let pskSocket         = null;
let pskReconnectTimer = null;
let pskPingTimer      = null;
let pskStallTimer     = null;
let pskBroadcastTimer = null;
let pskReconnectDelay = PSK_RECONNECT_MIN_MS;
let pskStarted        = false;   // true once the server is listening (see startBackgroundFetches)
let pskSquares        = [];      // the grid squares subscribed to
let pskStations       = new Map();   // band -> Map(callsign -> last heard, epoch ms)
let pskStationCount   = 0;
let pskUnreadable     = 0;       // reports that could not be used, since the server started
let pskReports        = 0;       // reports used, since the server started
const pskHealth       = { status: 'IDLE', error: null, since: 0 };   // since: when the feed last became OK
const PSK_BAND_NAMES  = new Set(BANDS.map(b => b[2]));

// The 4-character square of a grid and the 8 squares around it (fewer at the poles)
function pskSquaresFor(grid) {
  const g = String(grid || '').trim().toUpperCase();
  if (!SETUP_GRID_RE.test(g)) return [];
  const lon = GRID_FIELDS.indexOf(g[0]) * 10 + Number(g[2]);
  const lat = GRID_FIELDS.indexOf(g[1]) * 10 + Number(g[3]);
  const squares = [];
  for (let dLat = -1; dLat <= 1; dLat++) {
    const la = lat + dLat;
    if (la < 0 || la >= GRID_CELLS_PER_AXIS) continue;
    for (let dLon = -1; dLon <= 1; dLon++) {
      const lo = (lon + dLon + GRID_CELLS_PER_AXIS) % GRID_CELLS_PER_AXIS;   // east-west wraps round
      squares.push(GRID_FIELDS[Math.floor(lo / 10)] + GRID_FIELDS[Math.floor(la / 10)] + (lo % 10) + (la % 10));
    }
  }
  return squares;
}

function mqttString(text) {
  const body = Buffer.from(text, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(body.length);
  return Buffer.concat([len, body]);
}

function mqttPacket(type, body) {
  const lenBytes = [];
  let n = body.length;
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    lenBytes.push(b);
  } while (n > 0);
  return Buffer.concat([Buffer.from([type, ...lenBytes]), body]);
}

// Takes complete packets off the front of buf. Returns { packets: [{ type, body }], rest }.
// Throws when a packet is longer than PSK_PACKET_MAX_BYTES or its length cannot be read.
function mqttSplit(buf) {
  const packets = [];
  let at = 0;
  for (;;) {
    if (buf.length - at < 2) break;
    let len = 0, used = 0, done = false;
    while (at + 1 + used < buf.length && used < MQTT_LENGTH_MAX_BYTES) {
      const b = buf[at + 1 + used];
      len += (b & 0x7F) * Math.pow(128, used);
      used++;
      if (!(b & 0x80)) { done = true; break; }
    }
    if (!done) {
      if (used >= MQTT_LENGTH_MAX_BYTES) throw new Error('The live feed sent something that is not the expected data');
      break;   // the length itself has not all arrived yet
    }
    if (len > PSK_PACKET_MAX_BYTES) throw new Error('The live feed sent something that is not the expected data');
    const start = at + 1 + used;
    if (buf.length < start + len) break;
    packets.push({ type: buf[at], body: buf.subarray(start, start + len) });
    at = start + len;
  }
  return { packets, rest: buf.subarray(at) };
}

// One report: { band, call, at } or null when it cannot be used
function parsePskReport(body, flags, now) {
  if (body.length < 2) return null;
  const topicLen = body.readUInt16BE(0);
  let at = 2 + topicLen;
  if (flags & 0x06) at += 2;   // a message id follows the topic when the quality-of-service is not 0
  if (at > body.length) return null;
  let msg;
  try { msg = JSON.parse(body.subarray(at).toString('utf8')); }
  catch (e) { return null; }   // counted by the caller as unreadable
  if (!msg || typeof msg !== 'object') return null;
  const band = String(msg.b || '').toLowerCase();
  const call = String(msg.sc || '').toUpperCase();
  const sec  = Number(msg.t_tx || msg.t);
  if (!PSK_BAND_NAMES.has(band) || !CALLSIGN_RE.test(call) || !Number.isFinite(sec)) return null;
  const heardAt = sec * 1000;
  if (heardAt > now + PSK_FUTURE_LEEWAY_MS || heardAt < now - PSK_WINDOW_MS) return null;
  return { band, call, at: Math.min(heardAt, now) };
}

function notePskReport(r) {
  let calls = pskStations.get(r.band);
  if (!calls) { calls = new Map(); pskStations.set(r.band, calls); }
  const before = calls.get(r.call);
  if (before === undefined) {
    if (pskStationCount >= PSK_STATIONS_MAX) return;   // full until the next clean-up; a busy day cannot grow memory
    pskStationCount++;
  }
  if (before === undefined || r.at > before) calls.set(r.call, r.at);
  pskReports++;
}

function prunePskStations(now) {
  for (const [band, calls] of pskStations) {
    for (const [call, at] of calls) {
      if (now - at > PSK_WINDOW_MS) { calls.delete(call); pskStationCount--; }
    }
    if (!calls.size) pskStations.delete(band);
  }
}

function pskPayload() {
  const now = Date.now();
  prunePskStations(now);
  const bands = {};
  for (const [band, calls] of pskStations) {
    const recent = [...calls.entries()].sort((x, y) => y[1] - x[1]).slice(0, PSK_CALLS_PER_BAND_MAX);
    bands[band] = { count: calls.size, calls: recent.map(([call]) => call) };
  }
  return {
    at: now,
    health: { status: pskHealth.status, error: pskHealth.error, since: pskHealth.since },
    squares: pskSquares,
    windowMinutes: PSK_WINDOW_MS / 60000,
    bands,
    credit: PSK_CREDIT,
  };
}

function broadcastPsk() { broadcast({ type: 'psk_activity', data: pskPayload() }); }

function setPskHealth(status, error = null) {
  const was = pskHealth.status;
  Object.assign(pskHealth, { status, error, since: status === 'OK' ? (was === 'OK' ? pskHealth.since : Date.now()) : 0 });
  broadcastPsk();
}

function clearPskTimers() {
  clearTimeout(pskReconnectTimer); pskReconnectTimer = null;
  clearInterval(pskPingTimer);     pskPingTimer = null;
  clearTimeout(pskStallTimer);     pskStallTimer = null;
}

// Close the connection and forget it. Its handlers check pskSocket, so a closed one does nothing more.
function closePskStream() {
  clearPskTimers();
  const sock = pskSocket;
  pskSocket = null;
  if (sock) {
    if (!sock.destroyed) { sock.end(mqttPacket(MQTT_DISCONNECT, Buffer.alloc(0))); sock.destroy(); }
  }
}

function pskLost(why) {
  if (!pskSocket && !pskReconnectTimer && pskHealth.status === 'IDLE') return;
  const lasted = pskHealth.status === 'OK' && Date.now() - pskHealth.since >= PSK_STABLE_MS;
  closePskStream();
  if (lasted) pskReconnectDelay = PSK_RECONNECT_MIN_MS;
  const wait = pskReconnectDelay;
  pskReconnectDelay = Math.min(pskReconnectDelay * 2, PSK_RECONNECT_MAX_MS);
  const text = `${why}. Trying again in ${formatDelay(wait)}.`;
  console.error(`[psk] live feed lost: ${text}`);
  httpLog('PSK Reporter', `PSK Reporter live feed: ${text}`);
  setPskHealth('DOWN', text);
  pskReconnectTimer = setTimeout(() => { pskReconnectTimer = null; openPskStream(); }, wait);
}

function openPskStream() {
  closePskStream();
  if (!pskSquares.length) return;
  setPskHealth('CONNECTING');
  const clientId = `${PSK_CLIENT_NAME}-${crypto.randomBytes(6).toString('hex')}`;
  const sock = PSK_TLS ? tls.connect({ host: PSK_HOST, port: PSK_PORT, servername: PSK_HOST })
                       : net.connect({ host: PSK_HOST, port: PSK_PORT });
  pskSocket = sock;
  const mine = () => pskSocket === sock;
  let pending = Buffer.alloc(0);
  let subscribed = false;
  const lost = why => { if (mine()) pskLost(why); };
  const watch = (ms, why) => {
    clearTimeout(pskStallTimer);
    pskStallTimer = setTimeout(() => lost(why), ms);
  };
  watch(PSK_HANDSHAKE_MS, 'The live feed did not answer in time');

  sock.once(PSK_TLS ? 'secureConnect' : 'connect', () => {
    if (!mine()) return;
    sock.setNoDelay(true);
    const keep = Buffer.alloc(2);
    keep.writeUInt16BE(PSK_KEEPALIVE_S);
    // Protocol "MQTT" level 4 (3.1.1), clean session, no user name or password
    sock.write(mqttPacket(MQTT_CONNECT, Buffer.concat([mqttString('MQTT'), Buffer.from([4, 0x02]), keep, mqttString(clientId)])));
  });

  sock.on('data', chunk => {
    if (!mine()) return;
    let split;
    try { split = mqttSplit(pending.length ? Buffer.concat([pending, chunk]) : chunk); }
    catch (e) { lost(e.message); return; }
    pending = split.rest;
    if (subscribed) watch(PSK_STALL_MS, 'The live feed went silent');
    const now = Date.now();
    for (const p of split.packets) {
      const type = p.type & 0xF0;
      if (type === MQTT_PUBLISH) {
        const report = parsePskReport(p.body, p.type & 0x0F, now);
        if (report) notePskReport(report); else pskUnreadable++;
      } else if (type === MQTT_CONNACK) {
        if (p.body.length < 2 || p.body[1] !== 0) { lost('The live feed refused the connection'); return; }
        const topics = pskSquares.map(sq => Buffer.concat([mqttString(`${PSK_TOPIC_PREFIX}/+/+/+/+/+/${sq}/#`), Buffer.from([0])]));
        sock.write(mqttPacket(MQTT_SUBSCRIBE, Buffer.concat([Buffer.from([0, 1]), ...topics])));
      } else if (type === MQTT_SUBACK) {
        if (p.body.subarray(2).includes(MQTT_SUBACK_REFUSED)) { lost('The live feed refused the request for reports from your area'); return; }
        subscribed = true;
        watch(PSK_STALL_MS, 'The live feed went silent');
        pskPingTimer = setInterval(() => { if (mine()) sock.write(mqttPacket(MQTT_PINGREQ, Buffer.alloc(0))); }, PSK_KEEPALIVE_S * 500);
        setPskHealth('OK');
        httpLog('PSK Reporter', `PSK Reporter live feed connected: stations heard by receivers in ${pskSquares.join(', ')}. ${PSK_CREDIT}`);
      }
      // PINGRESP and anything else: arriving at all is what the stall watch needs
    }
  });
  sock.on('error', e => lost(plainNetError(e, 'the live feed')));
  sock.on('close', () => lost('The connection was dropped'));
}

// Called when settings are saved: follow a changed Home Grid
function pskFollowHomeGrid() {
  if (!pskStarted) return;
  const squares = pskSquaresFor(savedSettings && savedSettings[SETTING_HOME_GRID]);
  if (squares.join() === pskSquares.join()) return;
  pskSquares = squares;
  pskStations = new Map();   // what was heard around the old grid says nothing about the new one
  pskStationCount = 0;
  pskReconnectDelay = PSK_RECONNECT_MIN_MS;
  if (squares.length) { openPskStream(); return; }
  closePskStream();
  setPskHealth('IDLE');
}

function startPskFeed() {
  pskStarted = true;
  pskBroadcastTimer = setInterval(broadcastPsk, PSK_BROADCAST_MS);
  pskFollowHomeGrid();
}

// --- DMR activity (BrandMeister last-heard stream) ---
// The stream carries every transmission on the network (about 20 messages a second). The server
// keeps only group voice calls: who is talking now, and finished transmissions from the last
// DMR_WINDOW_MS. Browsers showing the DMR tab get a summary every DMR_BROADCAST_MS. The stream is
// opened when the first browser shows the tab and closed DMR_IDLE_STOP_MS after the last one leaves.

let dmrSocket          = null;
let dmrTickTimer       = null;
let dmrReconnectTimer  = null;
let dmrStallTimer      = null;
let dmrReconnectDelay  = DMR_RECONNECT_MIN_MS;
let dmrLastWatchedAt   = 0;
let dmrTalkgroupNames  = {};     // talkgroup number -> name, for talkgroups with no recent traffic
let dmrTalkgroupNamesAt = 0;
let dmrEnded           = [];     // finished transmissions inside the window, oldest first
const dmrActive        = new Map();   // session id -> transmission in progress
const dmrHealth = { name: DMR_NETWORK_NAME, status: 'IDLE', since: 0, error: null, read: 0, unreadable: 0 };

const dmrText = v => String(v == null ? '' : v).trim().slice(0, DMR_TEXT_MAX);

// One socket.io event frame ('42["mqtt",{"topic":"LH","payload":"{...}"}]') -> transmission record.
// Returns null for anything that is not a group voice call (private calls are never kept).
// Throws when the frame cannot be read.
function parseDmrEvent(frame) {
  const [eventName, body] = JSON.parse(frame.slice(2));
  if (eventName !== 'mqtt' || !body || body.topic !== 'LH') return null;
  const p = JSON.parse(body.payload);
  const types = Array.isArray(p.CallTypes) ? p.CallTypes : [];
  if (!types.includes('Group') || !types.includes('Voice')) return null;
  const tg    = Number(p.DestinationID);
  const start = Number(p.Start) * 1000;
  const stop  = Number(p.Stop) * 1000;
  if (!p.SessionID || !Number.isInteger(tg) || tg <= 0 || tg > DMR_MAX_TALKGROUP_ID || !(start > 0)) {
    throw new Error('transmission without session, talkgroup or start time');
  }
  return {
    session: String(p.SessionID),
    tg,
    tgName: dmrText(p.DestinationName),
    call:   dmrText(p.SourceCall).toUpperCase(),
    name:   dmrText(p.SourceName),
    id:     Number(p.SourceID) || 0,
    via:    dmrText(p.LinkTypeName),
    start,
    stop:   stop > 0 ? stop : 0,
    ended:  p.Event === 'Session-Stop' || stop > 0,
  };
}

function noteDmrTransmission(t) {
  const now = Date.now();
  if (!t.ended) {
    const known = dmrActive.get(t.session);
    dmrActive.set(t.session, { ...t, firstSeenAt: known ? known.firstSeenAt : now, seenAt: now });
    return;
  }
  dmrActive.delete(t.session);
  const stop = t.stop || now;
  if (stop - t.start >= DMR_MIN_TALK_MS) dmrEnded.push({ ...t, stop, at: now });
}

// Everything the DMR tab shows, computed once per tick and shared by all browsers.
function dmrSummary() {
  const now = Date.now();
  const cutoff = now - DMR_WINDOW_MS;
  let expired = 0;
  while (expired < dmrEnded.length && dmrEnded[expired].at < cutoff) expired++;
  if (expired) dmrEnded.splice(0, expired);
  for (const [id, t] of dmrActive) if (now - t.seenAt > DMR_SESSION_TIMEOUT_MS) dmrActive.delete(id);

  const groups = new Map();
  const groupFor = t => {
    let g = groups.get(t.tg);
    if (!g) {
      g = { tg: t.tg, name: '', count: 0, talkMs: 0, stations: new Set(), lastCall: '', lastName: '', lastAt: 0, active: false };
      groups.set(t.tg, g);
    }
    if (t.tgName) g.name = t.tgName;
    g.stations.add(t.call || t.id);
    return g;
  };
  for (const t of dmrEnded) {
    const g = groupFor(t);
    g.count++;
    g.talkMs += Math.min(t.stop - t.start, DMR_WINDOW_MS);   // a call already long under way when the stream opened
    if (t.at >= g.lastAt) { g.lastAt = t.at; g.lastCall = t.call || `ID ${t.id}`; g.lastName = t.name; }
  }
  const talking = [];
  for (const t of dmrActive.values()) {
    // The stream's clock and this PC's clock can differ: trust whichever says the call is longer
    const elapsed = Math.max(now - t.start, now - t.firstSeenAt);
    if (elapsed < DMR_MIN_TALK_MS) continue;
    const g = groupFor(t);
    g.active = true; g.lastAt = now; g.lastCall = t.call || `ID ${t.id}`; g.lastName = t.name;
    talking.push({ call: t.call, id: t.id, name: t.name, tg: t.tg, tgName: g.name, via: t.via, seconds: Math.round(elapsed / 1000) });
  }
  for (const row of talking) row.tgName = groups.get(row.tg).name || dmrTalkgroupNames[row.tg] || '';
  talking.sort((a, b) => b.seconds - a.seconds || a.tg - b.tg);

  const rows = new Map();
  for (const g of groups.values()) {
    rows.set(g.tg, {
      tg: g.tg, name: g.name || dmrTalkgroupNames[g.tg] || '', count: g.count,
      talkSeconds: Math.round(g.talkMs / 1000), stations: g.stations.size,
      lastCall: g.lastCall, lastName: g.lastName, lastAgoSeconds: Math.round((now - g.lastAt) / 1000), active: g.active,
    });
  }
  // Only registered talkgroups (the ones the network publishes a name for) are listed. Unnamed
  // numbers are a repeater's or one operator's own channel; a browser still gets one it has starred.
  const ranked = [...rows.values()].filter(r => r.name)
    .sort((a, b) => b.talkSeconds - a.talkSeconds || b.count - a.count || a.tg - b.tg);
  return { talking, rows, ranked, transmissions: ranked.reduce((n, r) => n + r.count, 0) };
}

function dmrPayload(summary, favorites) {
  const top = summary.ranked.slice(0, DMR_TOP_TALKGROUPS);
  const talking = summary.talking.filter(t => t.tgName || favorites.includes(t.tg));
  const sent = new Set(top.map(r => r.tg));
  const quiet = tg => ({ tg, name: dmrTalkgroupNames[tg] || '', count: 0, talkSeconds: 0, stations: 0, lastCall: '', lastName: '', lastAgoSeconds: null, active: false });
  // A favorite is always sent, busy or not, so "My Talkgroups" never loses a row
  const extra = favorites.filter(tg => !sent.has(tg)).map(tg => summary.rows.get(tg) || quiet(tg));
  return {
    talking: talking.slice(0, DMR_MAX_TALKING),
    talkingTotal: talking.length,
    talkgroups: [...top, ...extra],
    activeTalkgroups: summary.ranked.length,
    transmissions: summary.transmissions,
    health: { ...dmrHealth },
    network: DMR_NETWORK_NAME,
    listenUrl: DMR_LISTEN_URL,
    windowMinutes: DMR_WINDOW_MS / 60000,
  };
}

function dmrWatchers() {
  return wss ? [...wss.clients].filter(c => c.dmrWatching && c.readyState === WebSocket.OPEN) : [];
}

function sendDmrTo(clients) {
  if (!clients.length) return;
  const summary = dmrSummary();
  for (const client of clients) {
    // A browser can drop between the readyState check and the send; its close event cleans up
    try { client.send(JSON.stringify({ type: 'dmr_refresh', data: dmrPayload(summary, client.dmrFavorites || []) })); }
    catch (e) { console.error('[ws] send failed:', e.message); }
  }
}

function dmrTick() {
  const watchers = dmrWatchers();
  if (watchers.length) dmrLastWatchedAt = Date.now();
  else if (Date.now() - dmrLastWatchedAt > DMR_IDLE_STOP_MS) { stopDmrStream(); return; }
  sendDmrTo(watchers);
}

async function refreshDmrTalkgroupNames() {
  if (Date.now() - dmrTalkgroupNamesAt < DMR_TALKGROUP_POLL_MS) return;
  dmrTalkgroupNamesAt = Date.now();
  try {
    const list = JSON.parse(await httpGet(DMR_TALKGROUP_URL));
    if (!list || typeof list !== 'object' || Array.isArray(list) || !Object.keys(list).length) throw new Error('talkgroup list is not in the expected form');
    const names = {};
    for (const [tg, name] of Object.entries(list)) if (/^\d+$/.test(tg)) names[tg] = dmrText(name);
    dmrTalkgroupNames = names;
    httpLog('DMR', `${DMR_NETWORK_NAME} talkgroup names loaded: ${Object.keys(names).length}`);
  } catch (e) {
    // Not fatal: busy talkgroups carry their own name in the stream; only quiet favorites lose theirs
    dmrTalkgroupNamesAt = 0;
    console.error(`[dmr] talkgroup names not loaded: ${e.message}`);
    httpLog('DMR', `${DMR_NETWORK_NAME} talkgroup names not loaded: ${e.message || e.code}`);
  }
}

function dmrStreamDown(sock, why) {
  if (sock !== dmrSocket) return;            // an older connection reporting late
  dmrSocket = null;
  clearTimeout(dmrStallTimer);
  sock.terminate();
  dmrActive.clear();                         // their ends can no longer be seen
  Object.assign(dmrHealth, { status: 'DOWN', error: why });
  console.error(`[dmr] stream lost: ${why}; retrying in ${Math.round(dmrReconnectDelay / 1000)} s`);
  httpLog('DMR', `${DMR_NETWORK_NAME} activity stream not connected: ${why}. Trying again in ${formatDelay(dmrReconnectDelay)}.`);
  clearTimeout(dmrReconnectTimer);
  dmrReconnectTimer = setTimeout(openDmrStream, dmrReconnectDelay);
  dmrReconnectDelay = Math.min(dmrReconnectDelay * 2, DMR_RECONNECT_MAX_MS);
  sendDmrTo(dmrWatchers());
}

// The only outbound WebSocket in the server.
function openDmrStream() {
  clearTimeout(dmrReconnectTimer);
  if (!dmrTickTimer) return;                 // stopped while a retry was pending
  if (dmrHealth.status !== 'DOWN') Object.assign(dmrHealth, { status: 'CONNECTING', error: null });
  const sock = new WebSocket(DMR_STREAM_URL, { handshakeTimeout: DMR_HANDSHAKE_MS, maxPayload: HTTP_MAX_BYTES });
  dmrSocket = sock;
  const armStall = () => {
    clearTimeout(dmrStallTimer);
    dmrStallTimer = setTimeout(() => dmrStreamDown(sock, `nothing was received for ${formatDelay(DMR_STALL_MS)}`), DMR_STALL_MS);
  };
  armStall();
  sock.on('message', (data) => {
    if (sock !== dmrSocket) return;
    armStall();
    const frame = data.toString();
    if (frame[0] === '0') { sock.send('40'); return; }                 // transport open -> join the default namespace
    if (frame === '2')    { sock.send('3');  return; }                 // ping -> pong
    if (frame.startsWith('40')) {                                      // joined: ask for the full feed
      sock.send('42["join","everything"]');
      sock.send('42["sendCurrentSessions"]');
      dmrReconnectDelay = DMR_RECONNECT_MIN_MS;
      Object.assign(dmrHealth, { status: 'OK', since: Date.now(), error: null, read: 0, unreadable: 0 });
      httpLog('DMR', `${DMR_NETWORK_NAME} activity stream connected`);
      return;
    }
    if (frame.startsWith('44')) { dmrStreamDown(sock, 'the network refused the connection'); return; }
    if (!frame.startsWith('42')) return;                               // other protocol frames carry no data
    try {
      const t = parseDmrEvent(frame);
      dmrHealth.read++;
      if (t) noteDmrTransmission(t);
    } catch (e) {
      // One bad message must not stop the stream; the count is shown on the tab's source line
      dmrHealth.unreadable++;
      if (dmrHealth.unreadable === 1) console.error('[dmr] unreadable stream message:', e.message);
    }
  });
  sock.on('error', (e) => dmrStreamDown(sock, e.message || e.code || 'connection error'));
  sock.on('close', () => dmrStreamDown(sock, 'the network closed the connection'));
}

function startDmrStream() {
  if (dmrTickTimer) return;
  dmrLastWatchedAt = Date.now();
  dmrReconnectDelay = DMR_RECONNECT_MIN_MS;
  dmrHealth.status = 'IDLE';
  dmrTickTimer = setInterval(dmrTick, DMR_BROADCAST_MS);
  openDmrStream();
  refreshDmrTalkgroupNames();   // never rejects
}

function stopDmrStream() {
  clearInterval(dmrTickTimer);  dmrTickTimer = null;
  clearTimeout(dmrReconnectTimer);
  clearTimeout(dmrStallTimer);
  const sock = dmrSocket;
  dmrSocket = null;             // first, so the close event below is ignored
  if (sock) sock.terminate();
  dmrActive.clear();
  Object.assign(dmrHealth, { status: 'IDLE', since: 0, error: null });
  httpLog('DMR', `${DMR_NETWORK_NAME} activity stream closed (DMR tab not in use)`);
}

// Search All: stations heard on registered talkgroups (talking now, or finished within the window)
// whose callsign, name, talkgroup number or talkgroup name contains the query. One row per
// station and talkgroup, most recent first. Empty while the stream is closed.
function dmrSearch(query) {
  const now = Date.now();
  const found = new Map();
  const consider = (t, active) => {
    const tgName = t.tgName || dmrTalkgroupNames[t.tg] || '';
    if (!tgName) return;
    if (![t.call, t.name, String(t.tg), tgName].some(f => f.toLowerCase().includes(query))) return;
    const key = `${t.call || t.id}|${t.tg}`;
    const agoSeconds = active ? 0 : Math.round((now - t.at) / 1000);
    const known = found.get(key);
    if (known && known.agoSeconds <= agoSeconds) return;
    found.set(key, { call: t.call, id: t.id, name: t.name, tg: t.tg, tgName, active, agoSeconds });
  };
  for (const t of dmrEnded) if (now - t.at <= DMR_WINDOW_MS) consider(t, false);
  for (const t of dmrActive.values()) consider(t, true);
  return [...found.values()].sort((a, b) => a.agoSeconds - b.agoSeconds || a.tg - b.tg).slice(0, DMR_SEARCH_MAX_RESULTS);
}

app.get('/api/dmr/search', (req, res) => {
  const query = String(req.query.q || '').trim().toLowerCase().slice(0, DMR_TEXT_MAX);
  res.json({
    running: dmrHealth.status === 'OK',
    network: DMR_NETWORK_NAME,
    windowMinutes: DMR_WINDOW_MS / 60000,
    results: query ? dmrSearch(query) : [],
  });
});

// A browser says whether it is showing the DMR tab, and which talkgroups are its favorites.
function setDmrWatch(client, data) {
  client.dmrWatching = data.on === true;
  const favorites = Array.isArray(data.favorites) ? data.favorites : [];
  client.dmrFavorites = [...new Set(favorites.map(Number))]
    .filter(tg => Number.isInteger(tg) && tg > 0 && tg <= DMR_MAX_TALKGROUP_ID)
    .slice(0, DMR_MAX_FAVORITES);
  if (!client.dmrWatching) return;
  startDmrStream();
  sendDmrTo([client]);
}

// Last resort for any request that fails outside a route's own handling (for example a body
// that is not valid JSON). Answers in the same JSON shape as every other error and keeps
// stack traces and file paths on the server.
// Any other /api address: a JSON answer like every other route, not Express's HTML page
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Spot On does not know this request. Reload the page; if it keeps happening, restart Spot On.' });
});

app.use((err, _req, res, _next) => {
  const status = err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) console.error('[http] request failed:', err.stack || err.message);
  const plain = status === 400 ? 'Request could not be read'
              : status === 413 ? 'That is more data than Spot On accepts in one request — try a shorter list.'
              : (err.expose ? err.message : 'Request failed');
  res.status(status).json({ error: plain });
});

// --- Auto-shutdown when all browser tabs close ---

const SHUTDOWN_DELAY = 15000;
let shutdownTimer = null;
let everHadClient = false;

function cancelShutdown() {
  if (shutdownTimer) { clearTimeout(shutdownTimer); shutdownTimer = null; }
}

function scheduleShutdown() {
  cancelShutdown();
  shutdownTimer = setTimeout(() => { stopAllSources(); process.exit(0); }, SHUTDOWN_DELAY);
}

// --- Start server ---

const server = http.createServer(app);
wss = new WebSocketServer({ server, maxPayload: WS_MAX_PAYLOAD_BYTES, verifyClient: ({ origin, req }) =>   // same rules as /api
  isAllowedHost(req.headers.host) && isOwnOrigin(origin, req.headers.host, req.headers['sec-fetch-site']) });

const PING_INTERVAL = 30000;
setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) { client.terminate(); continue; }
    client.isAlive = false;
    client.ping();
  }
}, PING_INTERVAL);

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  // Without a listener a socket error would crash the server; the close event that follows cleans up
  ws.on('error', (e) => console.error('[ws] client connection error:', e.message));

  everHadClient = true;
  cancelShutdown();

  const send = (type, data) => ws.send(JSON.stringify({ type, data }));
  send('status', getCompositeStatus());

  // Send cached data immediately so each tab is populated before its next poll completes.
  // Live Spots, POTA and Special Events are sent even when empty: a page left open across a server
  // restart (or a Disconnect) must end up showing the same as a freshly loaded page. The backlog
  // carries BOOT_ID so such a page can tell a restarted server from a dropped link. RBN is not
  // replayed: it refills within seconds.
  send('spots_backlog', { spots: spotsBacklog(), bootId: BOOT_ID });
  send('pota_refresh', jsonSpotUnion('pota_refresh'));
  send('special_events_refresh', seStatePayload());
  if (rbnSkimmers.length)                            send('skimmer_list', rbnSkimmers);
  if (propData)                                      send('propagation', propData);
  if (propStatus)                                    send('propagation_status', propStatus);
  send('nets_refresh', netsPayload());   // always: a browser must see FAILED/STALE health even with no nets
  if (newsHealth.size)                               send('news_refresh', newsPayload());
  if (contestHealth.status !== 'LOADING')            send('contests_refresh', contestsPayload());
  send('skcc_status', skccPayload());    // always: the SKCC tab needs its links and the roster's state
  send('psk_activity', pskPayload());    // always: the band strip shows whether the live feed is working

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); }
    catch (e) { console.error('[ws] ignored a browser message that was not valid JSON:', e.message); return; }
    if (msg && msg.type === 'dmr_watch') setDmrWatch(ws, msg.data || {});
  });

  ws.on('close', () => {
    if (everHadClient && wss.clients.size === 0) scheduleShutdown();
  });
});

loadEnvFile();
loadDupeConfig();
loadNetsConfig();
loadSettings();
applySetupAnswers();

// Fetches that run whether or not the user has pressed Connect. Started only once the server is
// listening: a second copy of Spot On on a busy port must exit without loading any site.
function startBackgroundFetches() {
  keepFetching('solar', pollPropData, PROP_POLL_MS, () => !propStatus || !propStatus.ok);
  keepFetching('skimmers', pollRbnSkimmers, RBN_SKIMMER_POLL_MS, count => !count);
  startNetsPolling();
  startNewsPolling();
  startContestPolling();
  startSkccPolling();
  startPskFeed();
}

server.on('error', (e) => {
  const why = e.code === 'EADDRINUSE' ? `port ${PORT} is already in use (is Spot On already running?)` : e.message;
  console.error(`Spot On could not start: ${why}`);
  process.exit(1);
});
// The WebSocket server repeats the web server's errors; the handler above already reports them.
// Without a listener here a busy port ended in a stack trace instead of the message above.
wss.on('error', (e) => { if (e.syscall !== 'listen') console.error('[ws] server error:', e.message); });

server.listen(PORT, HOST, () => {
  console.log(`Spot On server running at http://localhost:${PORT} (listening on ${HOST})`);
  startBackgroundFetches();
  if (LAUNCHED_BY_LAUNCHER) {
    setTimeout(() => {
      if (everHadClient) return;
      console.log(`${new Date().toISOString()} No browser window opened Spot On within ${formatDelay(LAUNCH_NO_BROWSER_EXIT_MS)}, so it has stopped. Double-click start-dxspots to start it again.`);
      stopAllSources();
      process.exit(0);
    }, LAUNCH_NO_BROWSER_EXIT_MS);
  }
});

// Last-resort handlers. The server runs hidden (the launcher sends stderr to spoton.log), and a
// server that dies leaves the browser saying "Server not reachable" with nobody to restart it.
// So both are logged with a timestamp and the server keeps running: every source, poll and route
// already handles its own errors, so anything reaching here is one failed operation, not
// corrupt shared state.
const logFatal = (what, err) =>
  console.error(`${new Date().toISOString()} [process] ${what} (Spot On keeps running):`, (err && err.stack) || err);
process.on('unhandledRejection', reason => logFatal('unhandled promise rejection', reason));
process.on('uncaughtException', err => logFatal('unexpected error', err));
