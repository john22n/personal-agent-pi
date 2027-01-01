import { bool, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { resolveTime } from './schedule-time.ts';
import { validOptionalCity, type Rule } from './schedule-types.ts';
import { titleLimit, validTitle } from './workspace.ts';

export const proposalFields = {
  title: str({ minLength: 1, maxLength: titleLimit }), kind: oneOf(['reminder', 'brief']),
  date: str({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }), time: str({ pattern: '^\\d{2}:\\d{2}$' }),
  zone: str({ minLength: 1, maxLength: 100 }), daily: bool(),
};
const preference = str({ maxLength: 80 });
export const ruleFields = {
  ...proposalFields, preferences: opt(obj({ city: preference, nba: preference, nfl: preference })),
};

/** Pure domain checks shared by direct saves and owner-approved Chat proposals. */
export function validScheduleRule(rule: Rule, cancel = false) {
  return validTitle(rule.title) &&
    (cancel || !rule.preferences || validOptionalCity(rule.preferences.city)) &&
    (rule.kind === 'brief' ? rule.daily : rule.preferences === undefined) &&
    Number.isFinite(resolveTime(rule.date, rule.time, rule.zone));
}
