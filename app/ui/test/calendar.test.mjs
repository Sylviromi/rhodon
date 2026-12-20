// Holiday rules, the calendar script parser and a full script run.
// Run with: npm test
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { easter, holidayName } from '../src/holidays.js';
import { parseScript, planScript, addEvents, repeatDates, layoutDay, hhmm, mins, clock, byDate, birthdayIn, reminders } from '../src/calendar.js';

// Easter across years, including the earliest and latest possible dates
for (const [y, d] of [[2024, '2024-03-31'], [2025, '2025-04-20'], [2026, '2026-04-05'], [2027, '2027-03-28'], [2038, '2038-04-25'], [2285, '2285-03-22']]) assert.equal(easter(y), d, `Easter ${y}`);
assert.equal(holidayName('US', '2026-11-26'), 'Thanksgiving', 'fourth Thursday');
assert.equal(holidayName('US', '2026-05-25'), 'Memorial Day', 'last Monday');
assert.equal(holidayName('US', '2026-01-19'), 'Martin Luther King Jr. Day', 'third Monday');
assert.equal(holidayName('GB', '2026-04-03'), 'Good Friday', 'Easter offset back');
assert.equal(holidayName('DE', '2026-05-14'), 'Christi Himmelfahrt', 'Easter offset forward');
assert.equal(holidayName('GB', '2026-08-31'), 'Summer bank holiday');
assert.equal(holidayName('US', '2026-12-24'), undefined);
assert.equal(holidayName('', '2026-12-25'), undefined, 'no region, no holidays');
assert.equal(holidayName('TR', '2025-03-30'), 'Ramazan Bayramı 1. gün', 'Islamic-calendar holidays land on the official Turkish dates');
assert.equal(holidayName('TR', '2026-05-30'), 'Kurban Bayramı 4. gün');
assert.equal(holidayName('TR', '2033-12-23'), 'Ramazan Bayramı 1. gün', 'a lunar holiday can come twice in one year');
assert.equal(holidayName('TR', '2033-01-03'), 'Ramazan Bayramı 1. gün');

// grammar: every rule parses
const ok = (src) => { const r = parseScript(src); assert.ok(!r.errors, `${src}: ${JSON.stringify(r.errors)}`); return r.statements; };
const [s] = ok('add event "Gym" from 2026-12-21 for 4 weeks where weekday and not holiday tag fitness main false');
assert.deepEqual(s, { line: 1, title: 'Gym', from: '2026-12-21', to: '2027-01-17', cond: [{ not: false, kind: 'weekday' }, { not: true, kind: 'holiday' }], main: false, series: false, tag: 'fitness' });
assert.equal(ok('ADD EVENT "x" FROM 2026-01-15 FOR 1 month')[0].to, '2026-02-14', 'a month ends the day before the same date next month');
assert.equal(ok('ADD EVENT "x" FROM 2026-01-01 FOR 3 days')[0].to, '2026-01-03');
assert.deepEqual(ok('ADD EVENT "a \\"b\\"" FROM 2026-01-01 TO 2026-01-01 WHERE weekend COLOR "#ff0000" SERIES true MAIN true')[0], { line: 1, title: 'a "b"', from: '2026-01-01', to: '2026-01-01', cond: [{ not: false, kind: 'weekend' }], main: true, series: true, color: '#ff0000' });
const two = ok('-- two at once\nADD EVENT "a" FROM 2026-01-01 TO 2026-01-02\nADD EVENT "b" FROM 2026-01-01 TO 2026-01-02; ADD EVENT "c" FROM 2026-01-01 TO 2026-01-02');
assert.deepEqual(two.map((x) => [x.title, x.line]), [['a', 2], ['b', 3], ['c', 3]]);

