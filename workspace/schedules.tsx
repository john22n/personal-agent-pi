import { useEffect, useState } from 'react';
import { Bell, ChevronRight, CloudSun, Newspaper, Plus, SlidersHorizontal } from 'lucide-react';
import { localDay } from '../src/schedule-time.ts';
import type { Brief, Delivery, Rule, Schedule, Schedules } from '../src/schedule-types.ts';
import { newRule, ScheduleEditor, formatScheduleTime } from './schedule-editor.tsx';
import { localDateKey } from './use-workspace.ts';
import './schedules.css';

type Props = { denied: (response: Response) => boolean; refreshId: number; today: string; manager: boolean };

const gameStatus = { scheduled: 'Scheduled', delayed: 'Delayed / postponed', final: 'Final', 'in-progress': 'In progress at delivery' };

function Sources({ brief, zone }: { brief: Brief; zone: string }) {
  const { feeds, preferences } = brief;
  const weather = feeds.weather;
  const city = preferences?.city.trim();
  const fahrenheit = (c: number) => `${Math.round(c * 1.8 + 32)}°`;
  return <>
    {weather ? <div className="weather"><CloudSun/><b>{fahrenheit(weather.degrees)}F</b>
      <span>{city} · {weather.conditions}<small>High {fahrenheit(weather.high)} · Low {fahrenheit(weather.low)}</small></span>
    </div> : city && <p>Weather unavailable for {city}.</p>}
    <div className="games">{(['nba','nfl'] as const).map(key => {
      const feed = feeds[key];
      const team = preferences?.[key].trim();
      if (!team) return null;
      // The runner already selected yesterday's games and upcoming starts in the schedule zone.
      const recent = feed?.games.filter(game => game.start < brief.at);
      const next = feed?.games.filter(game => game.start >= brief.at);
      return <div key={key}>
        <b>{key.toUpperCase()} · {team}</b>
        {!feed ? <p>Scores unavailable.</p> : <>
          {!recent?.length && <small>No games returned for yesterday.</small>}
          {recent?.map(game => <div key={`${game.start}:${game.home}`}>
            <small>{gameStatus[game.status]} · {formatScheduleTime(game.start,zone)}</small>
            <div className="between">{game.away}<b>{game.awayScore}</b></div>
            <div className="between">{game.home}<b>{game.homeScore}</b></div>
          </div>)}
          {!next?.length && <small>No upcoming games returned within 14 days.</small>}
          {next?.map(game=><details key={`${game.start}:${game.home}`}><summary>Next game · {gameStatus[game.status]}</summary>{game.away} at {game.home}<small>{formatScheduleTime(game.start,zone)}</small></details>)}
        </>}
      </div>;
    })}</div>
  </>;
}

