import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowUpRight, ChevronLeft, ChevronRight, Pause, Play, Star, X } from 'lucide-react';
import { labels, leagues, orderGames, starred, type Board, type Game, type League, type Side, type Stars } from './scoreboard.ts';
import { preference, savePreference } from './preferences.ts';
import './scores.css';

type Props = { denied: (response: Response) => boolean; refreshId: number };
const sides = ['away', 'home'] as const;
const zones = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'UTC'];

function useScores({ denied, refreshId }: Props, open: boolean) {
  const strip = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [foreground, setForeground] = useState(!document.hidden);
  const [board, setBoard] = useState<Board | null>();
  const [offline, setOffline] = useState(false);
  const active = foreground && (visible || open);
  useEffect(() => {
    const element = strip.current!;
    const main = element.parentElement!;
    const size = new ResizeObserver(() => main.style.setProperty('--ticker-height', `${element.offsetHeight}px`));
    const view = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    const changed = () => setForeground(!document.hidden);
    document.addEventListener('visibilitychange', changed);
    view.observe(element);
    size.observe(element);
    return () => {
      view.disconnect();
      size.disconnect();
      main.style.removeProperty('--ticker-height');
      document.removeEventListener('visibilitychange', changed);
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function poll() {
      try {
        const response = await fetch('/api/scores', { redirect: 'manual', cache: 'no-store',
          signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
        if (signal.aborted || denied(response)) return;
        if (!response.ok) throw Error();
        const data = await response.json();
        if (signal.aborted) return;
        if (data.disabled === true) {
          setBoard(null);
          return;
        }
        if (!Number.isSafeInteger(data.liveWindowMs) || data.liveWindowMs <= 0
          || !Array.isArray(data.games) || !leagues.every(l => data.leagues?.[l]?.state)
          || data.games.some((g: Game) => !leagues.includes(g.league) || typeof g.id !== 'string'
            || !Number.isSafeInteger(g.scheduleOrder) || !Object.hasOwn(labels, g.status)
            || !Number.isFinite(Date.parse(g.updated_at)))) throw Error();
        new Intl.DateTimeFormat('en-US', { timeZone: data.timezone });
        setBoard(data);
        setOffline(false);
      } catch {
        if (signal.aborted) return;
        setOffline(true);
      }
      timer = window.setTimeout(poll, 30_000);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [active, denied, refreshId]);
  return { strip, board, offline, active };
}

function teamLabel(game: Game, side: Side, full = false) {
  const name = [game[`${side}_team_market`], game[`${side}_team_name`]].filter(Boolean).join(' ');
  return (full && name) || game[`${side}_team_alias`] || name || (side === 'home' ? 'Home' : 'Away');
}

function quarter(period: number) {
  return period <= 4 ? `Q${period}` : period === 5 ? 'OT' : `${period - 4}OT`;
}

function gameClock(game: Game) {
  const clock = game.clock_seconds;
  return [game.period && quarter(game.period),
    clock != null && `${Math.floor(clock/60)}:${String(clock%60).padStart(2,'0')}`].filter(Boolean).join(' · ');
}

function Matchup({ game, start, reported }: { game: Game; start: string; reported: string }) {
  const possession = sides.find(side => game[`${side}_team_id`] === game.possession_team_id);
  const football = game.football;
  const periods = [...new Set(game.period_scores?.map(p => p.period))].sort((a,b) => a-b);
  const notes = [start && `${game.league === 'nba' ? 'Tipoff' : 'Kickoff'} ${start}`,
    !game.live && reported && `Last reported ${reported}`, !game.live && gameClock(game),
    possession && `Possession: ${teamLabel(game, possession)}`,
    football?.down != null && `Down ${football.down}`, football?.yards_to_go != null && `${football.yards_to_go} yards to go`,
    football?.yardline != null && `Yard line ${football.yardline}`,
    ...sides.flatMap(side => {
      const fouls = game.basketball?.[`${side}_fouls`];
      const timeouts = (football ?? game.basketball)?.[`${side}_timeouts`];
      const name = teamLabel(game, side);
      return [fouls != null && `${name} fouls: ${fouls}`, timeouts != null && `${name} timeouts: ${timeouts}`];
    })].filter(Boolean);
  if (!notes.length && !periods.length) return null;
  return <details><summary>Matchup details</summary>
    {!!periods.length && <div className="score-line"><table aria-label="Points by period">
      <thead><tr><th>Team</th>{periods.map(p => <th key={p}>{quarter(p)}</th>)}</tr></thead>
      <tbody>{sides.map(side => <tr key={side}><th>{teamLabel(game, side)}</th>{periods.map(p =>
        <td key={p}>{game.period_scores?.find(s => s.team_id === game[`${side}_team_id`] && s.period === p)?.points ?? '–'}</td>)}</tr>)}</tbody>
    </table></div>}
    {!!notes.length && <small>{notes.join(' · ')}</small>}
  </details>;
}

export function Scores(props: Props) {
  const [open, setOpen] = useState(false);
  const { strip, board, offline, active } = useScores(props, open);
  const [filter, setFilter] = useState<League | 'all'>('all');
  const [gameKey, setGameKey] = useState<string>();
  const [paused, setPaused] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  const [stars, setStars] = useState<Stars>(() => {
    try { return JSON.parse(preference('score-stars') || '{}') ?? {}; } catch { return {}; }
  });
  const [zone, setZone] = useState(() => preference('score-zone') || '');
  const [now, setNow] = useState(Date.now);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const selected = useRef<HTMLElement | null>(null);
  const games = board ? orderGames(board, stars, Math.max(now, Date.now()), offline)
    .filter(g => filter === 'all' || g.league === filter) : [];
  const count = games.length;
  const index = Math.max(0, games.findIndex(g => g.key === gameKey));
  const current = games[index];
  const next = games[index + 1]?.key ?? games[0]?.key;
  useEffect(() => {
    if (gameKey !== current?.key) setGameKey(current?.key);
  }, [gameKey, current?.key]);
  const expires = Math.min(...games.filter(g => g.live).map(g => g.expires));
  useEffect(() => {
    if (!active || !Number.isFinite(expires)) return;
    const timeout = setTimeout(() => setNow(Date.now()), Math.max(1, expires - Date.now()));
    return () => clearTimeout(timeout);
  }, [active, expires]);
  useEffect(() => {
    if (!active || open || paused || count < 2) return;
    const timer = setTimeout(() => setGameKey(next), 5000);
    return () => clearTimeout(timer);
  }, [active, open, paused, count, next, filter]);
  useEffect(() => {
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    function stop() { if (motion.matches) setPaused(true); }
    motion.addEventListener('change', stop);
    return () => motion.removeEventListener('change', stop);
  }, []);

  const timeZone = zones.includes(zone) ? zone : board?.timezone ?? 'UTC';
  const format = new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  const time = (value?: string | null) => value && Number.isFinite(Date.parse(value)) ? format.format(new Date(value)) : '';
  const filters = <div className="score-filters" role="group" aria-label="Filter games">
    {(['all', ...leagues] as const).map(l => <button key={l} aria-pressed={filter === l} onClick={() => { setFilter(l); setGameKey(undefined); }}>
      {l === 'all' ? 'All' : l.toUpperCase()}</button>)}
  </div>;
  function status(g: typeof current) {
    const live = [g.label, gameClock(g)].filter(Boolean).join(' · ');
    return <span className="score-state"><b>{g.league.toUpperCase()}</b>
      <span className={g.live ? 'on-air' : g.stale ? 'score-warning' : ''}>
        {g.stale ? [g.label, 'Stale'].filter(Boolean).join(' · ') : g.live ? live : g.label}</span></span>;
  }
  function advance(delta: number) { if (count > 1) setGameKey(games[(index + delta + count) % count].key); }
  const sources = leagues.filter(l => filter === 'all' || l === filter).map(l => {
    const feed = board?.leagues[l];
    const state = !feed || feed.state === 'unavailable' ? 'Unavailable' : offline || feed.state === 'stale' ? 'Stale' : '';
    return { state, text: [l.toUpperCase(), state, time(feed?.sourceAt) || (!state && 'No games')].filter(Boolean).join(' · ') };
  });
  const empty = sources.some(s => s.state) ? 'Scores unavailable' : 'No games today';
  function expand(button: HTMLElement) { opener.current = button; setOpen(true); }
  return <div ref={strip} className="score-slot">{board !== null && (board || offline) &&
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <section className="ticker" aria-label="Sports scores">
        <div className="score-tools">{filters}
          <div className="score-controls">
            {count > 0 && <small>{index + 1}/{count}</small>}
            <button disabled={count < 2} aria-label="Previous game" onClick={() => advance(-1)}><ChevronLeft/></button>
            <button disabled={count < 2} aria-label={paused ? 'Play ticker' : 'Pause ticker'} onClick={() => setPaused(!paused)}>{paused ? <Play/> : <Pause/>}</button>
            <button disabled={count < 2} aria-label="Next game" onClick={() => advance(1)}><ChevronRight/></button>
            <button className="score-more" aria-haspopup="dialog" onClick={e => expand(e.currentTarget)}>All games<ArrowUpRight/></button>
          </div>
          {current ? <button className="score-game" aria-haspopup="dialog" onClick={e => expand(e.currentTarget)}
            onTouchStart={e => { const t = e.touches[0]; touch.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null; }}
            onTouchEnd={e => {
              if (!touch.current) return;
              const t = e.changedTouches[0], dx = t.clientX - touch.current.x;
              if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(t.clientY - touch.current.y)) advance(dx < 0 ? 1 : -1);
              touch.current = null;
            }}>
            {status(current)}{sides.map(side => <span className="score-team" key={side}>
              {starred(current, side, stars) && <Star aria-label="Favorite"/>}{teamLabel(current, side)} <b>{current[`${side}_score`]}</b></span>)}
            <small>{board?.source} · {current.scheduled && current.scheduled_at && !current.stale
              ? `Starts ${time(current.scheduled_at)}` : time(current.updated_at)}</small>
          </button> : <small className="score-game">{board?.source && `${board.source} · `}{empty}</small>}
        </div>
        {sources.some(s => s.state) && <small className="score-warning">{sources.filter(s => s.state).map(s => s.text).join(' / ')}</small>}
      </section>
      <Dialog.Portal><Dialog.Overlay className="overlay"/><Dialog.Content className="dialog panel score-dialog"
        onOpenAutoFocus={e => {
          if (opener.current?.classList.contains('score-game') && selected.current) {
            e.preventDefault();
            selected.current.focus();
          }
        }}
        onCloseAutoFocus={e => { e.preventDefault(); opener.current?.focus({preventScroll:true}); }}>
        <div className="score-row"><Dialog.Title>Scoreboard</Dialog.Title><Dialog.Close aria-label="Close scoreboard"><X/></Dialog.Close></div>
        <div className="score-row">{filters}
          <select aria-label="Display time zone" value={zone} onChange={e => { setZone(e.target.value); savePreference('score-zone', e.target.value); }}>
            <option value="">Default zone</option>
            {zones.map(z => <option key={z} value={z}>{z.replace('America/', '').replace('_', ' ')}</option>)}
          </select>
        </div>
        <Dialog.Description>Star teams to show them first on this device.</Dialog.Description>
        {sources.map(s => <small key={s.text} className={s.state ? 'score-warning' : ''}>{board?.source && `${board.source} · `}{s.text}</small>)}
        {!count && <p className="empty">{empty}</p>}
        {games.map(g => <article key={g.key} className="score-card" tabIndex={-1} ref={g === current ? selected : undefined}>
          <div className="score-row">{status(g)}<small>Updated {time(g.updated_at)}</small></div>
          {g.scheduled_at && g.scheduled && <small>Starts {time(g.scheduled_at)}</small>}
          {sides.map(side => {
            const id = g[`${side}_team_id`], name = teamLabel(g, side, true), favorite = starred(g, side, stars);
            return <div className="score-club" key={side}><button aria-label={`Favorite ${name}`} aria-pressed={favorite} onClick={() => {
              const next = { ...stars, [id]: !favorite };
              setStars(next); savePreference('score-stars', JSON.stringify(next));
            }}><Star/></button>{name}<b>{g[`${side}_score`]}</b></div>;
          })}
          <Matchup game={g} start={time(g.scheduled_at)} reported={time(g.situationAt)}/>
        </article>)}
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>}
  </div>;
}