// failures name the line and the reason, every broken statement is reported
const bad = (src, line, re) => {
  const { errors } = parseScript(src);
  assert.ok(errors, `${src} should fail`);
  assert.equal(errors[0].line, line, src);
  assert.match(errors[0].msg, re, src);
};
bad('ADD EVENT Gym FROM 2026-01-01 TO 2026-01-02', 1, /title in quotes/);
bad('ADD EVENT "x"\nFROM 2026-02-30 TO 2026-03-01', 2, /date/);
bad('ADD EVENT "x" FROM 2026-13-01 TO 2026-12-31', 1, /date/);
bad('ADD EVENT "x" FROM 2026-01-05 TO 2026-01-01', 1, /before FROM/);
bad('ADD EVENT "x" FROM 2026-01-01 FOR 0 days', 1, /whole number/);
bad('ADD EVENT "x" FROM 2026-01-01 FOR 2 fortnights', 1, /days, weeks or months/);
bad('ADD EVENT "x" FROM 2026-01-01 TO 2026-01-02 WHERE sunny', 1, /weekday, weekend or holiday/);
bad('ADD EVENT "x" FROM 2026-01-01 TO 2026-01-02 MAIN maybe', 1, /true or false/);
bad('ADD EVENT "x" FROM 2026-01-01 TO 2026-01-02 COLOUR red', 1, /TAG, COLOR, MAIN or SERIES/);
bad('ADD EVENT "x FROM 2026-01-01', 1, /never closed/);
bad('ADD EVENT "x" FROM 2026-01-01 TO 2040-01-01', 1, /ten years/);
bad('ADD EVENT "x" FROM 2026-01-01', 1, /TO or FOR at the end/);
assert.equal(parseScript('ADD EVENT "a" FROM x TO y\n\nADD EVENT "b" FROM 2026-01-01 TO z').errors.length, 2);