function DeliveryCard({ item, customize, remind }: {
  item: Delivery; customize?: () => void; remind: (title: string) => void;
}) {
  const { brief, zone } = item;
  const status = item.status === 'failed' ? 'Failed' : item.status === 'retry' ? 'Retry pending' : 'Delivered';
  return <article className={'panel delivery' + (brief?' morning':'')}>
    <div className="between"><small>{item.kind === 'brief' ? 'Daily brief' : 'Reminder'} · {status}{item.late && ' late'}</small>
      {customize && <button onClick={customize}><SlidersHorizontal/>Customize</button>}</div>
    <h2>{item.title}</h2>
    <small>{formatScheduleTime(item.deliveredAt ?? item.due, zone)}</small>
    {item.late && item.deliveredAt && <small>Originally due {formatScheduleTime(item.due, zone)}</small>}
    {item.retryAt && item.status === 'retry' && <p>Next attempt: {formatScheduleTime(item.retryAt,zone)}</p>}
    {item.missed > 0 && <p>Combined missed runs into one delivery. Missed: {item.missed}.</p>}
    {brief && <>
      <Sources brief={brief} zone={zone}/>
      {brief.approval ? <div className="between approval"><span><small>Awaiting approval at delivery</small>{brief.approval.title}</span>
        <a href="#chat">Review in Chat <ChevronRight/></a></div>
        : <p>{brief.approval === null ? 'No pending approvals at delivery.' : 'Approvals unavailable.'}</p>}
      {brief.tasks.length ? <details><summary>Tasks at delivery · {brief.tasks.length}</summary>
        {brief.tasks.map(task => <button className="task" key={task.id} onClick={()=>remind(task.title)}>
          <span>{task.title}<small>Due {task.due} · Set a reminder</small></span><Bell/>
        </button>)}</details> : <p>No tasks due at delivery.</p>}
    </>}
    <details><summary>{brief?'Sources & delivery':'Delivery details'}</summary>
      {brief && <>
        <small>Workspace and Chat · {formatScheduleTime(brief.at,zone)}</small>
        {brief.feeds.weather && <small>Weather by <a href="https://open-meteo.com/" rel="noreferrer">Open-Meteo</a> · Valid at {formatScheduleTime(brief.feeds.weather.at,zone)} · Current and daily temperatures converted to °F.
          {' '}Location by <a href="https://www.geonames.org/" rel="noreferrer">GeoNames</a> via Open-Meteo · <a href="https://creativecommons.org/licenses/by/4.0/" rel="noreferrer">CC BY 4.0</a></small>}
        {(['nba','nfl'] as const).map(key=>brief.feeds[key] && <small key={key}><a href={`https://www.espn.com/${key}/`} rel="noreferrer">ESPN {key.toUpperCase()}</a> · Checked at {formatScheduleTime(brief.feeds[key].at,zone)}</small>)}
      </>}
      <small>Scheduled for {formatScheduleTime(item.due,zone)} · Attempts: {item.attempts} of 3</small>
    </details>
  </article>;
}

