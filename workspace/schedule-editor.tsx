import { useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Temporal } from '@js-temporal/polyfill';
import { resolveTime } from '../src/schedule-time.ts';
import { teams, validOptionalCity, type Rule, type Schedule } from '../src/schedule-types.ts';

const zones = ['UTC', ...Intl.supportedValuesOf('timeZone')];
const blank = { city: '', nba: '', nfl: '' };

export function formatScheduleTime(epoch: number, timeZone: string) {
  return new Date(epoch).toLocaleString('en-US', { timeZone, month:'short', day:'numeric', year:'numeric',
    hour:'numeric', minute:'2-digit', timeZoneName:'short' });
}

export function newRule(title = ''): Rule {
  const tomorrow = Temporal.Now.zonedDateTimeISO().add({ days: 1 });
  return { id:crypto.randomUUID(), revision:0, kind:'reminder', title, daily:false,
    date:tomorrow.toPlainDate().toString(), time:'09:00', zone:tomorrow.timeZoneId };
}

export function Preview({ rule, next }: { rule: Rule; next: number }) {
  const local = Temporal.Instant.fromEpochMilliseconds(next).toZonedDateTimeISO(rule.zone);
  const wall = local.toPlainDateTime();
  const gap = wall.toString({smallestUnit:'minute'}) !== `${rule.date}T${rule.time}`;
  const repeated = wall.toZonedDateTime(rule.zone, {disambiguation:'later'}).epochMilliseconds !== next;
  return <section className="time-preview">
    <b>{formatScheduleTime(next, rule.zone)}</b>
    <small>{rule.daily ? `Daily at ${rule.time}` : 'Once'} · {rule.zone}</small>
    <small>{new Date(next).toISOString().slice(0,16).replace('T',' ')} UTC · In-app only</small>
    {gap && <p>The clock skips this time. Pi will use the first valid instant.</p>}
    {repeated && <p>The clock repeats this time. Pi will run once, at the earlier time.</p>}
  </section>;
}

type Props = { initial: Rule; close: () => void } & (
  { review: (rule: Rule) => void } |
  { saved: (record: Schedule) => void; denied: (response: Response) => boolean; cancel?: boolean }
);

export function ScheduleEditor(props: Props) {
  const { initial, close } = props;
  const [opener] = useState(() => document.activeElement as HTMLElement);
  const [draft, setDraft] = useState(initial);
  const [commandId, setCommand] = useState(() => crypto.randomUUID());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const cancel = 'cancel' in props && !!props.cancel;
  const review = 'review' in props;
  const next = resolveTime(draft.date, draft.time, draft.zone);
  const prefs = draft.preferences ?? blank;
  const brief = draft.kind === 'brief';
  function change(update: Partial<Rule>) {
    setDraft({ ...draft, ...update });
    setCommand(crypto.randomUUID());
    setError('');
  }
  async function save() {
    if (pending || conflict) return;
    if (!cancel && !(next > Date.now())) return setError('Choose a future date and time.');
    if (!cancel && !validOptionalCity(prefs.city)) return setError('Enter at least two characters for the city or leave it blank.');
    const record = !cancel && draft.preferences ? { ...draft, preferences: { ...prefs, city: prefs.city.trim() } } : draft;
    if ('review' in props) return props.review(record);
    setPending(true);
    try {
      const response = await fetch('/api/schedules', { method:'POST', redirect:'manual', signal:AbortSignal.timeout(15000),
        headers:{'content-type':'application/json'}, body:JSON.stringify({commandId, record, ...(cancel ? {cancel:true} : {next})}) });
      if (props.denied(response)) return;
      if (response.status === 409) {
        setConflict(true);
        return setError('This schedule changed. Close and refresh before editing again.');
      }
      if (response.status === 400) return setError('Schedule not saved. Check the fields, time zone and preview.');
      if (response.status === 429) return setError('You have reached the active schedule limit.');
      if (!response.ok) throw Error();
      const saved = await response.json();
      if (saved.id !== draft.id) throw Error();
      props.saved(saved);
    } catch { setError('Could not confirm the change. Retry here with the same details.'); }
    finally { setPending(false); }
  }

  return <Dialog.Root open onOpenChange={open => { if (!open && !pending) close(); }}>
    <Dialog.Portal><Dialog.Overlay className="overlay"/>
      <Dialog.Content className="dialog panel schedule-editor" aria-describedby={undefined}
        onPointerDownOutside={e => e.preventDefault()} onCloseAutoFocus={e => {e.preventDefault();opener?.focus();}}>
        <Dialog.Title>{cancel ? 'Cancel schedule?' : review ? 'Edit proposal' : draft.revision ? 'Edit schedule' : 'New schedule'}</Dialog.Title>
        <form onSubmit={e => { e.preventDefault(); void save(); }}>
          <fieldset disabled={pending}>
            {cancel ? <p>Stop “{draft.title}”? Past deliveries will stay in your history.</p> : <>
              <label>Type<select value={draft.kind} onChange={e => {
                const daily = e.target.value === 'brief';
                change({ kind:daily?'brief':'reminder', daily, preferences:undefined,
                  title:daily && !draft.title ? 'Morning brief' : draft.title });
              }}><option value="reminder">Reminder</option><option value="brief">Daily brief</option></select></label>
              <label>Title<input required maxLength={100} value={draft.title} onChange={e=>change({title:e.target.value})}/></label>
              <div className="schedule-pair">
                <label>First date<input type="date" required max="9999-12-31" value={draft.date} onChange={e=>change({date:e.target.value})}/></label>
                <label>Time<input type="time" required value={draft.time} onChange={e=>change({time:e.target.value})}/></label>
              </div>
              <label>Time zone<select value={draft.zone} onChange={e=>change({zone:e.target.value})}>
                {!zones.includes(draft.zone) && <option>{draft.zone}</option>}{zones.map(z=><option key={z}>{z}</option>)}
              </select></label>
              {!brief && <label>Repeat<select value={draft.daily?'daily':'once'} onChange={e=>change({daily:e.target.value==='daily'})}>
                <option value="once">Once</option><option value="daily">Every day</option>
              </select></label>}
              {brief && <details><summary>Weather & favorite teams</summary>
                <small>Optional. When feeds are enabled, Pi sends your city to the weather service. Leave fields blank to skip a source.</small>
                <label>Weather city<input maxLength={80} value={prefs.city}
                  onChange={e=>change({preferences:{...prefs,city:e.target.value}})}/></label>
                {(['nba','nfl'] as const).map(key=><label key={key}>Favorite {key.toUpperCase()} team
                  <select value={prefs[key]} onChange={e=>change({preferences:{...prefs,[key]:e.target.value}})}>
                    <option value="">None</option>
                    {[...teams[key]].map(team=><option key={team}>{team}</option>)}
                  </select></label>)}
              </details>}
              {(!error || validOptionalCity(prefs.city)) && <div aria-live="polite">
                {next > Date.now() ? <Preview rule={draft} next={next}/> : <p>Choose a valid future time.</p>}
              </div>}
            </>}
            <footer>
              {error && <p role="alert">{error}</p>}
              <Dialog.Close type="button">{cancel?'Keep schedule':'Close'}</Dialog.Close>
              <button className="primary" disabled={conflict || !cancel && (!draft.title.trim() || !(next > Date.now()))}>
                {pending?'Saving…':cancel?'Confirm cancellation':review?'Review in Chat':draft.revision?'Save changes':'Confirm schedule'}
              </button></footer>
          </fieldset>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
