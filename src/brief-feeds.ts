import { env } from 'node:process';
import { Temporal } from '@js-temporal/polyfill';
import { localDay } from './schedule-time.ts';
import { teams, validOptionalCity, type Feeds, type Game, type LeagueSnapshot, type Preferences } from './schedule-types.ts';

// Independent budgets preserve healthy sources: 2 * 1900 + 256 + 26 bytes
// for the JSON object and its keys stays below the 4096-byte feeds limit.
function bounded<T>(value: T, maxBytes: number): T {
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > maxBytes) throw new Error('Oversized snapshot');
  return value;
}

const paths = new Set([
  'https://geocoding-api.open-meteo.com/v1/search',
  'https://api.open-meteo.com/v1/forecast',
  'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard',
  'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard',
]);

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid object');
  return value as Record<string, unknown>;
}

function number(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error('Invalid number');
  return value;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Invalid array');
  return value;
}

async function fetchSourceJson(url: URL): Promise<Record<string, unknown>> {
  if (!paths.has(url.origin + url.pathname)) throw new Error('Unapproved endpoint');
  const maxBytes = url.hostname === 'site.api.espn.com' ? 2_097_152 : 65_536;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const responseBody: { stream?: ReadableStream<Uint8Array> | null } = {};
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const request = async () => {
    const response = await fetch(url, {
      redirect: 'error', credentials: 'omit', cache: 'no-store', signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    responseBody.stream = response.body;
    if (!response.ok || response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) throw new Error('Unavailable source');
    if (Number(response.headers.get('content-length')) > maxBytes || !response.body) throw new Error('Oversized source');
    reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) throw new Error('Oversized source');
      chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  };
  try {
    return await Promise.race([request(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('Source timeout')); }, 1800);
    })]);
  } finally {
    clearTimeout(timer);
    controller.abort();
    void (reader ? reader.cancel() : responseBody.stream?.cancel())?.catch(() => {});
  }
}

const conditions: Record<number, string> = {
  0: 'Clear', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Rime fog',
  51: 'Light drizzle', 53: 'Drizzle', 55: 'Dense drizzle', 56: 'Light freezing drizzle', 57: 'Freezing drizzle',
  61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Light freezing rain', 67: 'Freezing rain',
  71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains', 80: 'Light rain showers',
  81: 'Rain showers', 82: 'Heavy rain showers', 85: 'Light snow showers', 86: 'Snow showers',
  95: 'Thunderstorm', 96: 'Thunderstorm with hail', 99: 'Thunderstorm with heavy hail',
};

async function weather(city: string, zone: string, now: number): Promise<Feeds['weather']> {
  if (!validOptionalCity(city) || city.trim().length > 100) throw new Error('Invalid city');
  const geocoding = new URL('https://geocoding-api.open-meteo.com/v1/search');
  geocoding.search = new URLSearchParams({ name: city.trim(), count: '1', language: 'en', format: 'json' }).toString();
  const location = object(array((await fetchSourceJson(geocoding)).results)[0]);
  const latitude = number(location.latitude, -90, 90);
  const longitude = number(location.longitude, -180, 180);
  const today = localDay(now, zone);
  const forecast = new URL('https://api.open-meteo.com/v1/forecast');
  forecast.search = new URLSearchParams({
    latitude: String(latitude), longitude: String(longitude), timezone: zone, timeformat: 'unixtime',
    temperature_unit: 'celsius', current: 'temperature_2m,weather_code',
    daily: 'temperature_2m_max,temperature_2m_min', start_date: today, end_date: today,
  }).toString();
  const result = await fetchSourceJson(forecast);
  const current = object(result.current);
  const daily = object(result.daily);
  const units = object(result.current_units);
  const dailyUnits = object(result.daily_units);
  if (units.temperature_2m !== '°C' || units.time !== 'unixtime' || dailyUnits.temperature_2m_max !== '°C' || dailyUnits.temperature_2m_min !== '°C' || dailyUnits.time !== 'unixtime') throw new Error('Unexpected units');
  const at = number(current.time, (now - 10_800_000) / 1000, (now + 900_000) / 1000) * 1000;
  if (localDay(number(array(daily.time)[0], 0, 8.64e12) * 1000, zone) !== today) throw new Error('Wrong forecast day');
  const high = number(array(daily.temperature_2m_max)[0], -100, 70);
  const low = number(array(daily.temperature_2m_min)[0], -100, 70);
  const code = number(current.weather_code, 0, 99);
  if (high < low || !conditions[code]) throw new Error('Invalid weather');
  return bounded({ at, degrees: number(current.temperature_2m, -100, 70), high, low, conditions: conditions[code] }, 256);
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 100) throw new Error('Invalid text');
  return value;
}

function dateOffset(date: string, days: number): string {
  return new Date(Date.parse(date + 'T12:00:00Z') + days * 86_400_000).toISOString().slice(0, 10);
}

