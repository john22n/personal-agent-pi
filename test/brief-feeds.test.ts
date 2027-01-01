import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { readFeeds } from '../src/brief-feeds.ts';

const now = Date.parse('2026-12-15T12:00:00Z');

function enable(t: TestContext, sports = false) {
  for (const [key, value] of Object.entries({ BRIEF_FEEDS_ENABLED: '1', BRIEF_ESPN_ENABLED: sports ? '1' : '' })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
}

function weather() {
  return {
    current_units: { temperature_2m: '°C', time: 'unixtime' },
    current: { time: now / 1000 - 900, temperature_2m: 12, weather_code: 3 },
    daily_units: { temperature_2m_max: '°C', temperature_2m_min: '°C', time: 'unixtime' },
    daily: { time: [Date.parse('2026-12-15T00:00Z') / 1000], temperature_2m_max: [16], temperature_2m_min: [8] },
  };
}

test('optional feeds make no requests by default or for blank preferences', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected external request'); });
  const previous = process.env.BRIEF_FEEDS_ENABLED;
  t.after(() => { if (previous === undefined) delete process.env.BRIEF_FEEDS_ENABLED; else process.env.BRIEF_FEEDS_ENABLED = previous; });
  delete process.env.BRIEF_FEEDS_ENABLED;
  assert.deepEqual(await readFeeds({ city: 'Example City', nba: 'BOS', nfl: 'NE' }, 'UTC', now), { weather: null, nba: null, nfl: null });
  process.env.BRIEF_FEEDS_ENABLED = '1';
  assert.deepEqual(await readFeeds({ city: ' ', nba: '', nfl: '\t' }, 'UTC', now), {});
  for (const city of ['A\u007fB', 'A\u0085B', ' A']) {
    assert.deepEqual(await readFeeds({ city, nba: '', nfl: '' }, 'UTC', now), { weather: null });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('weather resolves a city and preserves the model-valid timestamp, Celsius and local daily range', async t => {
  enable(t);
  const calls: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    calls.push(input);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.body, undefined);
    return Response.json(input.hostname === 'geocoding-api.open-meteo.com'
      ? { results: [{ latitude: 51.5, longitude: -0.1 }] } : weather());
  });
  assert.deepEqual(await readFeeds({ city: 'Example City', nba: '', nfl: '' }, 'UTC', now), {
    weather: { at: now - 900_000, degrees: 12, high: 16, low: 8, conditions: 'Overcast' },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].searchParams.get('name'), 'Example City');
  assert.equal(calls[1].hostname, 'api.open-meteo.com');
  assert.equal(calls[1].searchParams.get('timezone'), 'UTC');
  assert.equal(calls[1].searchParams.get('start_date'), '2026-12-15');
});

function game(id: string, date: string, home = 'BOS', away = 'NY', state = 'pre', name = 'STATUS_SCHEDULED') {
  return { id, date, status: { type: { state, name, completed: state === 'post' } }, competitions: [{ competitors: [
    { homeAway: 'away', team: { abbreviation: away }, score: '90' },
    { homeAway: 'home', team: { abbreviation: home }, score: '100' },
  ] }] };
}

test('sports require a separate opt-in and return previous local day games plus each favorite’s next game', async t => {
  enable(t);
  const checked = now + 500;
  t.mock.method(Date, 'now', () => checked);
  const calls: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    calls.push(url);
    return Response.json({ events: [
      game('later', '2026-12-18T22:00:00Z'),
      game('previous', '2026-12-15T02:00:00Z', 'BOS', 'NY', 'post', 'STATUS_FINAL'),
      game('next', '2026-12-16T00:00:00Z'),
      game('other', '2026-12-15T03:00:00Z', 'LAL', 'GS', 'post', 'STATUS_FINAL'),
      game('too-old', '2026-12-14T01:00:00Z', 'BOS', 'NY', 'post', 'STATUS_FINAL'),
    ] });
  });
  assert.deepEqual(await readFeeds({ city: '', nba: 'bos, NY', nfl: '' }, 'America/New_York', now), { nba: null });
  assert.equal(calls.length, 0);
  process.env.BRIEF_ESPN_ENABLED = '1';
  assert.deepEqual(await readFeeds({ city: '', nba: 'bos, NY', nfl: '' }, 'America/New_York', now), { nba: {
    at: checked, games: [
      { home: 'BOS', away: 'NY', start: Date.parse('2026-12-15T02:00:00Z'), status: 'final', homeScore: 100, awayScore: 90 },
      { home: 'BOS', away: 'NY', start: Date.parse('2026-12-16T00:00:00Z'), status: 'scheduled' },
    ],
  } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/apis/site/v2/sports/basketball/nba/scoreboard');
  assert.equal(calls[0].searchParams.get('dates'), '20261213-20261230');
  assert.equal(calls[0].searchParams.get('limit'), '200');
  assert.ok(!calls[0].toString().includes('BOS'));
});