export function ScheduleBoard({ denied, refreshId, today, manager }: Props) {
  const [data,setData] = useState<Schedules & { paused: boolean; page: number }>();
  const [page,setPage] = useState(0);
  const [error,setError] = useState(false);
  const [notice,setNotice] = useState('');
  const [selected,select] = useState('');
  const [editor,edit] = useState<{initial:Rule; cancel?:boolean}>();
  const [revision,reload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function load() {
      if (document.hidden) return;
      try {
        const response = await fetch(page ? `/api/schedules?page=${page}` : '/api/schedules',{ cache:'no-store', redirect:'manual',
          signal:AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
        if (controller.signal.aborted || denied(response)) return;
        if (!response.ok) throw Error();
        const result: Schedules & { paused: boolean } = await response.json();
        if (controller.signal.aborted) return;
        setData({ ...result, page });
        setError(false);
        const due = result.paused ? Infinity : Math.min(...result.records.map(r=>r.next ?? Infinity));
        timer = window.setTimeout(load, Math.min(60000, Math.max(5000,due-Date.now()+1500)));
      } catch { if (!controller.signal.aborted) setError(true); }
    }
    function resume() { if (!document.hidden) reload(n=>n+1); }
    document.addEventListener('visibilitychange',resume);
    void load();
    return () => { controller.abort();clearTimeout(timer);document.removeEventListener('visibilitychange',resume); };
  },[denied,refreshId,revision,page]);

  const active = (data?.records ?? []).filter(r=>!r.cancelled && r.next !== null).sort((a,b)=>a.next!-b.next!);
  const current = active.find(r=>r.id===selected) ?? active[0];
  const upcoming = manager ? active : active.filter(r=>localDateKey(new Date(r.next!))<=today);
  const history = [...data?.deliveries ?? []].sort((a,b)=>(b.deliveredAt??b.due)-(a.deliveredAt??a.due));
  const delivered = manager ? history : history.filter(d=>localDateKey(new Date(d.deliveredAt??d.due))===today || d.status==='retry');
  function open({ next, cancelled, ...rule }:Schedule, cancel=false) {
    if (!cancel && next && rule.daily) rule.date=localDay(next,rule.zone);
    edit({initial:rule,cancel});
  }
  function saved(record:Schedule) {
    edit(undefined);
    select(record.id);
    setNotice(record.cancelled ? `Cancelled “${record.title}”.` : `Saved “${record.title}” for ${formatScheduleTime(record.next!,record.zone)}.`);
    reload(n=>n+1);
  }
  const cards = delivered.map(item=>{
    const rule = active.find(r=>r.id===item.scheduleId);
    return <DeliveryCard key={item.id} item={item} customize={item.brief && rule?.kind==='brief'?()=>open(rule):undefined}
      remind={title=>edit({initial:newRule(title)})}/>;
  });
  return <div className="schedules">
    {manager && <div className="heading"><div><a className="back" href="#more">‹ More</a><h1>Schedules</h1></div>
      <button className="primary" onClick={()=>edit({initial:newRule()})}><Plus/>Schedule</button></div>}
    {editor && <ScheduleEditor {...editor} denied={denied} saved={saved} close={()=>edit(undefined)}/>}
    {notice && <p role="status">{notice}</p>}
    {data?.paused && <p role="alert">Delivery is paused until Chat’s skill packages are restored. You can still manage schedules.</p>}
    {error && <div role="alert">Could not refresh schedules. {data && 'Showing the last loaded data.'}<button onClick={()=>reload(n=>n+1)}>Retry</button></div>}
    {!data && !error && <p>Loading schedules…</p>}
    {!manager && <div aria-live="polite">{cards}</div>}
    {data && <div className={manager?'schedule-grid':''}>
      <div><div className="between"><h2>{manager ? `Active · ${active.length}` : 'Up next'}</h2>
        {manager ? <small>In-app only</small> : <button onClick={()=>edit({initial:newRule()})}><Plus/>Schedule</button>}</div>
        {!upcoming.length && <p>{manager ? 'No active schedules.' : 'No more reminders or briefs due today.'}</p>}
        {upcoming.map(r=><button key={r.id} className="task" aria-pressed={manager && current===r}
          onClick={()=>manager?select(r.id):open(r)}>{r.kind==='brief'?<Newspaper/>:<Bell/>}<span>{r.title}
            <small>{r.daily?'Daily':'Once'} · {formatScheduleTime(r.next!,r.zone)}</small></span><ChevronRight/></button>)}
        {!manager && <a className="all-schedules" href="#schedules">All schedules ({active.length}) & history <ChevronRight/></a>}
      </div>
      {manager && current && <section className="panel schedule-detail"><small>{current.kind==='brief'?'Daily brief':'Reminder'}</small>
        <h2>{current.title}</h2><p>Next: {formatScheduleTime(current.next!,current.zone)}</p>
        <p>{current.daily?`Daily at ${current.time}`:'Once'} · {current.zone}</p>
        {current.preferences && <p>{Object.values(current.preferences).filter(Boolean).join(' · ')}</p>}
        <div className="buttons"><button className="primary" onClick={()=>open(current)}>Edit schedule</button>
          <button onClick={()=>open(current,true)}>Cancel schedule</button></div></section>}
    </div>}
    {manager && data && <section><div className="between"><h2>Delivery history</h2>
      {!!data.pages && <div className="buttons">
        <button disabled={!data.page} onClick={()=>setPage(data.page===data.pages ? 0 : data.page+1)}>Newer</button>
        <small aria-live="polite">{data.page ? `Archive ${data.page} of ${data.pages}` : 'Latest'}</small>
        <button disabled={data.page===1} onClick={()=>setPage(data.page ? data.page-1 : data.pages!)}>Older</button>
      </div>}
    </div>{cards.length ? cards : <p>No deliveries yet.</p>}</section>}
  </div>;
}
