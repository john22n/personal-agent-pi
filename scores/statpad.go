package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type team struct {
	ID     string `json:"id"`
	Alias  string `json:"alias"`
	Market string `json:"market"`
	Name   string `json:"name"`
}

type periodScore struct {
	Team   string `json:"team_id"`
	Period int    `json:"period"`
	Kind   string `json:"period_type"`
	Points *int   `json:"points"`
}

type situation struct {
	Period     *int   `json:"period,omitempty"`
	Clock      *int   `json:"clock_seconds,omitempty"`
	Possession string `json:"possession_team_id,omitempty"`
	Football   *struct {
		Down         *int `json:"down"`
		Distance     *int `json:"yards_to_go"`
		Yardline     *int `json:"yardline"`
		HomeTimeouts *int `json:"home_timeouts"`
		AwayTimeouts *int `json:"away_timeouts"`
	} `json:"football,omitempty"`
	Basketball *struct {
		HomeFouls    *int `json:"home_fouls"`
		AwayFouls    *int `json:"away_fouls"`
		HomeTimeouts *int `json:"home_timeouts"`
		AwayTimeouts *int `json:"away_timeouts"`
	} `json:"basketball,omitempty"`
}

type gameStatus string

type game struct {
	ScheduleOrder int           `json:"scheduleOrder"`
	ID            string        `json:"id"`
	League        string        `json:"league"`
	HomeID        string        `json:"home_team_id"`
	AwayID        string        `json:"away_team_id"`
	Home          string        `json:"home_team_alias,omitempty"`
	Away          string        `json:"away_team_alias,omitempty"`
	HomeMarket    string        `json:"home_team_market,omitempty"`
	AwayMarket    string        `json:"away_team_market,omitempty"`
	HomeName      string        `json:"home_team_name,omitempty"`
	AwayName      string        `json:"away_team_name,omitempty"`
	Periods       []periodScore `json:"period_scores,omitempty"`
	HomeScore     *int          `json:"home_score"`
	AwayScore     *int          `json:"away_score"`
	Status        gameStatus    `json:"status"`
	Start         *time.Time    `json:"scheduled_at"`
	Updated       time.Time     `json:"updated_at"`
	SituationAt   *time.Time    `json:"situationAt,omitempty"`
	situation
	HomeFavorite bool `json:"home_favorite"`
	AwayFavorite bool `json:"away_favorite"`
	Favorite     bool `json:"favorite"`
	Live         bool `json:"live"`
}

type liveState struct {
	ID      string    `json:"game_id"`
	Home    *int      `json:"home_score"`
	Away    *int      `json:"away_score"`
	Updated time.Time `json:"updated_at"`
	situation
}

var invalid = errors.New("invalid scoreboard")

func negative(n *int) bool { return n != nil && *n < 0 }

