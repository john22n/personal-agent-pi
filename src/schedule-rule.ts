import { resolveTime } from './schedule-time.ts';
import type { Rule } from './schedule-types.ts';
import { validTitle } from './workspace.ts';

/** Pure domain checks shared by direct saves and owner-approved Chat proposals. */
export function validScheduleRule(rule: Rule) {
  return validTitle(rule.title) &&
    (rule.kind === 'brief' ? rule.daily : rule.preferences === undefined) &&
    Number.isFinite(resolveTime(rule.date, rule.time, rule.zone));
}
