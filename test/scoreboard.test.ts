import assert from 'node:assert/strict';
import test from 'node:test';
import { orderGames, type Board, type Game } from '../workspace/scoreboard.ts';

const stamp = '2026-02-01T13:00:00Z';
const now = Date.parse(stamp);
const game: Game = {
  league: 'nba', id: 'one', status: 'inprogress', live: true, updated_at: stamp, scheduled_at: null, scheduleOrder: 0,
  home_team_id: 'a', away_team_id: 'b', home_score: 0, away_score: 7,
};
const board: Board = {
  source: 'Fixture', timezone: 'UTC', liveWindowMs: 90_000,
  leagues: { nba: { state: 'ok', sourceAt: stamp, date: '2026-02-01' }, nfl: { state: 'stale', sourceAt: stamp, date: '2026-02-01' } },
  games: [game, { ...game, league: 'nfl', id: 'two', scheduleOrder: 2, home_team_id: 'c', away_team_id: 'd', away_favorite: true },
    { ...game, id: 'three', scheduleOrder: 1, status: 'postponed', home_team_id: 'e', away_team_id: 'f' }],
};

test('scoreboard preserves all games, ranks local and configured favorites first and isolates stale leagues', () => {
  const games = orderGames(board, {}, now, false);
  assert.deepEqual(games.map(g => [g.id, g.live]), [['two', false], ['one', true], ['three', false]]);
  assert.equal(games[0].stale, true);
  assert.equal(games[1].home_score, 0);
  assert.deepEqual(orderGames(board, { d: false, e: true }, now, false).map(g => g.id), ['three', 'one', 'two']);
});

test('a cached live score expires even without a new response', () => {
  const tied = { ...board, liveWindowMs: 5000, games: [{ ...game, scheduleOrder: 1 }, { ...game, id: 'Z', live: false }] };
  assert.deepEqual(orderGames(tied, {}, now + 5000, false).map(g => g.id), ['Z', 'one']);
  for (const [offset, live] of [[-1, false], [89_999, true], [90_000, false]] as const) {
    assert.equal(orderGames(board, {}, now + offset, false).some(g => g.live), live);
  }
  assert.ok(orderGames(board, {}, now, true).every(g => !g.live && g.stale && g.updated_at === stamp));
});
