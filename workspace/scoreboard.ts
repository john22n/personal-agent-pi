export const leagues = ['nba', 'nfl'] as const;
export type League = typeof leagues[number];
export type Side = 'away' | 'home';
export type Stars = Record<string, boolean>;
type Timeouts = Partial<Record<`${Side}_timeouts`, number | null>>;
type Team = Record<`${Side}_team_id`, string> & Record<`${Side}_score`, number | null>
  & Partial<Record<`${Side}_team_${'alias' | 'market' | 'name'}`, string> & Record<`${Side}_favorite`, boolean>>;
export type Game = Team & {
  id: string; league: League; live: boolean; status: string; scheduled_at: string | null; updated_at: string;
  period?: number; clock_seconds?: number; possession_team_id?: string;
  period_scores?: { team_id: string; period: number; points: number }[];
  football?: Timeouts & { down: number | null; yards_to_go: number | null; yardline: number | null };
  basketball?: Timeouts & { home_fouls: number | null; away_fouls: number | null };
};
export type Board = {
  source: string; timezone: string; games: Game[];
  leagues: Record<League, { state: 'ok' | 'stale' | 'unavailable'; sourceAt: string | null; date?: string }>;
};

export function starred(game: Game, side: Side, stars: Stars) {
  return stars[game[`${side}_team_id`]] ?? game[`${side}_favorite`] ?? false;
}

export function orderGames(board: Board, stars: Stars, now: number, offline: boolean) {
  return board.games.map(game => {
    const age = now - Date.parse(game.updated_at);
    const stale = offline || board.leagues[game.league].state !== 'ok';
    const playing = game.status === 'inprogress' || game.status === 'halftime';
    const live = !stale && playing && game.live && age >= 0 && age < 90_000;
    const favorite = starred(game, 'home', stars) || starred(game, 'away', stars);
    const scheduled = game.status === 'scheduled' || game.status === 'created';
    return { ...game, favorite, live, scheduled, stale: stale || (playing && !live) };
  }).sort((a, b) => Number(b.favorite) - Number(a.favorite) || Number(b.live) - Number(a.live)
    || (a.scheduled_at ? Date.parse(a.scheduled_at) : Infinity) - (b.scheduled_at ? Date.parse(b.scheduled_at) : Infinity)
    || a.league.localeCompare(b.league) || a.id.localeCompare(b.id));
}