test('a malformed league stays unavailable while an empty successful league is distinguishable', async t => {
  enable(t, true);
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url: URL) => Response.json(url.pathname.includes('/nba/')
    ? { events: [game('bad', '2026-12-14T22:00Z', 'BOS', 'NY', 'pre', 'constructor')] }
    : { events: [] }));
  assert.deepEqual(await readFeeds({ city: '', nba: 'BOS', nfl: 'NE' }, 'UTC', now), { nba: null, nfl: { at: now, games: [] } });
});

test('only explicit preferences are read; invalid timezone and team inputs make no requests', async t => {
  enable(t, true);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected request'); });
  const preferences = { city: '', nba: '', nfl: '', tasks: [{ title: 'Synthetic private task' }], approval: { title: 'Synthetic approval' } };
  assert.deepEqual(await readFeeds(preferences, 'UTC', now), {});
  for (const nba of ['Boston Celtics', 'BOS,LAL,NY,GS,NO,SA', 'BOS,', 'https://example.org']) {
    assert.deepEqual(await readFeeds({ city: '', nba, nfl: '' }, 'UTC', now), { nba: null });
  }
  assert.deepEqual(await readFeeds({ city: 'Example City', nba: 'BOS', nfl: '' }, 'Invalid/Zone', now), { weather: null, nba: null });
  assert.equal(fetch.mock.callCount(), 0);
});

test('source failures, redirects, invalid JSON and oversized streams never become no-games results', async t => {
  enable(t, true);
  const good = JSON.stringify({ events: [] });
  for (const response of [
    new Response(good, { status: 503, headers: { 'content-type': 'application/json' } }),
    new Response(null, { status: 302, headers: { location: 'https://example.org/' } }),
    new Response(good, { headers: { 'content-type': 'application/jsonp' } }),
    new Response('{', { headers: { 'content-type': 'application/json' } }),
    Response.json({}),
    Response.json({ events: null }),
    new Response(good, { headers: { 'content-type': 'application/json', 'content-length': '2097153' } }),
    new Response(' '.repeat(2097153), { headers: { 'content-type': 'application/json' } }),
  ]) {
    t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
      assert.equal(init.redirect, 'error');
      return response;
    });
    assert.deepEqual(await readFeeds({ city: '', nba: 'BOS', nfl: '' }, 'UTC', now), { nba: null });
    t.mock.restoreAll();
  }
});

test('weather rejects missing fields, null temperatures, stale timestamps and unknown codes without inventing values', async t => {
  enable(t);
  const valid = weather();
  for (const data of [
    {},
    { ...valid, current: { ...valid.current, temperature_2m: null } },
    { ...valid, current: { ...valid.current, time: now / 1000 - 10801 } },
    { ...valid, current: { ...valid.current, time: now / 1000 + 901 } },
    { ...valid, current: { ...valid.current, weather_code: 4 } },
    { ...valid, current_units: { ...valid.current_units, temperature_2m: '°F' } },
    { ...valid, daily: { ...valid.daily, temperature_2m_max: [] } },
    { ...valid, daily: { ...valid.daily, time: [now / 1000 - 86400] } },
  ]) {
    t.mock.method(globalThis, 'fetch', async (url: URL) => Response.json(url.hostname === 'geocoding-api.open-meteo.com'
      ? { results: [{ latitude: 51.5, longitude: -0.1 }] } : data));
    assert.deepEqual(await readFeeds({ city: 'Example City', nba: '', nfl: '' }, 'UTC', now), { weather: null });
    t.mock.restoreAll();
  }
  for (const data of [{}, { results: [] }, { results: [{ latitude: 91, longitude: 1 }] }]) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(data));
    assert.deepEqual(await readFeeds({ city: 'Example City', nba: '', nfl: '' }, 'UTC', now), { weather: null });
    assert.equal(fetch.mock.callCount(), 1);
    t.mock.restoreAll();
  }
});

