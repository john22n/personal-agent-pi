export const teams = {
  nba: new Set('ATL BOS BKN CHA CHI CLE DAL DEN DET GS HOU IND LAC LAL MEM MIA MIL MIN NO NY OKC ORL PHI PHX POR SAC SA TOR UTAH WSH'.split(' ')),
  nfl: new Set('ARI ATL BAL BUF CAR CHI CIN CLE DAL DEN DET GB HOU IND JAX KC LAC LAR LV MIA MIN NE NO NYG NYJ PHI PIT SEA SF TB TEN WSH'.split(' ')),
};
export type Preferences = { city: string; nba: string; nfl: string };
export function validOptionalCity(city: string) {
  const length = Array.from(city.trim()).length;
  return (length === 0 || length >= 2) && !/\p{Cc}/u.test(city);
}
export type Rule = {
  id: string; revision: number; title: string; kind: 'reminder' | 'brief';
  date: string; time: string; zone: string; daily: boolean; preferences?: Preferences;
};
export type Schedule = Rule & { next: number | null; cancelled: boolean };
export type Game = {
  home: string; away: string; start: number;
  homeScore?: number; awayScore?: number; status: 'final' | 'scheduled' | 'in-progress' | 'delayed';
};
export type LeagueSnapshot = { at: number; games: Game[] };
export type Feeds = {
  weather?: { at: number; degrees: number; high: number; low: number; conditions: string } | null;
  nba?: LeagueSnapshot | null;
  nfl?: LeagueSnapshot | null;
};
export type Brief = {
  at: number; tasks: { id: string; title: string; due: string }[];
  approval?: { id: string; title: string } | null; feeds: Feeds; preferences?: Preferences;
};
export type Delivery = {
  id: string; scheduleId: string; title: string; kind: Rule['kind']; zone: string;
  due: number; attempts: number; status: 'delivered' | 'retry' | 'failed';
  deliveredAt?: number; retryAt?: number; late: boolean; missed: number; brief?: Brief;
};
export type Schedules = { records: Schedule[]; deliveries: Delivery[]; pages?: number };
