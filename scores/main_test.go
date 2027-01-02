package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type transport func(*http.Request) *http.Response

func (f transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r), nil }

func reply(code int, data string) *http.Response {
	return &http.Response{StatusCode: code, Header: http.Header{"Etag": {`"one"`}}, Body: io.NopCloser(strings.NewReader(data))}
}

const empty = `{"data":[],"live_states":[],"next_cursor":null}`
const sample = `{"data":[
 {"league":"nba","id":"one","home_team_id":"a","away_team_id":"b","home_team_alias":"AA","away_team_alias":"BB","status":"inprogress","phase":"live","started":true,"scheduled_at":"2025-12-31T23:00:00Z","updated_at":"2026-01-01T00:58:00Z"},
 {"league":"nba","id":"two","home_team_id":"c","away_team_id":"d","home_team_alias":"CC","away_team_alias":"DD","status":"postponed","scheduled_at":"2025-12-31T15:00:00Z","updated_at":"2025-12-31T14:00:00Z"}],
 "live_states":[{"game_id":"one","home_score":0,"away_score":12,"period":1,"clock_seconds":50,"updated_at":"2026-01-01T00:59:50Z"}],"next_cursor":null}`

type result struct {
	LiveWindowMs int
	Games        []game
	Leagues      map[string]snapshot
}

func read(t *testing.T, b *board) result {
	t.Helper()
	w := httptest.NewRecorder()
	b.ServeHTTP(w, httptest.NewRequest("GET", "/scores", nil))
	var out result
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil {
		t.Errorf("bad response: %s", w.Body)
	}
	return out
}

func TestSharedRefreshAndIndependentRecovery(t *testing.T) {
	now := time.Date(2026, 1, 1, 1, 0, 0, 0, time.UTC)
	zone, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	b := newBoard()
	b.now, b.zone, b.key = func() time.Time { return now }, zone, "fixture"
	b.favorites["d"] = true
	b.client = &http.Client{Transport: transport(func(r *http.Request) *http.Response {
		calls.Add(1)
		if r.URL.Host != "api.statpad.dev" || r.URL.Scheme != "https" || r.Header.Get("Authorization") != "Bearer fixture" || r.URL.Query().Get("from") != "2025-12-30T05:00:00Z" || r.URL.Query().Get("to") != "2026-01-01T05:00:00Z" {
			t.Error("unexpected request")
		}
		if r.URL.Path == "/v1/nfl/games" {
			if now.Second() == 30 {
				return reply(200, empty)
			}
			return reply(502, "")
		}
		if now.Second() == 30 {
			return reply(200, `{"data":[]}`)
		}
		if now.Minute() > 0 {
			if r.Header.Get("If-None-Match") != `"one"` {
				t.Error("missing validator")
			}
			return reply(304, "")
		}
		return reply(200, sample)
	})}
	var wg sync.WaitGroup
	for range 16 {
		wg.Go(func() { read(t, b) })
	}
	wg.Wait()
	first := read(t, b)
	if reason := first.Leagues["nfl"].Observation.Reason; reason == nil || *reason != "server" || first.Leagues["nba"].Observation.At != now.UnixMilli() {
		t.Fatal("upstream outcomes must be independent")
	}
	if first.Leagues["nfl"].Date != "2025-12-31" || first.LiveWindowMs != 90000 {
		t.Fatalf("missing requested day or live window: %+v", first)
	}
	if calls.Load() != 2 || first.Leagues["nfl"].State != "unavailable" || len(first.Games) != 2 || first.Games[0].Status != "postponed" || first.Games[0].HomeScore != nil || !first.Games[1].Live || *first.Games[1].HomeScore != 0 || *first.Games[1].AwayScore != 12 {
		t.Fatalf("bad first board: %+v", first)
	}
	now = now.Add(30 * time.Second)
	next := read(t, b)
	n := next.Leagues["nba"]
	if n.Observation.Reason == nil || *n.Observation.Reason != "invalid" || n.Observation.At != now.UnixMilli() || next.Leagues["nfl"].Observation.Reason != nil {
		t.Fatal("a malformed 200 fails while an empty schedule succeeds")
	}
	if n.State != "stale" || !n.CheckedAt.Equal(*first.Leagues["nba"].CheckedAt) || next.Games[1].Live || next.Leagues["nfl"].State != "ok" || next.Leagues["nfl"].SourceAt != nil {
		t.Fatalf("bad fallback: %+v", next)
	}
	now = now.Add(30 * time.Second)
	fresh := read(t, b)
	if !fresh.Games[1].Live || !fresh.Leagues["nba"].SourceAt.Equal(*n.SourceAt) || !fresh.Leagues["nba"].CheckedAt.Equal(now) {
		t.Fatal("304 must recover without advancing source time")
	}
	now = now.Add(20 * time.Second)
	cached := read(t, b)
	if cached.Leagues["nba"].Observation != fresh.Leagues["nba"].Observation || fresh.Leagues["nba"].Observation.Reason != nil || fresh.Leagues["nba"].Observation.At != now.Add(-20*time.Second).UnixMilli() {
		t.Fatal("304 revalidation is an observation, a cache hit is not")
	}
	expired := cached.Games[1]
	if expired.Live || calls.Load() != 6 || expired.SituationAt == nil || !expired.SituationAt.Equal(now.Add(-90*time.Second)) || *expired.Clock != 50 {
		t.Fatal("badge must expire without polling or losing the last reported clock and timestamp")
	}
}

var sampleDay = time.Date(2025, 12, 31, 0, 0, 0, 0, time.UTC)

