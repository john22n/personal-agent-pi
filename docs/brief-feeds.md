# Optional morning-brief sources (#8)

`src/brief-feeds.ts` exports
`readFeeds(preferences: Preferences, zone: string, now: number): Promise<Feeds>`.
Use the shared types from `src/schedule-types.ts`. `now` is the brief's reference
instant in epoch **milliseconds**; `zone` is the owner's IANA timezone. Invalid
timezones or instants leave requested sources unavailable without making requests.
This adapter does not implement scheduling, inference, delivery, or #9's live ticker.

## Configuration and privacy

Both server environment switches default **off**. Only the exact value `1` enables
a switch; `true`, an empty value, and absence do not.

| Server configuration | Effect |
| --- | --- |
| `BRIEF_FEEDS_ENABLED=1` | Allows explicitly requested Open-Meteo weather. Required for sports too. |
| `BRIEF_ESPN_ENABLED=1` | Additionally allows the experimental ESPN adapter. **Do not set this without resolving the permission blocker below.** |

Neither switch is enabled by this change. Do not expose them as browser-controlled
request parameters. Import the adapter only from the server (it imports
`node:process`, so it is not browser-bundle compatible). The server caller must
already have verified the owner and persisted the owner's explicit preferences.
Pass only `{ city, nba, nfl }`, timezone, and reference time. Do not pass tasks,
approvals, conversation text, account information, or model context. Extra fields
are ignored, never serialized. There are no model calls, API keys, paid providers,
alternate endpoints, external writes, or automatic retries.

Weather sends the explicitly opted-in city to Open-Meteo, then resolved coordinates,
timezone and date to its forecast endpoint. Do not put private notes in city text.
Sports requests send only league, public date window and result limit: favorite
teams are filtered locally, not sent upstream. Ordinary network metadata, such as
the server IP, remains visible to providers. This implementation does not log
request URLs, response bodies, or preferences.

## Exact accepted preferences and suggested input labels

All three fields are strings. A blank or whitespace-only field disables that
source independently and omits its property from the result.

- **Weather city (optional)**: `city` is trimmed, 2–100 characters, without control
  characters. It is an Open-Meteo city search, not a URL or arbitrary endpoint.
  A location qualifier such as `Paris, France` can disambiguate the search. The
  first geocoding result is used; this prototype does not offer a city picker or
  return a resolved city label. Review ambiguous choices before deployment.
- **NBA favorites (optional; comma-separated ESPN codes)**: `nba` accepts 1–5
  distinct codes, case-insensitive, trimmed around commas; duplicates collapse.
  Example: `BOS, NY`. Full names, numeric IDs, other delimiters, empty comma
  entries and unknown codes are not accepted. Maximum raw input: 100 characters.
- **NFL favorites (optional; comma-separated ESPN codes)**: same rules for `nfl`.
  Example: `NE, SEA`. Each league has its own allowlist.

Accepted NBA codes:

```text
ATL BOS BKN CHA CHI CLE DAL DEN DET GS HOU IND LAC LAL MEM MIA
MIL MIN NO NY OKC ORL PHI PHX POR SAC SA TOR UTAH WSH
```

Accepted NFL codes:

```text
ARI ATL BAL BUF CAR CHI CIN CLE DAL DEN DET GB HOU IND JAX KC
LAC LAR LV MIA MIN NE NO NYG NYJ PHI PIT SEA SF TB TEN WSH
```

These are ESPN codes, not interchangeable with other providers' codes: use `GS`,
`NY`, `NO`, `SA`, `UTAH`, not `GSW`, `NYK`, `NOP`, `SAS`, `UTA`. Invalid nonblank
input produces `null` for that source, with no external call for it. Input
validation errors should be shown by the scheduling form before saving.

## Output, time and honest labels

| Result | Meaning / suggested label |
| --- | --- |
| Missing property | Preference blank: do not show the source. |
| `weather: null`, `nba: null`, or `nfl: null` | Requested but disabled, invalid, unsupported, failed, malformed, oversized, timed out or unavailable. Show **Unavailable**, never “no games”. |
| `weather: { at, degrees, high, low, conditions }` | **Weather — °C**. `at` is the provider's current model-valid timestamp, not fetch time. High/low are for the reference date in the owner's timezone. Show **Conditions valid at …**, not “observed now”. |
| League `{ at, games: [] }` | Successful parsed response with no matching games returned. Show **No favorite-team games returned for yesterday or the next 14 days**; do not claim a whole season has no games. |
| League `{ at, games: [...] }` | Previous local calendar-day games plus the earliest upcoming scheduled/delayed game for each favorite within today through local day +14 inclusive. Sort by start, remove duplicate events. |

All output timestamps are epoch milliseconds. Format dates and game starts in the
owner's timezone. Previous day means calendar day, not the last 24 hours (DST days
can have 23 or 25 hours). Upcoming games must start at or after `now`. This is a
bounded lookahead, not a guarantee that a favorite's next season has been found.
Games are grouped by their scheduled start date, not final-whistle date.

ESPN does not provide a reliable source-updated timestamp in this prototype's
scoreboard contract. League `at` is therefore actual successful retrieval time,
captured with the server clock; label it **ESPN — checked at …**, never “source
updated” or “live”. No source freshness is inferred from retrieval time. Weather
timestamps older than three hours or more than fifteen minutes ahead of `now`
are rejected. Unknown WMO codes, wrong units, missing temperatures or mismatched
daily dates also make weather unavailable. Zero temperatures/scores are valid.