// a run adds exactly the planned events in one undo step, and nothing when any line is broken
const doc = new Y.Doc();
const undo = new Y.UndoManager([doc.getMap('events')], { captureTimeout: 0 });
const src = 'ADD EVENT "Gym" FROM 2026-12-21 FOR 2 weeks WHERE weekday AND NOT holiday TAG fitness SERIES true';
const { events } = planScript(src, 'US');
assert.deepEqual(events.map((e) => e.date), ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31'], 'weekdays, Christmas skipped');
assert.ok(events.every((e) => e.title === 'Gym' && e.allDay && e.main === false && e.tag === 'fitness' && e.seriesId === events[0].seriesId && !e.color));
assert.notEqual(planScript(src, 'US').events[0].seriesId, events[0].seriesId, 'each run has its own series');
assert.equal(planScript('ADD EVENT "x" FROM 2026-01-01 TO 2026-01-03', 'US').events[0].seriesId, undefined, 'no series unless asked');
assert.deepEqual(planScript('ADD EVENT "x" FROM 2026-12-25 TO 2026-12-25 WHERE holiday', '').events, [], 'no region has no holidays');
addEvents(doc, events);
assert.equal(doc.getMap('events').size, 8);
assert.deepEqual(doc.getMap('events').values().next().value.toJSON().date.length, 10);
undo.undo();
assert.equal(doc.getMap('events').size, 0, 'one undo removes the whole run');
assert.ok(planScript(src + '\nADD EVENT "oops" FROM never TO 2026-01-01', 'US').errors && !planScript(src + '\nADD EVENT "oops" FROM never TO 2026-01-01', 'US').events, 'a broken line plans nothing');

// repeating events made by hand from the event form
assert.deepEqual(repeatDates('2026-12-21', '2026-12-29', 'weekday', true, 'US'), ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-28', '2026-12-29']);
assert.deepEqual(repeatDates('2026-12-21', '2026-12-29', 'weekday', false, 'US').length, 7, 'holidays kept unless skipped');
assert.deepEqual(repeatDates('2026-12-02', '2026-12-30', 'week', false, ''), ['2026-12-02', '2026-12-09', '2026-12-16', '2026-12-23', '2026-12-30']);
assert.equal(repeatDates('2026-12-01', '2026-12-03', 'day', false, '').length, 3);
assert.equal(repeatDates('2026-12-05', '2026-12-01', 'day', false, ''), null, 'until before the start');
assert.equal(repeatDates('2026-12-05', '', 'day', false, ''), null, 'no until');
assert.equal(repeatDates('2026-01-01', '2040-01-01', 'day', false, ''), null, 'over ten years');

// week and day views: timed events placed by minutes, overlaps share the width
assert.equal(hhmm(mins('09:05')), '09:05');
const lay = layoutDay([{ start: '09:00', end: '10:00', t: 'a' }, { start: '09:30', end: '11:00', t: 'b' }, { start: '10:00', end: '10:30', t: 'c' }, { start: '12:00', t: 'd' }, { start: '13:00', end: '12:00', t: 'e' }, { start: '14:00', end: '14:05', t: 'f' }]);
const at = Object.fromEntries(lay.map((x) => [x.e.t, [x.s, x.en, x.lane, x.lanes]]));
assert.deepEqual(at.a, [540, 600, 0, 2]);
assert.deepEqual(at.b, [570, 660, 1, 2]);
assert.deepEqual(at.c, [600, 630, 0, 2], 'reuses the lane a freed');
assert.deepEqual(at.d, [720, 780, 0, 1], 'no end lasts an hour');
assert.deepEqual(at.e, [780, 840, 0, 1], 'an end before the start lasts an hour');
assert.deepEqual(at.f, [840, 860, 0, 1], 'short events stay tall enough to read');

// birthdays: stored once, shown every year from the birth year on
assert.equal(birthdayIn('2000-02-29', 2027), '2027-02-28', 'leap day outside leap years');
assert.equal(birthdayIn('2000-02-29', 2028), '2028-02-29');
const bd = new Y.Doc(), bev = bd.getMap('events');
bev.set('b1', new Y.Map(Object.entries({ title: 'Sam', date: '1996-12-30', allDay: true, kind: 'birthday' })));
bev.set('b2', new Y.Map(Object.entries({ title: 'Baby', date: '2027-01-02', allDay: true, kind: 'birthday' })));
bev.set('e1', new Y.Map(Object.entries({ title: 'Gym', date: '2026-12-30', allDay: true })));
const span = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03'];
const shown = byDate(bev, span);
assert.deepEqual(shown.get('2026-12-30').map((e) => e.title).sort(), ['Gym', 'Sam']);
assert.equal(shown.get('2027-01-02')[0].title, 'Baby', 'the birth day itself');
assert.equal(byDate(bev, ['2026-01-02']).get('2026-01-02'), undefined, 'nothing before the birth year');

// reminders: timed events from their start, all-day events and birthdays from 09:00 local time
const rd = new Y.Doc(), rev = rd.getMap('events');
rev.set('t', new Y.Map(Object.entries({ title: 'Dentist', date: '2026-12-22', allDay: false, start: '16:00', remind: 30 })));
rev.set('a', new Y.Map(Object.entries({ title: 'Trip', date: '2026-12-23', allDay: true, remind: 1440 })));
rev.set('b', new Y.Map(Object.entries({ title: 'Sam', date: '1996-12-24', allDay: true, kind: 'birthday', remind: 0 })));
rev.set('n', new Y.Map(Object.entries({ title: 'No reminder', date: '2026-12-22', allDay: true })));
const local = (d, t) => new Date(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8), +t.slice(0, 2), +t.slice(3)).getTime();
const due = reminders(rev, local('2026-12-22', '00:00'), local('2026-12-25', '00:00'));
assert.deepEqual(due.map((x) => [x.title, x.at]), [
  ['Trip', local('2026-12-22', '09:00')], ['Dentist', local('2026-12-22', '15:30')], ["Sam's birthday", local('2026-12-24', '09:00')],
]);
assert.match(due[1].body, /16:00/);
assert.equal(new Set(due.map((x) => x.key)).size, 3, 'keys tell occurrences apart');
assert.deepEqual(reminders(rev, local('2026-12-22', '15:31'), local('2026-12-22', '23:00')), [], 'outside the window');

console.log('calendar tests passed');

// typed times become 24-hour HH:MM
for (const [i, o] of [['9', '09:00'], ['930', '09:30'], ['0930', '09:30'], ['9:30', '09:30'], ['21.15', '21:15'], ['23:59', '23:59'], ['24:00', ''], ['9:60', ''], ['9pm', ''], ['', '']]) assert.equal(clock(i), o, i);