func TestProviderLimitCodes(t *testing.T) {
	b := newBoard()
	b.now, b.zone = func() time.Time { return sampleDay }, time.UTC
	b.client = &http.Client{Transport: transport(func(r *http.Request) *http.Response {
		if r.URL.Path == "/v1/nba/games" {
			return reply(429, `{"code":"quota_exhausted","resets_at":"2025-12-31T00:00:00Z"}`)
		}
		return reply(429, `{"code":"rate_limited"}`)
	})}
	board := read(t, b)
	for league, want := range map[string]failureReason{"nba": "quota", "nfl": "rate-limit"} {
		if reason := board.Leagues[league].Observation.Reason; reason == nil || *reason != want {
			t.Errorf("expected %s for %s", want, league)
		}
	}
}

func TestMidnightRefreshKeepsRunningGameAndHonorsBackoff(t *testing.T) {
	now := sampleDay.Add(24*time.Hour - 5*time.Second)
	b := newBoard()
	b.now, b.zone = func() time.Time { return now }, time.UTC
	var nflCalls int
	b.client = &http.Client{Transport: transport(func(r *http.Request) *http.Response {
		if r.URL.Path == "/v1/nfl/games" {
			nflCalls++
			res := reply(429, "")
			res.Header.Set("Retry-After", "120")
			return res
		}
		if now.Day() == 1 && (r.URL.Query().Get("from") != "2025-12-31T00:00:00Z" || r.URL.Query().Get("to") != "2026-01-02T00:00:00Z" || r.Header.Get("If-None-Match") != "") {
			t.Error("wrong range or validator after midnight")
		}
		data := strings.Replace(sample, "2026-01-01T00:58:00Z", "2025-12-31T23:58:00Z", 1)
		return reply(200, strings.Replace(data, "2026-01-01T00:59:50Z", now.Format(time.RFC3339), 1))
	})}
	if len(read(t, b).Games) != 2 {
		t.Fatal("missing first day games")
	}
	now = now.Add(5 * time.Second)
	result := read(t, b)
	if reason := result.Leagues["nfl"].Observation.Reason; reason == nil || *reason != "rate-limit" {
		t.Fatal("Retry-After alone is not proof of quota exhaustion")
	}
	if nflCalls != 1 || result.Leagues["nba"].Date != "2026-01-01" || len(result.Games) != 1 || result.Games[0].ID != "one" || !result.Games[0].Live || !result.Games[0].Updated.Equal(now) {
		t.Fatalf("wrong midnight board: %+v", result)
	}
}

func TestNewerScoreDiscardsOlderSituation(t *testing.T) {
	data := strings.Replace(sample, `"updated_at":"2026-01-01T00:58:00Z"`, `"home_score":3,"away_score":12,"updated_at":"2026-01-01T01:00:00Z"`, 1)
	games, err := parseStatpadGames([]byte(data), "nba", sampleDay)
	if err != nil {
		t.Fatal(err)
	}
	g := games[0]
	if !g.Live || *g.HomeScore != 3 || g.Clock != nil || g.Period != nil {
		t.Fatalf("mixed score and situation: %+v", g)
	}
}

func TestFinalDetailsWithoutInlineLabels(t *testing.T) {
	data := `{"data":[{"id":"end","league":"nfl","home_team_id":"a","away_team_id":"b",
	"status":"closed","home_score":14,"away_score":0,"scheduled_at":"2025-12-31T22:00:00Z","ended_at":"2026-01-01T00:59:59Z","updated_at":"2026-01-01T01:00:00Z",
	"period_scores":[{"team_id":"a","period":1,"period_type":"regular","points":14}]}],
	"teams":[{"id":"a","alias":"AA","market":"North","name":"Example"}],
	"live_states":[{"game_id":"end","period":4,"clock_seconds":0,"home_score":7,"away_score":0,
	"updated_at":"2026-01-01T00:59:00Z","football":{"down":2,"yards_to_go":7}}],"next_cursor":null}`
	games, err := parseStatpadGames([]byte(data), "nfl", sampleDay.AddDate(0, 0, 1))
	if err != nil {
		t.Fatal(err)
	}
	g := games[0]
	if g.Live || g.Home != "AA" || g.HomeName != "Example" || g.Away != "" || *g.HomeScore != 14 || g.Period != nil || g.Clock != nil || g.Football != nil || *g.Periods[0].Points != 14 {
		t.Fatalf("incomplete final: %+v", g)
	}
}

func TestFeedValidation(t *testing.T) {
	for _, bad := range []string{`{`, `null`, strings.Replace(sample, `"nba"`, `"nfl"`, 1), strings.Replace(sample, `"one"`, `"two"`, 1), strings.Replace(sample, `"home_score":0`, `"home_score":-1`, 1), strings.Replace(sample, `"next_cursor":null`, `"next_cursor":"more"`, 1)} {
		if _, err := parseStatpadGames([]byte(bad), "nba", sampleDay); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
	details := strings.Replace(sample, `"period":1`, `"period":1,"possession_team_id":"b","basketball":{"home_fouls":3}`, 1)
	for _, status := range []string{"scheduled", "time_tbd", "complete", "closed", "delayed", "suspended", "cancelled"} {
		games, err := parseStatpadGames([]byte(strings.Replace(details, "inprogress", status, 1)), "nba", sampleDay)
		if err != nil || games[0].Live || games[0].Status != gameStatus(status) {
			t.Errorf("incorrect state for %s", status)
		} else if (status == "delayed" || status == "suspended") && (games[0].SituationAt == nil || games[0].SituationAt.Second() != 50 || *games[0].Clock != 50 || games[0].Possession != "b" || *games[0].Basketball.HomeFouls != 3) {
			t.Errorf("missing basketball details for %s", status)
		}
	}
}