test('invalid and partial scoreboards are unavailable, not silently filtered into no games', async t => {
  enable(t, true);
  const valid = game('final', '2026-12-14T22:00Z', 'NE', 'NYJ', 'post', 'STATUS_FINAL');
  const missingScore = structuredClone(valid);
  missingScore.competitions[0].competitors[0].score = '';
  const unknownTeam = game('unknown', '2026-12-14T22:00Z', 'INVALID', 'NYJ');
  for (const events of [
    [valid, null], [valid, unknownTeam], [missingScore],
    [{ ...valid, date: '2026-12-14T22:00' }],
    [{ ...valid, competitions: [] }],
    [valid, { ...valid, date: '2026-12-14T23:00Z' }],
    Array.from({ length: 200 }, () => valid),
  ]) {
    t.mock.method(globalThis, 'fetch', async () => Response.json({ events }));
    assert.deepEqual(await readFeeds({ city: '', nba: '', nfl: 'NE' }, 'UTC', now), { nfl: null });
    t.mock.restoreAll();
  }
});

test('a stalled fetch or body has a short deadline and aborts without suppressing the healthy league', async t => {
  enable(t, true);
  t.mock.method(Date, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname.includes('/nfl/')) return Response.json({ events: [] });
    signal = init.signal!;
    return new Promise<Response>(() => {});
  });
  const result = readFeeds({ city: '', nba: 'BOS', nfl: 'NE' }, 'UTC', now);
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(1800);
  assert.deepEqual(await result, { nba: null, nfl: { at: now, games: [] } });
  assert.equal(signal?.aborted, true);
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { headers: { 'content-type': 'application/json' } }));
  const stalledBody = readFeeds({ city: '', nba: 'BOS', nfl: '' }, 'UTC', now);
  await Promise.resolve();
  t.mock.timers.tick(1800);
  assert.deepEqual(await stalledBody, { nba: null });
});

test('NFL keeps delayed games, deduplicates favorites and bounds next games to fourteen local calendar days', async t => {
  enable(t, true);
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    assert.equal(url.pathname, '/apis/site/v2/sports/football/nfl/scoreboard');
    return Response.json({ events: [
      game('previous', '2026-12-14T22:00Z', 'NE', 'NYJ', 'in', 'STATUS_HALFTIME'),
      game('delayed', '2026-12-17T22:00Z', 'NE', 'NYJ', 'pre', 'STATUS_POSTPONED'),
      game('out-of-window', '2026-12-30T22:00Z', 'SEA', 'SF'),
    ] });
  });
  assert.deepEqual(await readFeeds({ city: '', nba: '', nfl: 'ne, NE, sea' }, 'UTC', now), { nfl: { at: now, games: [
    { home: 'NE', away: 'NYJ', start: Date.parse('2026-12-14T22:00Z'), status: 'in-progress', homeScore: 100, awayScore: 90 },
    { home: 'NE', away: 'NYJ', start: Date.parse('2026-12-17T22:00Z'), status: 'delayed' },
  ] } });
});

test('a bounded multi-day scoreboard can exceed half a MiB without losing valid data', async t => {
  enable(t, true);
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ events: [], ignoredMetadata: 'x'.repeat(600000) }));
  assert.deepEqual(await readFeeds({ city: '', nba: 'BOS', nfl: '' }, 'UTC', now), { nba: { at: now, games: [] } });
});

test('the owner timezone selects the weather day and zero is a valid coordinate, temperature and code', async t => {
  enable(t);
  const instant = Date.parse('2026-12-15T00:00Z');
  const data = weather();
  data.current = { time: instant / 1000, temperature_2m: 0, weather_code: 0 };
  data.daily = { time: [Date.parse('2026-12-14T08:00Z') / 1000], temperature_2m_max: [4], temperature_2m_min: [-1] };
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.hostname === 'geocoding-api.open-meteo.com') return Response.json({ results: [{ latitude: 0, longitude: 0 }] });
    assert.equal(url.searchParams.get('latitude'), '0');
    assert.equal(url.searchParams.get('start_date'), '2026-12-14');
    assert.equal(url.searchParams.get('end_date'), '2026-12-14');
    return Response.json(data);
  });
  assert.deepEqual(await readFeeds({ city: 'Example City', nba: '', nfl: '' }, 'America/Los_Angeles', instant), {
    weather: { at: instant, degrees: 0, high: 4, low: -1, conditions: 'Clear' },
  });
});

test('previous day includes both ends of a twenty-five-hour DST day, not just the last twenty-four hours', async t => {
  enable(t, true);
  const instant = Date.parse('2026-11-02T05:30Z');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ events: [
    game('early', '2026-11-01T04:10Z', 'BOS', 'NY', 'post', 'STATUS_FINAL'),
    game('late', '2026-11-02T04:10Z', 'BOS', 'NY', 'post', 'STATUS_FINAL'),
    game('too-early', '2026-11-01T03:59Z', 'BOS', 'NY', 'post', 'STATUS_FINAL'),
  ] }));
  const result = await readFeeds({ city: '', nba: 'BOS', nfl: '' }, 'America/New_York', instant);
  assert.deepEqual(result.nba?.games.map(game => game.start), [Date.parse('2026-11-01T04:10Z'), Date.parse('2026-11-02T04:10Z')]);
});

