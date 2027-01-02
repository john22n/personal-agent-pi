package main

import (
	"cmp"
	"context"
	"encoding/json"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
	_ "time/tzdata"
)

const liveWindow = 90 * time.Second

type failureReason string

const (
	reasonAuth      failureReason = "auth"
	reasonQuota     failureReason = "quota"
	reasonRateLimit failureReason = "rate-limit"
	reasonTransport failureReason = "transport"
	reasonServer    failureReason = "server"
	reasonInvalid   failureReason = "invalid"
	reasonRequest   failureReason = "request"
)

type observation struct {
	At         int64          `json:"at"`
	DurationMs int64          `json:"durationMs"`
	Reason     *failureReason `json:"reason"`
}

type snapshot struct {
	Observation observation `json:"observation"`
	Date        string      `json:"date"`
	State       string      `json:"state"`
	SourceAt    *time.Time  `json:"sourceAt"`
	CheckedAt   *time.Time  `json:"checkedAt"`
	Games       []game      `json:"-"`
}

type leagueCache struct {
	league string
	mu     sync.Mutex
	snapshot
	next time.Time
	etag string
}

type board struct {
	client    *http.Client
	now       func() time.Time
	zone      *time.Location
	key       string
	favorites map[string]bool
	nba, nfl  leagueCache
}

func newBoard() *board {
	return &board{nba: leagueCache{league: "nba"}, nfl: leagueCache{league: "nfl"}, now: time.Now, favorites: map[string]bool{}}
}

// Hold only this league's lock during its bounded upstream request. Published
// slices are immutable; a refresh replaces the entire snapshot's game list.
func (b *board) read(l *leagueCache) snapshot {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := b.now().UTC()
	if !now.Before(l.next) {
		l.next = now.Add(30 * time.Second)
		local := now.In(b.zone)
		day := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, b.zone)
		reason := b.refresh(l, day, now)
		checked := b.now().UTC()
		l.Observation = observation{checked.UnixMilli(), max(0, checked.Sub(now).Milliseconds()), reason}
		if reason == nil {
			l.CheckedAt = &checked
			l.State = "ok"
			if midnight := day.AddDate(0, 0, 1); midnight.Before(l.next) {
				l.next = midnight
			}
		} else if l.CheckedAt == nil {
			l.Date = day.Format(time.DateOnly)
			l.State = "unavailable"
		} else {
			l.State = "stale"
		}
	}
	return l.snapshot
}

func (b *board) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == "GET" && r.URL.RequestURI() == "/ready" {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != "GET" || r.URL.RequestURI() != "/scores" {
		w.WriteHeader(404)
		return
	}
	nba := make(chan snapshot, 1)
	go func() { nba <- b.read(&b.nba) }()
	nfl := b.read(&b.nfl)
	leagues := map[string]snapshot{"nba": <-nba, "nfl": nfl}
	now := b.now()
	games := []game{}
	for name, l := range leagues {
		// A request can itself span midnight.
		if l.State == "ok" && l.Date != now.In(b.zone).Format(time.DateOnly) {
			l.State = "stale"
			leagues[name] = l
		}
		for _, g := range l.Games {
			age := now.Sub(g.Updated)
			g.Live = g.Live && l.State == "ok" && age >= 0 && age < liveWindow
			g.HomeFavorite, g.AwayFavorite = b.favorites[g.HomeID], b.favorites[g.AwayID]
			g.Favorite = g.HomeFavorite || g.AwayFavorite
			games = append(games, g)
		}
	}
	slices.SortFunc(games, func(a, c game) int {
		if a.Start != nil && c.Start != nil {
			if d := a.Start.Compare(*c.Start); d != 0 {
				return d
			}
		} else if a.Start != c.Start {
			if a.Start == nil {
				return 1
			}
			return -1
		}
		return cmp.Or(cmp.Compare(a.League, c.League), cmp.Compare(a.ID, c.ID))
	})
	// Keep the exact schedule order when device favorites or live badges change.
	for i := range games {
		games[i].ScheduleOrder = i
	}
	slices.SortStableFunc(games, func(a, c game) int {
		if a.Favorite != c.Favorite {
			if a.Favorite {
				return -1
			}
			return 1
		}
		if a.Live != c.Live {
			if a.Live {
				return -1
			}
			return 1
		}
		return 0
	})
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"source": "Statpad", "timezone": b.zone.String(), "liveWindowMs": liveWindow.Milliseconds(), "leagues": leagues, "games": games})
}

func main() {
	key := strings.TrimSpace(os.Getenv("STATPAD_API_KEY"))
	path := os.Getenv("SCORES_SOCKET")
	if key == "" || !filepath.IsAbs(path) {
		log.Fatal("require STATPAD_API_KEY and absolute SCORES_SOCKET")
	}
	dir, err := os.Lstat(filepath.Dir(path))
	if err != nil || !dir.IsDir() || dir.Mode().Perm() != 0700 || dir.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		log.Fatal("use a private 0700 socket directory owned by this user")
	}
	zone, err := time.LoadLocation(os.Getenv("SCORES_TIMEZONE"))
	if err != nil || zone == time.Local {
		log.Fatal("invalid scores timezone")
	}
	b := newBoard()
	b.zone, b.key = zone, key
	b.client = &http.Client{
		Timeout: 4 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	for _, id := range strings.Split(os.Getenv("SCORES_FAVORITES"), ",") {
		b.favorites[strings.TrimSpace(id)] = true
	}
	// A killed process leaves its socket behind while the runner still mounts the volume.
	lock, err := os.Open(filepath.Dir(path))
	if err != nil || syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		log.Fatal("could not lock private socket directory")
	}
	defer lock.Close()
	if info, err := os.Lstat(path); err == nil && info.Mode()&os.ModeSocket != 0 {
		if os.Remove(path) != nil {
			log.Fatal("could not remove stale socket")
		}
	}
	listener, err := net.Listen("unix", path)
	if err != nil {
		log.Fatal("could not open private score socket")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	server := http.Server{Handler: b, ReadTimeout: 5 * time.Second, WriteTimeout: 6 * time.Second, IdleTimeout: 10 * time.Second}
	go func() { <-ctx.Done(); server.Close() }()
	if err := server.Serve(listener); err != http.ErrServerClosed {
		log.Fatal("score server stopped")
	}
}
