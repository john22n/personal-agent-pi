import assert from 'node:assert/strict';
import test from 'node:test';
import { localDay, resolveTime } from '../src/schedule-time.ts';

test('a missing wall time runs at the first valid instant, and a repeated time runs at the earlier instant', () => {
  const zone = 'America/New_York';
  assert.equal(resolveTime('2027-03-14', '02:37', zone), Date.parse('2027-03-14T07:00Z'));
  assert.equal(resolveTime('2027-11-07', '01:30', zone), Date.parse('2027-11-07T05:30Z'));
  assert.equal(resolveTime('2027-10-03', '02:15', 'Australia/Lord_Howe'), Date.parse('2027-10-02T15:30Z'));
  assert.equal(localDay(Date.parse('2027-01-01T02:30Z'), zone), '2026-12-31');
  for (const [date, time, name] of [['2027-02-29','11:00',zone], ['2027-10-01','25:00',zone],
    ['2027-10-01','11:00','-04:00'], ['2027-10-01','11:00','Mars/Olympus']]) {
    assert.ok(Number.isNaN(resolveTime(date, time, name)));
  }
});
