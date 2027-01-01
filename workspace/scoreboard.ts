export const leagues = ['nba', 'nfl'] as const;
export type League = typeof leagues[number];
export type Side = 'away' | 'home';
export type Stars = Record<string, boolean>;
export const labels = {
  inprogress: 'Live', halftime: 'Halftime', closed: 'Final', complete: 'Final', time_tbd: 'Time TBD',
  created: 'Scheduled', scheduled: 'Scheduled', postponed: 'Postponed', cancelled: 'Cancelled',
  delayed: 'Delayed', suspended: 'Suspended',
} as const;
type Timeouts = Partial<Record<`${Side}_timeouts`, number | null>>;
type Team = Record<`${Side}_team_id`, string> & Record<`${Side}_score`, number | null>
  & Partial<Record<`${Side}_team_${'alias' | 'market' | 'name'}`, string> & Record<`${Side}_favorite`, boolean>>;
export type Game = Team & {
  id: string; league: League; live: boolean; status: keyof typeof labels; scheduled_at: string | null; updated_at: string;
  scheduleOrder: number;
  period?: number; clock_seconds?: number; possession_team_id?: string; situationAt?: string;
  period_scores?: { team_id: string; period: number; points: number }[];
  football?: Timeouts & { down: number | null; yards_to_go: number | null; yardline: number | null };
  basketball?: Timeouts & { home_fouls: number | null; away_fouls: number | null };
};
export type Board = {
  source: string; timezone: string; games: Game[]; liveWindowMs: number;
  leagues: Record<League, { state: 'ok' | 'stale' | 'unavailable'; sourceAt: string | null; date: string }>;
};

export function starred(game: Game, side: Side, stars: Stars) {
  return stars[game[`${side}_team_id`]] ?? game[`${side}_favorite`] ?? false;
}

export function orderGames(board: Board, stars: Stars, now: number, offline: boolean) {
  return board.games.map(game => {
    const updated = Date.parse(game.updated_at);
    const expires = updated + board.liveWindowMs;
    const stale = offline || board.leagues[game.league].state !== 'ok';
    const playing = game.status === 'inprogress' || game.status === 'halftime';
    const live = !stale && playing && game.live && now >= updated && now < expires;
    const favorite = starred(game, 'home', stars) || starred(game, 'away', stars);
    const scheduled = game.status === 'scheduled' || game.status === 'created';
    return { ...game, key: `${game.league}:${game.id}`, favorite, live, scheduled, expires,
      label: playing && !live ? '' : labels[game.status], stale: stale || (playing && !live) };
  }).sort((a, b) => Number(b.favorite) - Number(a.favorite) || Number(b.live) - Number(a.live)
    || a.scheduleOrder - b.scheduleOrder);
}
