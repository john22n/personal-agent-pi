# Private score API (#9)

The browser runner verifies the signed owner before serving `GET /api/scores`
(`/scores` behind Nginx). No query, mutation, private bearer access, Chat model
or Pi storage read is needed. Without `SCORES_SOCKET` it returns `{"disabled":true}`.
A missing or broken configured service returns 503. The Go service has no TCP
listener. Only the runner and service should have access to its Unix socket.

## Local use

Run `go -C scores test -race ./...` and `go -C scores vet ./...` with Go 1.26+
on Linux. Tests use synthetic feeds. No key is needed. For an authorized live
trial, use a dedicated private 0700 directory owned by the service user. Set
`SCORES_SOCKET` to the same absolute socket path inside it for both processes.
Run `go -C scores run .` as the runner user with only the score service's
configuration and a server-only `STATPAD_API_KEY`. Do not pass the service
storage or model credentials. Leave the socket unset on the runner and stop
the service to disable. The current container image does not launch the service.

`SCORES_TIMEZONE` is an IANA zone (default UTC). `SCORES_FAVORITES` is a
comma-separated list of provider team IDs. Only the schedule range, league,
conditional validator and provider authentication go upstream. Favorites stay
local. No automatic fallback or background polling runs.

Chat and Today share a compact ticker. The scoreboard's stars override the
server's per-team defaults on this device, and its timezone selector changes
display times only. The server timezone still defines the schedule day. The
browser saves these preferences locally, never in model context or upstream.
Use previous/next, swipe, or pause the five-second rotation. Reduced motion
starts paused. A paused game stays selected by league and ID across ranking
changes. Opening the scoreboard stops rotation but keeps results fresh.
When storage is blocked, preferences apply in memory only.

## Response contract

`source`, `timezone`, `leagues.nba`, `leagues.nfl` and one ordered `games` array
cover the selected local schedule day. A single range request per league also
includes the previous day so games in progress, at halftime, delayed, suspended
or reported as ending today survive midnight. Filter by `league` without reordering.
Favorites precede other teams; within each group live games come first, then
start time (unknown last), league and game ID. `scheduleOrder` preserves that
last tie-break sequence across local preference changes. Schedule timestamps are RFC 3339 instants.
Use `scheduled_at` for tipoff or kickoff and `updated_at` for each score.
Missing scores are null. `complete` and `closed` mean final. Keep delayed,
suspended and postponed labels distinct. Only show Live when `live` is true,
the league is `ok` and the game update is younger than `liveWindowMs` (90 seconds).
Live clock and possession come from the same snapshot as the score.
Non-live situations carry a separate `situationAt` timestamp. Omit them if
either reported score conflicts with the game's score.

Each league reports the schedule `date`, the latest game update `sourceAt`
(null for an empty board), and last successful validation `checkedAt`.
`observation.at` is the last upstream attempt's completion time in Unix epoch
milliseconds. `durationMs` and `reason` (null on success) describe that attempt.
A cache hit reuses the observation without advancing it. A conditional 304
counts as a successful observation and advances `checkedAt`, not `sourceAt`.
Failure preserves the previous snapshot
as `stale` without live badges, or returns `unavailable` before first success.
The in-memory cache resets on process restart. Poll only while visible, about
every 30 seconds. Concurrent reads share each league's four-second fetch.
An incomplete page or response over 1 MiB fails that league rather than silently
dropping games.

## Free provider comparison (2027-01-01)

| Source | Free allowance | Fit for the private ticker |
| --- | --- | --- |
| [Statpad](https://statpad.dev/docs/get-started/rate-limits) | 2,500 successful reads/month; unchanged 304s exempt | Selected for local development. [Game and live-state timestamps](https://statpad.dev/docs/api-reference/games/list-games) for both leagues. At four changed reads/minute, about 10 h 25 min/month. |
| [BALLDONTLIE](https://docs.balldontlie.io/nba) | 5 requests/minute; both Games endpoints free | Better polling allowance, but [NBA](https://www.balldontlie.io/openapi/nba.yml) lacks a game update timestamp and [NFL](https://www.balldontlie.io/openapi/nfl.yml) explicitly disclaims freshness for record writes. |
| [The Odds API](https://the-odds-api.com/#get-access) | 500 credits/month | [Two league requests with recent finals](https://the-odds-api.com/liveapi/guides/v4/#get-scores) cost four credits per refresh, about 62.5 minutes/month. |

[Statpad API terms](https://statpad.dev/terms/) permit storage and display in
an owner-operated product on an active plan, not raw feed redistribution. Keep
the provider visible, preserve notices, avoid league logos and do not imply
endorsement. Widget rules differ. [BALLDONTLIE](https://www.balldontlie.io/terms)
and [The Odds API](https://the-odds-api.com/terms-and-conditions.html) also allow
in-app display and caching. Recheck terms and actual plan coverage before release.
No provider guarantees instantaneous data. These are documentation estimates,
not live measurements.