Game status labels are **Final**, **Scheduled**, **In progress (snapshot)**, and
**Delayed / postponed**. Completed final games require numeric scores and a
completed final status. In-progress previous-day snapshots can include scores,
but are never advertised as live. Scheduled/delayed games deliberately omit
upstream placeholder scores. Cancelled, unknown, malformed or inconsistent events
make the entire league unavailable instead of silently disappearing into an empty
list. A postponed game's start may be provisional.

Feeds are independent: one league or weather can be unavailable while another
succeeds. The shared `Feeds` type has no within-league partial/error field, so any
malformed event, conflicting duplicate, or response at the 200-event cap makes
that league `null`. There is no stale cache and no timestamp advancement on
failure. Do not replace `null` with fabricated values or an empty list.

## Network bounds

Only these exact HTTPS origins and paths are allowlisted:

```text
https://geocoding-api.open-meteo.com/v1/search
https://api.open-meteo.com/v1/forecast
https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard
https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard
```

Each request has a 1.8-second deadline covering headers **and body**, with abort
and an independent timeout race. Redirects are errors. Credentials are omitted;
no caller headers are forwarded. Only successful JSON responses are parsed.
Decoded body bytes are counted while streaming, even without `Content-Length`:
64 KiB per Open-Meteo response and 2 MiB per scoreboard. The limit is also checked
against any declared content length. Values, coordinates, units, statuses and
timestamps are validated before use; arbitrary provider text/HTML is not emitted.

One invocation makes at most four GETs: geocoding then forecast, plus one
scoreboard per requested league, running independently. The weather chain takes
at most approximately 3.6 seconds of network waiting; each league at most 1.8
seconds. Timers are cleared. There is no polling, scheduler, retry or global cache
here. The authenticated scheduler must bound invocations and persist a brief's
snapshot; do not call this on every page render or use it as #9's refresh loop.

The experimental scoreboard query requests a padded range (local day −2 through
+15) with `limit=200`, then applies the exact local windows itself. This avoids
assuming the provider's date buckets equal the owner's timezone. ESPN's endpoint
is undocumented: date-range acceptance, completeness, week/season behavior and
schema must be independently verified **after obtaining permission**, before any
activation. A rejected range makes the league unavailable; there is no silent
fallback to “today”. A successful empty array means only “no matching games
returned”, not proof of upstream coverage. No live API calls were used to validate
this prototype; all fixture data is synthetic.

## Source review, attribution and deployment gate

Reviewed public documentation and terms on 2027-01-01; this is not legal advice.
Re-review current terms, privacy, attribution and expected volume **before any
deployment**, including private deployment. Neither a reachable anonymous endpoint
nor these configuration flags grant permission.

### Open-Meteo

- [Forecast API](https://open-meteo.com/en/docs) documents current temperature,
  WMO weather codes, daily high/low, IANA timezone, Celsius and Unix-time options.
  Current conditions are model data, not a guaranteed weather-station observation.
- [Geocoding API](https://open-meteo.com/en/docs/geocoding-api) documents city
  search and GeoNames-derived coordinates.
- [Terms](https://open-meteo.com/en/terms) restrict the free API to non-commercial
  use, below 10,000 calls/day, 5,000/hour and 600/minute; consult current
  [pricing/limits](https://open-meteo.com/en/pricing) too. No uptime or accuracy
  guarantee. Free data licensing does not waive service-use restrictions.
- [Licence and contributing sources](https://open-meteo.com/en/licence) and
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) require attribution and
  indication of modifications. Beside weather or in accessible source credits,
  include **Weather data by [Open-Meteo.com](https://open-meteo.com/)**, a licence
  link, and **Location data by [GeoNames](https://www.geonames.org/) via
  [Open-Meteo](https://open-meteo.com/)**. Describe this adapter's selection of
  current conditions and owner-timezone daily extrema. Preserve applicable
  source notices, do not imply endorsement. No logos are copied.

The free API can fit a permitted non-commercial personal prototype. If the actual
deployment is commercial or otherwise not permitted, leave weather off. This work
does not authorize a paid plan, require a key, or choose a paid fallback.

### ESPN: permission blocker, not a deployment-ready free feed

The anonymous scoreboard is an **undocumented** public endpoint, not an official
open-data licence or supported developer contract. The
[Disney Terms of Use](https://disneytermsofuse.com/english/) explicitly include
ESPN; §2.B.x restricts scripted/automated access and extraction without express
written permission. §§2.A–B also restrict redistribution, commercial uses and AI
uses. The current endpoint is therefore **not established as suitable for
deployment**. Leave `BRIEF_ESPN_ENABLED` absent until the owner has obtained and
reviewed the necessary express permission and verified its scope. A mere local
flag or general “terms reviewed” acknowledgement is not that permission.

If permission is obtained, satisfy its attribution/redistribution requirements,
identify the source as **Scores/schedules: ESPN**, link to
[NBA](https://www.espn.com/nba/) or [NFL](https://www.espn.com/nfl/), and show the
retrieval time and snapshot limitations. Attribution alone is not permission.
Do not send any ESPN material to a model. This adapter contains no team logos,
provider descriptions or articles. Do not publish fixture output as official data.
If permission cannot be obtained, leave sports unavailable; selecting another
provider is a separate reviewed decision, with no paid or key-based fallback in
this change.

## Verification

Run `node --test test/brief-feeds.test.ts`. Every test replaces `fetch`; no external
API, real city preference, model, key or owner data is used. Tests cover opt-ins,
blank inputs, team formats, timezone/DST boundaries, timestamps and units, absent
fields, malformed/partial scores, independent league failures, empty success,
redirect/error responses, JSON/body limits, and hanging headers/body deadlines.
This is adapter proof, not permission, live API interoperability, a deployed
attribution UI, scheduler delivery proof, or #9 live-ticker verification.