function parseGame(value: unknown, league: 'nba' | 'nfl'): { id: string; game: Game } {
  const event = object(value);
  const startText = text(event.date);
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(startText)) throw new Error('Invalid timestamp');
  // Date.parse normalizes impossible dates such as February 30 into March.
  Temporal.PlainDate.from(startText.slice(0, 10));
  const start = number(Temporal.Instant.from(startText).epochMilliseconds, 0, 8.64e15);
  const competitions = array(event.competitions);
  if (competitions.length !== 1) throw new Error('Invalid competition');
  const competitors = array(object(competitions[0]).competitors).map(object);
  if (competitors.length !== 2) throw new Error('Invalid competitors');
  const home = competitors.find(c => c.homeAway === 'home');
  const away = competitors.find(c => c.homeAway === 'away');
  if (!home || !away) throw new Error('Missing competitor');
  const homeName = text(object(home.team).abbreviation);
  const awayName = text(object(away.team).abbreviation);
  if (!teams[league].has(homeName) || !teams[league].has(awayName) || homeName === awayName) throw new Error('Unknown team');
  const type = object(object(event.status).type);
  const statuses: Record<string, Game['status']> = {
    STATUS_SCHEDULED: 'scheduled', STATUS_FINAL: 'final', STATUS_IN_PROGRESS: 'in-progress',
    STATUS_HALFTIME: 'in-progress', STATUS_END_PERIOD: 'in-progress', STATUS_DELAYED: 'delayed', STATUS_POSTPONED: 'delayed',
  };
  if (!Object.hasOwn(statuses, text(type.name))) throw new Error('Unknown status');
  const status = statuses[text(type.name)];
  if ((status !== 'final' && type.completed !== false) ||
      (status === 'delayed' && type.state !== 'pre' && type.state !== 'in') ||
      (status === 'final' && (type.completed !== true || type.state !== 'post')) ||
      (status === 'scheduled' && type.state !== 'pre') || (status === 'in-progress' && type.state !== 'in')) throw new Error('Unknown status');
  const game: Game = { home: homeName, away: awayName, start, status };
  if (status === 'final' || status === 'in-progress') {
    const score = (value: unknown) => {
      if (typeof value !== 'string' || !/^\d{1,3}$/.test(value)) throw new Error('Invalid score');
      return Number(value);
    };
    game.homeScore = score(home.score);
    game.awayScore = score(away.score);
  }
  return { id: text(event.id), game };
}

async function sports(league: 'nba' | 'nfl', preference: string, zone: string, now: number): Promise<LeagueSnapshot> {
  if (preference.length > 100) throw new Error('Invalid favorites');
  const favorites = [...new Set(preference.split(',').map(team => team.trim().toUpperCase()))];
  if (favorites.length > 5 || favorites.some(team => !teams[league].has(team))) throw new Error('Unknown favorite');
  const today = localDay(now, zone);
  const yesterday = dateOffset(today, -1);
  const end = dateOffset(today, 14);
  const url = new URL(`https://site.api.espn.com/apis/site/v2/sports/${league === 'nba' ? 'basketball/nba' : 'football/nfl'}/scoreboard`);
  // Pad date buckets for owners whose local day crosses the provider's day boundary.
  url.search = new URLSearchParams({ dates: `${dateOffset(today, -2).replaceAll('-', '')}-${dateOffset(today, 15).replaceAll('-', '')}`, limit: '200' }).toString();
  const result = await fetchSourceJson(url);
  const events = array(result.events);
  if (events.length >= 200) throw new Error('Possibly truncated scoreboard');
  const parsed = events.map(event => parseGame(event, league));
  const unique = new Map<string, Game>();
  for (const { id, game } of parsed) {
    const old = unique.get(id);
    if (old && JSON.stringify(old) !== JSON.stringify(game)) throw new Error('Conflicting event');
    unique.set(id, game);
  }
  const games = [...unique.values()].sort((a, b) => a.start - b.start);
  const selected = new Set(games.filter(game => localDay(game.start, zone) === yesterday && favorites.some(team => game.home === team || game.away === team)));
  for (const favorite of favorites) {
    const next = games.find(game => (game.home === favorite || game.away === favorite) && game.start >= now && localDay(game.start, zone) <= end && (game.status === 'scheduled' || game.status === 'delayed'));
    if (next) selected.add(next);
  }
  return bounded({ at: Date.now(), games: [...selected].sort((a, b) => a.start - b.start) }, 1900);
}

/** Server-only, opt-in optional sources. Never pass workspace or model context here. */
export async function readFeeds(preferences: Preferences, zone: string, now: number): Promise<Feeds> {
  const feeds: Feeds = {};
  for (const key of ['city', 'nba', 'nfl'] as const) {
    if (preferences[key].trim()) feeds[key === 'city' ? 'weather' : key] = null;
  }
  if (env.BRIEF_FEEDS_ENABLED !== '1') return feeds;
  try { localDay(now, zone); } catch { return feeds; }
  const pending: Promise<void>[] = [];
  if (preferences.city.trim()) {
    pending.push(weather(preferences.city, zone, now).then(value => { feeds.weather = value; }).catch(() => {}));
  }
  if (env.BRIEF_ESPN_ENABLED === '1') for (const league of ['nba', 'nfl'] as const) {
    if (preferences[league].trim()) pending.push(sports(league, preferences[league], zone, now).then(value => { feeds[league] = value; }).catch(() => {}));
  }
  await Promise.all(pending);
  return feeds;
}