func parseStatpadGames(data []byte, league string, day time.Time) ([]game, error) {
	var page struct {
		Games []struct {
			game
			Started bool       `json:"started"`
			Phase   string     `json:"phase"`
			Ended   *time.Time `json:"ended_at"`
		} `json:"data"`
		Teams  []team          `json:"teams"`
		States []liveState     `json:"live_states"`
		Cursor json.RawMessage `json:"next_cursor"`
	}
	if json.Unmarshal(data, &page) != nil || page.Games == nil || page.States == nil || string(page.Cursor) != "null" || len(page.Games) > 100 {
		return nil, invalid
	}
	teams := map[string]team{}
	for _, t := range page.Teams {
		if t.ID == "" || teams[t.ID].ID != "" {
			return nil, invalid
		}
		teams[t.ID] = t
	}
	states := map[string]liveState{}
	for _, s := range page.States {
		if s.ID == "" || states[s.ID].ID != "" || s.Home == nil || s.Away == nil || negative(s.Home) || negative(s.Away) || negative(s.Period) || negative(s.Clock) || s.Updated.IsZero() {
			return nil, invalid
		}
		states[s.ID] = s
	}
	games := make([]game, 0, len(page.Games))
	seen := map[string]bool{}
	for _, row := range page.Games {
		g := row.game
		for _, v := range []string{g.ID, g.HomeID, g.AwayID} {
			if strings.TrimSpace(v) == "" || len(v) > 128 {
				return nil, invalid
			}
		}
		if seen[g.ID] || g.League != league || g.HomeID == g.AwayID || g.Updated.IsZero() || negative(g.HomeScore) || negative(g.AwayScore) {
			return nil, invalid
		}
		seen[g.ID] = true
		home, away := teams[g.HomeID], teams[g.AwayID]
		g.Home, g.Away = cmp.Or(g.Home, home.Alias), cmp.Or(g.Away, away.Alias)
		g.HomeName, g.AwayName = cmp.Or(g.HomeName, home.Name), cmp.Or(g.AwayName, away.Name)
		g.HomeMarket, g.AwayMarket = cmp.Or(g.HomeMarket, home.Market), cmp.Or(g.AwayMarket, away.Market)
		for _, label := range []string{g.Home, g.Away, g.HomeMarket, g.AwayMarket, g.HomeName, g.AwayName} {
			if len(label) > 128 {
				return nil, invalid
			}
		}
		for _, p := range g.Periods {
			if p.Team != g.HomeID && p.Team != g.AwayID || p.Period < 1 || p.Points == nil || negative(p.Points) {
				return nil, invalid
			}
		}
		g.Live, g.Favorite = false, false
		g.situation = situation{}
		g.SituationAt = nil
		if g.Start == nil {
			return nil, invalid
		}
		previous := g.Start.Before(day)
		switch g.Status {
		case "scheduled", "created", "time_tbd":
			g.HomeScore, g.AwayScore = nil, nil
			if g.Status == "time_tbd" {
				// Statpad encodes TBD dates at US Eastern midnight, regardless of the display zone.
				previous = g.Start.UTC().Format(time.DateOnly) != day.Format(time.DateOnly)
				g.Start = nil
			}
		case "inprogress", "halftime":
			if s, ok := states[g.ID]; ok && !s.Updated.Before(g.Updated) {
				g.HomeScore, g.AwayScore, g.Updated = s.Home, s.Away, s.Updated
				g.situation, g.SituationAt = s.situation, &s.Updated
			}
			g.Live = row.Started && row.Phase == "live" && g.HomeScore != nil && g.AwayScore != nil
		case "complete", "closed", "delayed", "suspended", "postponed", "cancelled":
			if s, ok := states[g.ID]; ok && (g.HomeScore == nil || *g.HomeScore == *s.Home) && (g.AwayScore == nil || *g.AwayScore == *s.Away) {
				g.situation, g.SituationAt = s.situation, &s.Updated
			}
		default:
			return nil, invalid
		}
		delete(states, g.ID)
		if previous && g.Status != "inprogress" && g.Status != "halftime" && g.Status != "delayed" && g.Status != "suspended" && (row.Ended == nil || row.Ended.Before(day)) {
			continue
		}
		games = append(games, g)
	}
	if len(states) > 0 {
		return nil, invalid
	}
	// Leave space for the other league and metadata in the runner's 512 KiB envelope.
	if encoded, err := json.Marshal(games); err != nil || len(encoded) > 240*1024 {
		return nil, invalid
	}
	return games, nil
}

func (b *board) refresh(l *leagueCache, day, now time.Time) *failureReason {
	date := day.Format(time.DateOnly)
	q := url.Values{"from": {day.AddDate(0, 0, -1).UTC().Format(time.RFC3339)}, "to": {day.AddDate(0, 0, 1).UTC().Format(time.RFC3339)}}
	req, err := http.NewRequest("GET", "https://api.statpad.dev/v1/"+l.league+"/games?"+q.Encode(), nil)
	if err != nil {
		return new(reasonRequest)
	}
	req.Header.Set("Authorization", "Bearer "+b.key)
	if date == l.Date && l.etag != "" {
		req.Header.Set("If-None-Match", l.etag)
	}
	res, err := b.client.Do(req)
	if err != nil {
		return new(reasonTransport)
	}
	defer res.Body.Close()
	if res.StatusCode == 304 && req.Header.Get("If-None-Match") != "" {
		return nil
	}
	switch res.StatusCode {
	case 401, 403:
		return new(reasonAuth)
	case 402:
		return new(reasonQuota)
	case 200, 429:
	default:
		if res.StatusCode >= 500 {
			return new(reasonServer)
		}
		return new(reasonRequest)
	}
	const limit = 1 << 20
	data, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if res.StatusCode == 429 {
		var quota struct {
			Code  string    `json:"code"`
			Reset time.Time `json:"resets_at"`
		}
		reason := reasonRateLimit
		if err == nil && len(data) <= limit && json.Unmarshal(data, &quota) == nil {
			if quota.Code == "quota_exhausted" {
				reason = reasonQuota
			}
			if quota.Reset.After(l.next) {
				l.next = quota.Reset
			}
		}
		if d, e := time.ParseDuration(res.Header.Get("Retry-After") + "s"); e == nil && now.Add(d).After(l.next) {
			l.next = now.Add(d)
		}
		return &reason
	}
	if err != nil {
		return new(reasonTransport)
	}
	if len(data) > limit {
		return new(reasonInvalid)
	}
	games, err := parseStatpadGames(data, l.league, day)
	if err != nil {
		return new(reasonInvalid)
	}
	l.Games, l.Date, l.etag = games, date, res.Header.Get("ETag")
	l.SourceAt = nil
	for _, g := range games {
		if l.SourceAt == nil || g.Updated.After(*l.SourceAt) {
			l.SourceAt = &g.Updated
		}
	}
	return nil
}