test('rejected response headers cancel the unread body', async t => {
  enable(t, true);
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream<Uint8Array>({
    cancel() { cancelled = true; },
  }), { status: 503, headers: { 'content-type': 'application/json' } }));
  assert.deepEqual(await readFeeds({ city: '', nba: 'BOS', nfl: '' }, 'UTC', now), { nba: null });
  assert.equal(cancelled, true);
});

test('contradictory completion and status flags cannot masquerade as valid games', async t => {
  enable(t, true);
  for (const type of [
    { state: 'pre', name: 'STATUS_SCHEDULED', completed: true },
    { state: 'pre', name: 'STATUS_DELAYED', completed: true },
    { state: 'post', name: 'STATUS_POSTPONED', completed: false },
  ]) {
    const event = game('inconsistent', '2026-12-14T22:00Z');
    event.status.type = type;
    t.mock.method(globalThis, 'fetch', async () => Response.json({ events: [event] }));
    assert.deepEqual(await readFeeds({ city: '', nba: 'BOS', nfl: '' }, 'UTC', now), { nba: null });
    t.mock.restoreAll();
  }
});

function weatherResponse(url: URL) {
  if (url.hostname === 'geocoding-api.open-meteo.com') return Response.json({ results: [{ latitude: 0, longitude: 0 }] });
  if (url.hostname === 'api.open-meteo.com') return Response.json(weather());
}

test('impossible calendar dates and normalized times isolate only the malformed league', async t => {
  enable(t, true);
  t.mock.method(Date, 'now', () => now);
  for (const date of [
    '2026-02-29T22:00Z', '2026-02-30T22:00Z', '2026-04-31T22:00Z',
    '2026-12-14T24:00Z', '2026-12-14T22:60Z', '2026-12-14T22:00:60Z',
    '2026-12-14T22:00+24:00', '2026-12-14T22:00',
  ]) {
    const fetch = t.mock.method(globalThis, 'fetch', async (url: URL) => {
      return weatherResponse(url) ?? Response.json({ events: url.pathname.includes('/nba/') ? [game('bad', date)] : [] });
    });
    const result = await readFeeds({ city: 'Example City', nba: 'BOS', nfl: 'NE' }, 'UTC', now);
    assert.equal(result.nba, null, date);
    assert.deepEqual(result.nfl, { at: now, games: [] });
    assert.equal(result.weather?.conditions, 'Overcast');
    fetch.mock.restore();
  }
});

test('valid leap dates, explicit offsets and fractional seconds retain their exact instant', async t => {
  enable(t, true);
  const instant = Date.parse('2028-03-01T12:00Z');
  const date = '2028-02-29T23:30:12.345+01:00';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ events: [game('leap', date)] }));
  const result = await readFeeds({ city: '', nba: 'BOS', nfl: '' }, 'UTC', instant);
  assert.equal(result.nba?.games[0]?.start, Date.parse(date));
});

test('independent league budgets preserve healthy feeds and bound the full serialized result', async t => {
  enable(t, true);
  t.mock.method(Date, 'now', () => now);
  const events = (league: 'nba' | 'nfl', count: number) => Array.from({ length: count }, (_, index) =>
    game(String(index), '2026-12-14T22:00Z', league === 'nba' ? 'BOS' : 'NE', league === 'nba' ? 'NY' : 'NYJ', 'post', 'STATUS_FINAL'));
  // Nineteen selected final games fit each budget; twenty exceed it. No
  // truncation may turn the oversized league into a partial successful feed.
  for (const [nbaCount, nflCount] of [[19, 19], [20, 19], [19, 20], [20, 20]]) {
    const fetch = t.mock.method(globalThis, 'fetch', async (url: URL) => {
      const league = url.pathname.includes('/nba/') ? 'nba' : 'nfl';
      return weatherResponse(url) ?? Response.json({ events: events(league, league === 'nba' ? nbaCount : nflCount) });
    });
    const result = await readFeeds({ city: 'Example City', nba: 'BOS', nfl: 'NE' }, 'UTC', now);
    for (const [league, count] of [['nba', nbaCount], ['nfl', nflCount]] as const) {
      if (count === 20) assert.equal(result[league], null);
      else {
        assert.equal(result[league]?.games.length, count);
        assert.ok(Buffer.byteLength(JSON.stringify(result[league])) <= 1900);
      }
    }
    assert.equal(result.weather?.conditions, 'Overcast');
    assert.ok(Buffer.byteLength(JSON.stringify(result.weather)) <= 256);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 4096);
    fetch.mock.restore();
  }
});
