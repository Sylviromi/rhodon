// The vault's calendar: one fixed Yjs doc ("calendar") with the events, the holiday region and
// the saved script. A month view edits events one at a time; the script adds batches of them.
import * as Y from 'yjs';
import { REGIONS, holidayName, toDate, fmt, addDays } from './holidays.js';

export const CALENDAR_ID = 'calendar';
const newId = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const MAX_DAYS = 3660;

// ---------- script ----------
// ADD EVENT "Gym" FROM 2026-12-21 FOR 4 weeks WHERE weekday AND NOT holiday TAG fitness MAIN false
// Statements end at ";" or where the next ADD starts; "--" starts a comment.

function tokenize(src) {
  const out = [], re = /(\s+)|(--[^\n]*)|(;)|"((?:[^"\\\n]|\\.)*)"|("[^\n]*)|([^\s;"]+)/gy;
  let line = 1, m;
  while ((m = re.exec(src))) {
    if (m[5]) throw { line, msg: 'this text in quotes is never closed' };
    if (m[3]) out.push({ v: ';', line });
    else if (m[4] !== undefined) out.push({ v: m[4].replace(/\\(.)/g, '$1'), str: true, line });
    else if (m[6]) out.push({ v: m[6], line });
    line += (m[0].match(/\n/g) || []).length;
  }
  return out;
}

const isWord = (t, w) => t && !t.str && t.v.toUpperCase() === w;

function parseStatement(toks) {
  let i = 0;
  const at = () => toks[Math.min(i, toks.length - 1)];
  const fail = (msg) => { throw { line: at().line, msg: toks[i] ? `${msg}, found "${toks[i].v}"` : `${msg} at the end` }; };
  const word = (w) => isWord(toks[i], w) && ++i;
  const need = (w) => word(w) || fail(`expected ${w}`);
  const take = (what) => toks[i] ? toks[i++].v : fail(`expected ${what}`);
  const date = () => {
    const s = /^\d{4}-\d{2}-\d{2}$/.test(toks[i]?.v) && toks[i].v;
    if (!s || isNaN(toDate(s)) || fmt(toDate(s)) !== s) fail('expected a date like 2026-12-21');
    i++; return s;
  };
  const bool = () => {
    const v = toks[i]?.v.toLowerCase();
    if (v !== 'true' && v !== 'false') fail('expected true or false');
    i++; return v === 'true';
  };
  need('ADD'); need('EVENT');
  if (!toks[i]?.str) fail('expected the event title in quotes');
  const s = { line: toks[0].line, title: toks[i++].v, cond: [], main: false, series: false };
  if (!s.title.trim()) { i--; fail('the title is empty'); }
  need('FROM'); s.from = date();
  if (word('TO')) {
    s.to = date();
    if (s.to < s.from) { i--; fail('TO is before FROM'); }
  } else if (word('FOR')) {
    const n = Number(toks[i]?.v);
    if (!Number.isInteger(n) || n < 1) fail('expected a whole number of days, weeks or months');
    i++;
    const unit = toks[i]?.v.toLowerCase().replace(/s$/, '');
    if (unit === 'day' || unit === 'week') s.to = addDays(s.from, (unit === 'week' ? 7 : 1) * n - 1);
    else if (unit === 'month') { const d = toDate(s.from); d.setUTCMonth(d.getUTCMonth() + n); s.to = addDays(fmt(d), -1); }
    else fail('expected days, weeks or months');
    i++;
  } else fail('expected TO or FOR');
  if ((toDate(s.to) - toDate(s.from)) / 864e5 >= MAX_DAYS) { i--; fail('the range is longer than ten years'); }
  if (word('WHERE')) {
    do {
      const not = !!word('NOT');
      const kind = toks[i]?.v.toLowerCase();
      if (!['weekday', 'weekend', 'holiday'].includes(kind) || toks[i].str) fail('expected weekday, weekend or holiday');
      i++; s.cond.push({ not, kind });
    } while (word('AND'));
  }
  while (i < toks.length) {
    if (word('TAG')) s.tag = take('a tag');
    else if (word('COLOR')) s.color = take('a color');
    else if (word('MAIN')) s.main = bool();
    else if (word('SERIES')) s.series = bool();
    else fail('expected TAG, COLOR, MAIN or SERIES');
  }
  return s;
}

/** Parse a whole script: { statements } or { errors: [{ line, msg }] }, one per broken statement. */
export function parseScript(src) {
  let toks;
  try { toks = tokenize(src); } catch (e) { return { errors: [e] }; }
  const groups = [];
  for (const t of toks) {
    if (t.v === ';' && !t.str) { groups.push([]); continue; }
    if (isWord(t, 'ADD') || !groups.length) groups.push([]);
    groups[groups.length - 1].push(t);
  }
  const statements = [], errors = [];
  for (const g of groups.filter((g) => g.length)) {
    try { statements.push(parseStatement(g)); } catch (e) { errors.push(e); }
  }
  return errors.length ? { errors } : { statements };
}

const matches = (date, cond, region) => cond.every(({ not, kind }) => {
  const day = toDate(date).getUTCDay();
  const hit = kind === 'holiday' ? !!holidayName(region, date) : (day === 0 || day === 6) === (kind === 'weekend');
  return hit !== not;
});

/** The events a script would add, or its errors; nothing is added unless every statement parses. */
export function planScript(src, region) {
  const { statements, errors } = parseScript(src);
  if (errors) return { errors };
  const events = [];
  for (const s of statements) {
    const seriesId = s.series ? newId() : undefined;
    for (let d = s.from; d <= s.to; d = addDays(d, 1)) {
      if (!matches(d, s.cond, region)) continue;
      events.push({ title: s.title, date: d, allDay: true, main: s.main, ...(s.tag && { tag: s.tag }), ...(s.color && { color: s.color }), ...(seriesId && { seriesId }) });
    }
  }
  return { events };
}

/** Write events into the doc in one transaction, so one undo takes back a whole run. */
export function addEvents(ydoc, list) {
  const events = ydoc.getMap('events');
  ydoc.transact(() => { for (const e of list) events.set(newId(), new Y.Map(Object.entries(e))); });
}

/** Dates from `from` to `until` repeating every day, weekday (Mon to Fri) or week; null when the range is unusable. */
export function repeatDates(from, until, every, skipHolidays, region) {
  if (!until || until < from || (toDate(until) - toDate(from)) / 864e5 >= MAX_DAYS) return null;
  const out = [];
  for (let d = from; d <= until; d = addDays(d, every === 'week' ? 7 : 1)) {
    const day = toDate(d).getUTCDay();
    if ((every === 'weekday' && (day === 0 || day === 6)) || (skipHolidays && holidayName(region, d))) continue;
    out.push(d);
  }
  return out;
}

// ---------- view ----------
const COLORS = ['#e5484d', '#f76b15', '#ffc53d', '#46a758', '#0090ff', '#8e4ec6'];
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const ICON = (d, size = 18) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}"><path fill="currentColor" d="${d}"/></svg>`;
const PREV = 'M15.41 7.41 14 6l-6 6 6 6 1.41-1.41L10.83 12z', NEXT = 'M10 6 8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z';
const CODE = 'M9.4 16.6 4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0 4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z';
const BELL = 'M12 22c1.1 0 2-.9 2-2h-4c0 1.1.89 2 2 2zm6-6v-5c0-3.07-1.64-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.63 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z';
const CAKE = 'M12 6c1.11 0 2-.9 2-2 0-.38-.1-.73-.29-1.03L12 0l-1.71 2.97c-.19.3-.29.65-.29 1.03 0 1.1.9 2 2 2zm4.6 9.99-1.07-1.07-1.08 1.07c-1.3 1.3-3.58 1.31-4.89 0l-1.07-1.07-1.09 1.07C6.75 16.64 5.88 17 4.96 17c-.73 0-1.4-.23-1.96-.61V21c0 .55.45 1 1 1h16c.55 0 1-.45 1-1v-4.61c-.56.38-1.23.61-1.96.61-.92 0-1.79-.36-2.44-1.01zM18 9h-5V7h-2v2H6c-1.66 0-3 1.34-3 3v1.54c0 1.08.88 1.96 1.96 1.96.52 0 1.02-.2 1.38-.57l2.14-2.13 2.13 2.13c.74.74 2.03.74 2.77 0l2.14-2.13 2.13 2.13c.37.37.86.57 1.38.57 1.08 0 1.96-.88 1.96-1.96V12C21 10.34 19.66 9 18 9z';
const EXAMPLE = 'ADD EVENT "Gym"\nFROM 2026-12-21 FOR 4 weeks\nWHERE weekday AND NOT holiday\nTAG fitness MAIN false';
const localToday = () => { const t = new Date(); return fmt(new Date(Date.UTC(t.getFullYear(), t.getMonth(), t.getDate()))); };
const time = (e) => (e.allDay ? '' : e.start || '');
// series first and in a stable order, so a series sits in the same row on neighbouring days
// shortcut: no lane allocation, overlapping series with different days can still misalign; add lanes if that shows up
const order = (a, b) => (b.main - a.main) || (!a.seriesId - !b.seriesId) || (a.seriesId || '').localeCompare(b.seriesId || '') || time(a).localeCompare(time(b)) || a.title.localeCompare(b.title);
const monthTitle = (year, month) => new Date(Date.UTC(year, month, 1)).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
// the 42 days a month grid shows, from the Monday on or before the 1st
const gridDays = (year, month) => {
  const first = new Date(Date.UTC(year, month, 1));
  const start = addDays(fmt(first), -((first.getUTCDay() + 6) % 7));
  return Array.from({ length: 42 }, (_, i) => addDays(start, i));
};
// where a birthday falls in a year: its month and day, Feb 29 on Feb 28 outside leap years
export const birthdayIn = (date, y) => { const d = `${y}${date.slice(4)}`; const t = toDate(d); return isNaN(t) || fmt(t) !== d ? `${y}-02-28` : d; };
/** Events by the date they show on among `days`; a birthday shows every year from its date on. */
export const byDate = (events, days) => {
  const out = new Map(), add = (e) => (out.has(e.date) ? out.get(e.date).push(e) : out.set(e.date, [e]));
  const years = [...new Set(days.map((d) => +d.slice(0, 4)))];
  for (const [id, m] of events.entries()) {
    const e = { id, ...m.toJSON() };
    if (e.kind !== 'birthday') { add(e); continue; }
    for (const y of years) if (y >= +e.date.slice(0, 4)) add({ ...e, date: birthdayIn(e.date, y) });
  }
  for (const l of out.values()) l.sort(order);
  return out;
};
const HOUR = 48; // px per hour in the week and day views
export const mins = (t) => +t.slice(0, 2) * 60 + +t.slice(3, 5);
/** A typed time ('9', '930', '9:30', '21.15') as 24-hour HH:MM, or '' when it is not one. */
export const clock = (s) => {
  const m = s.trim().match(/^(\d{1,2})(?:[:.h]?(\d{2}))?$/);
  return m && +m[1] < 24 && +(m[2] || 0) < 60 ? hhmm(+m[1] * 60 + +(m[2] || 0)) : '';
};
export const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const timed = (e) => !e.allDay && !!e.start;
const monday = (d) => addDays(d, -((toDate(d).getUTCDay() + 6) % 7));
const label = (d, o) => toDate(d).toLocaleDateString(undefined, { timeZone: 'UTC', ...o });

/** Place one day's timed events: minutes from midnight, and side-by-side lanes where they overlap. */
export function layoutDay(evs) {
  const items = evs.map((e) => {
    const s = mins(e.start), end = e.end ? mins(e.end) : 0;
    return { e, s, en: Math.max(end > s ? end : Math.min(s + 60, 1440), s + 20) };
  }).sort((a, b) => a.s - b.s || b.en - a.en);
  let group = [], groupEnd = -1;
  const lanes = [];
  const flush = () => { for (const it of group) it.lanes = lanes.length; group = []; lanes.length = 0; };
  for (const it of items) {
    if (it.s >= groupEnd) flush();
    const free = lanes.findIndex((end) => end <= it.s);
    it.lane = free < 0 ? lanes.length : free;
    lanes[it.lane] = it.en; group.push(it); groupEnd = Math.max(groupEnd, it.en);
  }
  flush();
  return items;
}

// ---------- reminders ----------
export const REMIND = [[0, 'At the time'], [5, '5 minutes before'], [15, '15 minutes before'], [30, '30 minutes before'], [60, '1 hour before'], [1440, '1 day before']];
const MORNING = '09:00'; // all-day events and birthdays remind from this local time
const localDay = (ms) => { const t = new Date(ms); return fmt(new Date(Date.UTC(t.getFullYear(), t.getMonth(), t.getDate()))); };

/** Reminders falling between `from` and `to` (ms since epoch), soonest first. */
export function reminders(events, from, to) {
  const days = [];
  for (let d = localDay(from); d <= addDays(localDay(to), 2); d = addDays(d, 1)) days.push(d);
  const out = [];
  for (const list of byDate(events, days).values()) for (const e of list) {
    if (typeof e.remind !== 'number') continue;
    const [y, mo, d] = e.date.split('-').map(Number), t = timed(e) ? e.start : MORNING;
    const start = new Date(y, mo - 1, d, +t.slice(0, 2), +t.slice(3, 5)).getTime(), at = start - e.remind * 60000;
    if (at < from || at > to) continue;
    const day = label(e.date, { weekday: 'short', month: 'short', day: 'numeric' });
    out.push({ key: `${e.id}@${e.date}@${e.remind}`, id: e.id, date: e.date, at, title: e.kind === 'birthday' ? `${e.title}'s birthday` : e.title, body: timed(e) ? `${day} at ${e.start}` : day });
  }
  return out.sort((a, b) => a.at - b.at);
}

const step = (year, month, go) => { month += go; return [year + Math.floor(month / 12), (month + 12) % 12]; };

/** The small month in the sidebar: a dot on days with events; picking a day opens the full calendar there. */
export function mountMiniCalendar(el, ydoc, onPick) {
  const events = ydoc.getMap('events'), settings = ydoc.getMap('settings');
  const t = localToday();
  let year = +t.slice(0, 4), month = +t.slice(5, 7) - 1;
  el.innerHTML = `<div class="mini-head"><button class="icon" data-go="-1" title="Previous month" aria-label="Previous month">${ICON(PREV, 16)}</button><button class="mini-month" title="Open the calendar"></button><button class="icon" data-go="1" title="Next month" aria-label="Next month">${ICON(NEXT, 16)}</button></div><div class="mini-grid"></div>`;
  const draw = () => {
    el.querySelector('.mini-month').textContent = monthTitle(year, month);
    const days = gridDays(year, month), evs = byDate(events, days), today = localToday(), region = settings.get('holidayRegion') || '';
    el.querySelector('.mini-grid').innerHTML = WEEKDAYS.map((w) => `<span class="mini-wd">${w[0]}</span>`).join('') + days.map((d) => {
      const first = evs.get(d)?.[0];
      return `<button class="mini-day${+d.slice(5, 7) - 1 !== month ? ' out' : ''}${d === today ? ' today' : ''}${holidayName(region, d) ? ' hol' : ''}" data-date="${d}" title="${esc(evs.get(d)?.map((e) => e.title).join(', ') || d)}">${+d.slice(8)}${first ? `<i style="background:${esc(first.color || 'var(--accent)')}"></i>` : ''}</button>`;
    }).join('');
  };
  el.querySelectorAll('[data-go]').forEach((b) => (b.onclick = () => { [year, month] = step(year, month, +b.dataset.go); draw(); }));
  el.querySelector('.mini-month').onclick = () => onPick(`${year}-${String(month + 1).padStart(2, '0')}-01`);
  el.querySelector('.mini-grid').onclick = (ev) => { const d = ev.target.closest('.mini-day'); if (d) onPick(d.dataset.date); };
  let frame;
  const onUpdate = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(draw); };
  ydoc.on('update', onUpdate);
  draw();
  return { destroy() { cancelAnimationFrame(frame); ydoc.off('update', onUpdate); el.innerHTML = ''; } };
}

/**
 * Draw the calendar into `el`. `ui` brings what lives in main.js: dialog(title, html, onMount),
 * toast(msg), files() for linking notes, openNote(id); `date` picks the month shown first.
 */
export function mountCalendar(el, ydoc, ui) {
  const events = ydoc.getMap('events'), settings = ydoc.getMap('settings'), script = ydoc.getText('script');
  const undo = new Y.UndoManager([events, settings], { captureTimeout: 0 });
  // month, week or day; which one is open is this device's choice, not synced
  let anchor = ui.date || localToday(), view = localStorage.getItem('calView') || 'month', scriptOpen = false, shown = '';
  el.innerHTML = `<div class="cal"><div class="cal-bar">
      <button class="icon" data-go="-1" title="Previous" aria-label="Previous">${ICON(PREV)}</button>
      <button class="icon" data-go="1" title="Next" aria-label="Next">${ICON(NEXT)}</button>
      <button data-go="0">Today</button><h2 class="cal-month"></h2>
      <div class="seg cal-views">${['month', 'week', 'day'].map((v) => `<button data-view="${v}">${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}</div>
      <select class="cal-region" title="Holidays"><option value="">No holidays</option>${Object.entries(REGIONS).map(([k, r]) => `<option value="${k}">${esc(r.name)}</option>`).join('')}</select>
      <button class="icon cal-bell" title="Reminders" aria-label="Reminders">${ICON(BELL)}<span class="cal-badge" hidden></span></button>
      <button class="cal-script-btn" title="Add many events with a script">${ICON(CODE, 16)}<span>Script</span></button>
    </div><div class="cal-pop" hidden></div><div class="cal-body"><div class="cal-main"></div>
    <div class="cal-script" hidden><textarea spellcheck="false" placeholder="${esc(EXAMPLE)}"></textarea><div class="cal-errs"></div>
      <div class="row"><span class="muted cal-help">ADD EVENT "title" FROM date (FOR n days|weeks|months | TO date) [WHERE [NOT] weekday|weekend|holiday AND ...] [TAG x] [COLOR x] [MAIN true] [SERIES true]</span><button class="primary cal-run">Run</button></div></div>
  </div></div>`;
  const q = (s) => el.querySelector(s);
  const area = q('textarea');
  const region = () => settings.get('holidayRegion') || '';

  const chip = (e, cls = '') => {
    const bday = e.kind === 'birthday';
    return `<div class="cal-ev${e.main ? ' main' : ''}${bday ? ' bday' : ''}${cls}" data-id="${esc(e.id)}"${e.seriesId ? ` data-series="${esc(e.seriesId)}"` : ''} title="${esc(bday ? `${e.title}'s birthday` : e.title)}"${e.color ? ` style="--ev:${esc(e.color)}"` : ''}>${bday ? ICON(CAKE, 12) : ''}${timed(e) ? `<span class="cal-time">${esc(e.start)}</span>` : ''}${esc(e.title)}</div>`;
  };

  function draw() {
    q('.cal-region').value = region();
    el.querySelectorAll('[data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === view));
    if (view === 'month') drawMonth();
    else drawTimes(view === 'week' ? Array.from({ length: 7 }, (_, i) => addDays(monday(anchor), i)) : [anchor]);
  }

  function drawMonth() {
    const year = +anchor.slice(0, 4), month = +anchor.slice(5, 7) - 1;
    q('.cal-month').textContent = monthTitle(year, month);
    const days = gridDays(year, month), all = byDate(events, days), inSeries = new Set();
    for (const l of all.values()) for (const e of l) if (e.seriesId) inSeries.add(e.seriesId + e.date);
    const today = localToday();
    const cells = days.map((d, i) => {
      const hol = holidayName(region(), d);
      return `<div class="cal-day${+d.slice(5, 7) - 1 !== month ? ' out' : ''}${d === today ? ' today' : ''}${hol ? ' hol' : ''}" data-date="${d}">
        <div class="cal-num"><button class="cal-open-day" data-day="${d}" title="Open this day">${+d.slice(8)}</button>${hol ? `<span class="cal-hol" title="${esc(hol)}">${esc(hol)}</span>` : ''}</div>
        ${(all.get(d) || []).map((e) => {
          // a series reads as one bar across neighbouring days, broken at the week's edges
          const l = e.seriesId && i % 7 && inSeries.has(e.seriesId + addDays(d, -1)), r = e.seriesId && i % 7 < 6 && inSeries.has(e.seriesId + addDays(d, 1));
          return chip(e, `${l ? ' join-l' : ''}${r ? ' join-r' : ''}`);
        }).join('')}
      </div>`;
    });
    q('.cal-main').innerHTML = `<div class="cal-grid">${WEEKDAYS.map((w) => `<div class="cal-wd">${w}</div>`).join('')}${cells.join('')}</div>`;
    shown = '';
  }

  function drawTimes(days) {
    const first = days[0], last = days[days.length - 1];
    q('.cal-month').textContent = days.length === 1
      ? label(first, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
      : `${label(first, { month: 'short', day: 'numeric' })} to ${label(last, { month: 'short', day: 'numeric', year: 'numeric' })}`;
    const all = byDate(events, days), today = localToday(), now = new Date(), nowMin = now.getHours() * 60 + now.getMinutes();
    const heads = days.map((d) => {
      const hol = holidayName(region(), d);
      return `<button class="tg-day${d === today ? ' today' : ''}" data-day="${d}" title="Open this day">${label(d, { weekday: 'short' })} <b>${+d.slice(8)}</b>${hol ? `<small>${esc(hol)}</small>` : ''}</button>`;
    }).join('');
    const allDay = days.map((d) => `<div class="tg-all" data-date="${d}">${(all.get(d) || []).filter((e) => !timed(e)).map((e) => chip(e)).join('')}</div>`).join('');
    const cols = days.map((d) => `<div class="tg-col${d === today ? ' today' : ''}" data-date="${d}">${d === today ? `<div class="tg-now" style="top:${(nowMin * HOUR) / 60}px"></div>` : ''}${layoutDay((all.get(d) || []).filter(timed)).map(({ e, s, en, lane, lanes }) =>
      `<div class="tg-ev${e.main ? ' main' : ''}" data-id="${esc(e.id)}"${e.seriesId ? ` data-series="${esc(e.seriesId)}"` : ''} title="${esc(e.title)}" style="top:${(s * HOUR) / 60}px;height:${((en - s) * HOUR) / 60}px;left:${(100 * lane) / lanes}%;width:${100 / lanes}%${e.color ? `;--ev:${esc(e.color)}` : ''}"><b>${esc(e.title)}</b><span>${esc(e.start)}${e.end ? ` to ${esc(e.end)}` : ''}</span><i class="tg-resize"></i></div>`).join('')}</div>`).join('');
    const hours = Array.from({ length: 24 }, (_, h) => `<span>${h ? hhmm(h * 60) : ''}</span>`).join('');
    // keep the scroll position across redraws of the same days; otherwise start the morning in view
    const key = view + first, top = shown === key ? q('.tg')?.scrollTop : null;
    q('.cal-main').innerHTML = `<div class="tg" style="--n:${days.length};--hour:${HOUR}px"><div class="tg-top"><div></div>${heads}<div class="tg-label">All day</div>${allDay}</div><div class="tg-body"><div class="tg-hours">${hours}</div>${cols}</div></div>`;
    q('.tg').scrollTop = top ?? HOUR * 7 - 10;
    shown = key;
  }

  // drag a timed event to move it (across days in the week view) or its bottom edge to resize; snaps to 15 minutes
  q('.cal-main').onpointerdown = (pe) => {
    const box = pe.target.closest('.tg-ev'), m = box && events.get(box.dataset.id);
    if (!m || pe.button) return;
    const id = box.dataset.id, resize = pe.target.classList.contains('tg-resize');
    const s0 = mins(m.get('start')), dur = layoutDay([{ start: m.get('start'), end: m.get('end') }])[0].en - s0;
    const col0 = box.parentElement.getBoundingClientRect();
    let s = s0, en = s0 + dur, date = m.get('date'), moved = false;
    try { box.setPointerCapture(pe.pointerId); } catch {} // a pointer that already ended has nothing to capture
    box.onpointermove = (me) => {
      if (!moved && Math.hypot(me.clientX - pe.clientX, me.clientY - pe.clientY) < 4) return;
      moved = true;
      const dm = Math.round(((me.clientY - pe.clientY) / HOUR) * 4) * 15;
      if (resize) en = Math.min(1439, Math.max(s0 + 15, s0 + dur + dm));
      else {
        s = Math.min(1439 - dur, Math.max(0, s0 + dm)); en = s + dur;
        const col = document.elementsFromPoint(me.clientX, me.clientY).find((x) => x.classList?.contains('tg-col'));
        if (col) { date = col.dataset.date; box.style.transform = `translateX(${col.getBoundingClientRect().left - col0.left}px)`; }
      }
      Object.assign(box.style, { top: `${(s * HOUR) / 60}px`, height: `${((en - s) * HOUR) / 60}px`, left: 0, width: '100%' });
      box.classList.add('dragging');
      box.querySelector('span').textContent = `${hhmm(s)} to ${hhmm(en)}`;
    };
    box.onpointerup = box.onpointercancel = (ue) => {
      box.onpointermove = box.onpointerup = box.onpointercancel = null;
      if (!moved) { if (ue.type === 'pointerup') editEvent(id); return; }
      ydoc.transact(() => { m.set('start', hhmm(s)); m.set('end', hhmm(en)); if (date !== m.get('date')) m.set('date', date); });
    };
  };

  function editEvent(id, date, preset) {
    const e = id ? events.get(id)?.toJSON() : { date, allDay: true, main: false, ...preset };
    if (!e) return;
    const files = ui.files();
    const note = files.find((f) => f.id === e.noteId);
    const members = e.seriesId ? [...events.entries()].filter(([, m]) => m.get('seriesId') === e.seriesId) : [];
    const swatch = (c) => `<button class="cal-sw${(e.color || '') === c ? ' on' : ''}" data-c="${c}" title="${c || 'No color'}" aria-label="${c || 'No color'}" style="${c ? `background:${c}` : ''}"></button>`;
    ui.dialog(id ? 'Event' : 'New event', `<div class="set-group cal-form">
      <label class="set-row"><span><b>Title</b></span><input id="ce-title" value="${esc(e.title || '')}"></label>
      <label class="set-row"><span><b>Category</b></span><select id="ce-kind"><option value="">Event</option><option value="birthday"${e.kind === 'birthday' ? ' selected' : ''}>Birthday</option></select></label>
      <label class="set-row"><span><b>Date</b><small class="ce-bday" hidden>Shown on this day every year</small></span><input id="ce-date" type="date" value="${esc(e.date)}"></label>
      <label class="set-row ce-event"><span><b>All day</b></span><input id="ce-all" type="checkbox" class="switch" ${e.allDay ? 'checked' : ''}></label>
      <div class="set-row" id="ce-times"${e.allDay ? ' hidden' : ''}><span><b>Time</b></span><input id="ce-start" class="ce-clock" inputmode="numeric" placeholder="09:00" maxlength="5" value="${esc(e.start || '')}"><input id="ce-end" class="ce-clock" inputmode="numeric" placeholder="10:00" maxlength="5" value="${esc(e.end || '')}"></div>
      <label class="set-row ce-event"><span><b>Main event</b><small>Shown first and bold on its day</small></span><input id="ce-main" type="checkbox" class="switch" ${e.main ? 'checked' : ''}></label>
      <div class="set-row"><span><b>Color</b></span><div class="cal-sws">${['', ...COLORS].map(swatch).join('')}</div></div>
      <label class="set-row"><span><b>Tag</b></span><input id="ce-tag" value="${esc(e.tag || '')}"></label>
      <label class="set-row"><span><b>Note</b><small>Link a note from the vault</small></span><input id="ce-note" list="ce-notes" value="${esc(note?.path || '')}"><datalist id="ce-notes">${files.map((f) => `<option value="${esc(f.path)}">`).join('')}</datalist></label>
      <label class="set-row"><span><b>Remind me</b><small>All-day events and birthdays from ${MORNING}</small></span><select id="ce-remind"><option value="">Never</option>${REMIND.map(([m, l]) => `<option value="${m}"${e.remind === m ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      ${id ? '' : `<label class="set-row ce-event"><span><b>Repeat</b><small>Adds a connected series</small></span><select id="ce-rep"><option value="">Does not repeat</option><option value="day">Every day</option><option value="weekday">Every weekday</option><option value="week">Every week</option></select></label>
      <label class="set-row ce-rep-opt" hidden><span><b>Until</b></span><input id="ce-until" type="date" value="${addDays(e.date, 27)}"></label>
      <label class="set-row ce-rep-opt" hidden><span><b>Skip holidays</b><small>${region() ? esc(REGIONS[region()].name) : 'Pick a holiday region in the calendar first'}</small></span><input id="ce-skip" type="checkbox" class="switch" ${region() ? 'checked' : 'disabled'}></label>`}
      ${members.length > 1 ? `<label class="set-row"><span><b>Whole series</b><small>Apply these changes to all ${members.length} events; each keeps its day</small></span><input id="ce-series" type="checkbox" class="switch"></label>` : ''}
    </div><div class="row" style="justify-content:flex-end;margin-top:12px">${members.length > 1 ? `<button id="ce-del-series">Delete series</button>` : ''}${id ? '<button id="ce-del">Delete</button>' : ''}${note ? '<button id="ce-open">Open note</button>' : ''}<button id="ce-save" class="primary">Save</button></div>`, (close) => {
      const $ = (s) => document.getElementById(s);
      let color = e.color || '';
      document.querySelectorAll('.cal-sw').forEach((b) => (b.onclick = () => { color = b.dataset.c; document.querySelectorAll('.cal-sw').forEach((x) => x.classList.toggle('on', x === b)); }));
      const bday = () => $('ce-kind').value === 'birthday';
      $('ce-all').onchange = () => { $('ce-times').hidden = bday() || $('ce-all').checked; };
      // a birthday is a whole day once a year, so times and repeats do not apply
      $('ce-kind').onchange = () => {
        document.querySelectorAll('.ce-event').forEach((x) => { x.hidden = bday(); });
        document.querySelectorAll('.ce-bday').forEach((x) => { x.hidden = !bday(); });
        if (bday() && $('ce-rep')) { $('ce-rep').value = ''; $('ce-rep').onchange(); }
        $('ce-all').onchange();
      };
      if ($('ce-rep')) $('ce-rep').onchange = () => document.querySelectorAll('.ce-rep-opt').forEach((x) => { x.hidden = !$('ce-rep').value; });
      $('ce-kind').onchange();
      document.querySelectorAll('.ce-clock').forEach((x) => (x.onchange = () => { x.value = clock(x.value) || x.value; x.classList.toggle('bad', !!x.value.trim() && !clock(x.value)); }));
      // on the phone the keyboard opening during the sheet's fade-in stutters; it opens on the first tap instead
      if (!document.body.classList.contains('mobile')) $('ce-title').focus();
      const save = () => {
        const title = $('ce-title').value.trim();
        if (!title) { $('ce-title').focus(); return; }
        if (!$('ce-date').value) { $('ce-date').focus(); return; }
        const bad = [...document.querySelectorAll('.ce-clock')].find((x) => x.value.trim() && !clock(x.value));
        if (bad && !$('ce-times').hidden) { ui.toast('Use 24-hour time, like 09:30 or 21:00', { error: true }); bad.focus(); return; }
        const path = $('ce-note').value.trim();
        const linked = path && files.find((f) => f.path === path || f.path === path + '.md');
        const kind = $('ce-kind').value, allDay = !!kind || $('ce-all').checked;
        const fields = { title, date: $('ce-date').value, kind, allDay, main: !kind && $('ce-main').checked, start: !allDay && clock($('ce-start').value), end: !allDay && clock($('ce-end').value), color, tag: $('ce-tag').value.trim(), noteId: linked?.id, remind: $('ce-remind').value === '' ? undefined : +$('ce-remind').value };
        const every = $('ce-rep')?.value;
        const dates = every ? repeatDates(fields.date, $('ce-until').value, every, $('ce-skip').checked, region()) : [fields.date];
        if (!dates) { ui.toast('Until must be after the date and within ten years', { error: true }); $('ce-until').focus(); return; }
        if (!dates.length) { ui.toast('No days in that range match', { error: true }); return; }
        // empty optional fields are removed rather than stored blank
        const write = (m, f) => { for (const [k, v] of Object.entries(f)) if (v || v === 0 || k === 'allDay' || k === 'main') m.set(k, v); else m.delete(k); };
        ydoc.transact(() => {
          if (!id) {
            const seriesId = every ? newId() : undefined;
            for (const date of dates) { const m = new Y.Map(); events.set(newId(), m); write(m, { ...fields, date, seriesId }); }
          } else if ($('ce-series')?.checked) {
            const { date, ...shared } = fields;
            for (const [, m] of members) write(m, shared);
            events.get(id)?.set('date', date);
          } else if (events.get(id)) write(events.get(id), fields);
        });
        close();
        if (dates.length > 1) ui.toast(`Added ${dates.length} events`, { action: ['Undo', () => undo.undo()] });
        if (path && !linked) ui.toast(`No note named ${path}, saved without a link`);
      };
      $('ce-save').onclick = save;
      document.querySelectorAll('.cal-form input').forEach((x) => (x.onkeydown = (k) => { if (k.key === 'Enter') save(); }));
      if ($('ce-del-series')) $('ce-del-series').onclick = () => {
        ydoc.transact(() => { for (const [k] of members) events.delete(k); });
        close(); ui.toast(`Deleted ${members.length} events`, { action: ['Undo', () => undo.undo()] });
      };
      if ($('ce-del')) $('ce-del').onclick = () => { events.delete(id); close(); ui.toast('Event deleted', { action: ['Undo', () => undo.undo()] }); };
      if ($('ce-open')) $('ce-open').onclick = () => { close(); ui.openNote(note.id); };
    });
  }

  // the textarea writes only the changed middle, so edits from another device merge
  const syncArea = () => { if (document.activeElement !== area && area.value !== script.toString()) area.value = script.toString(); };
  area.oninput = () => {
    const a = script.toString(), b = area.value;
    let s = 0; while (s < a.length && s < b.length && a[s] === b[s]) s++;
    let e = 0; while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
    ydoc.transact(() => { script.delete(s, a.length - s - e); script.insert(s, b.slice(s, b.length - e)); }, 'script');
  };
  q('.cal-run').onclick = () => {
    const { errors, events: planned } = planScript(area.value, region());
    q('.cal-errs').innerHTML = errors ? errors.map((x) => `<div class="err">Line ${x.line}: ${esc(x.msg)}</div>`).join('') : '';
    if (errors) return;
    if (!planned.length) { ui.toast('No dates matched, nothing was added'); return; }
    addEvents(ydoc, planned);
    ui.toast(`Added ${planned.length} event${planned.length === 1 ? '' : 's'}`, { action: ['Undo', () => undo.undo()] });
  };
  q('.cal-script-btn').onclick = () => {
    scriptOpen = !scriptOpen;
    q('.cal-script').hidden = !scriptOpen; q('.cal-script-btn').classList.toggle('on', scriptOpen);
    if (scriptOpen) { syncArea(); area.focus(); }
  };
  // the bell: reminders of the last day and the coming week; the badge counts the ones not seen yet
  const seenAt = () => +(localStorage.getItem('remindSeen') || 0);
  const badge = () => {
    const n = reminders(events, Math.max(seenAt(), Date.now() - 864e5), Date.now()).length;
    q('.cal-badge').hidden = !n; q('.cal-badge').textContent = n > 9 ? '9+' : n;
  };
  q('.cal-bell').onclick = () => {
    const pop = q('.cal-pop');
    if (!pop.hidden) { pop.hidden = true; return; }
    const now = Date.now(), row = (r) => `<button class="cal-rem" data-date="${r.date}"><b>${esc(r.title)}</b><small>${esc(r.body)}</small></button>`;
    const past = reminders(events, now - 864e5, now).reverse(), next = reminders(events, now + 1, now + 7 * 864e5);
    pop.innerHTML = `<div class="cal-pop-sec">Earlier</div>${past.map(row).join('') || '<p class="muted">Nothing in the last day</p>'}<div class="cal-pop-sec">Coming up</div>${next.map(row).join('') || '<p class="muted">No reminders this week. Pick one in an event under Remind me.</p>'}`;
    pop.hidden = false;
    localStorage.setItem('remindSeen', now); badge();
  };
  q('.cal-pop').onclick = (ev) => { const b = ev.target.closest('.cal-rem'); if (b) { q('.cal-pop').hidden = true; anchor = b.dataset.date; setView('day'); } };
  const ticker = setInterval(badge, 30000);
  q('.cal-region').onchange = () => settings.set('holidayRegion', q('.cal-region').value);
  // -1 back, 1 forward by the period shown, 0 today
  const go = (n) => {
    if (!n) anchor = localToday();
    else if (view === 'month') { const [y, m] = step(+anchor.slice(0, 4), +anchor.slice(5, 7) - 1, n); anchor = `${y}-${String(m + 1).padStart(2, '0')}-01`; }
    else anchor = addDays(anchor, view === 'week' ? 7 * n : n);
    draw();
  };
  el.querySelectorAll('[data-go]').forEach((b) => (b.onclick = () => go(+b.dataset.go)));
  // a sideways swipe turns the page; touch events, since scrolling cancels pointer events
  let swipe = null;
  q('.cal-main').addEventListener('touchstart', (t) => { swipe = t.touches.length === 1 && !t.target.closest('.tg-ev') ? { x: t.touches[0].clientX, y: t.touches[0].clientY } : null; }, { passive: true });
  q('.cal-main').addEventListener('touchend', (t) => {
    const s = swipe, e = t.changedTouches[0]; swipe = null;
    if (!s) return;
    const dx = e.clientX - s.x, dy = e.clientY - s.y;
    if (Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(dy)) go(dx < 0 ? 1 : -1);
  });
  const setView = (v) => { view = v; localStorage.setItem('calView', v); draw(); };
  el.querySelectorAll('[data-view]').forEach((b) => (b.onclick = () => setView(b.dataset.view)));
  q('.cal-main').onmouseover = (ev) => {
    const s = ev.target.closest('[data-series]')?.dataset.series;
    el.querySelectorAll('.cal-ev').forEach((x) => x.classList.toggle('hover', !!s && x.dataset.series === s));
  };
  q('.cal-main').onclick = (ev) => {
    const t = ev.target, open = t.closest('[data-day]'), chipEl = t.closest('.cal-ev'), cell = t.closest('.cal-day, .tg-all'), col = t.closest('.tg-col');
    if (open) { anchor = open.dataset.day; setView('day'); }
    else if (chipEl) editEvent(chipEl.dataset.id);
    else if (cell) editEvent(null, cell.dataset.date);
    else if (col && !t.closest('.tg-ev')) {
      // an empty slot starts a one-hour event at the half hour that was clicked
      const at = Math.min(1380, Math.floor(((ev.clientY - col.getBoundingClientRect().top) / HOUR) * 2) * 30);
      editEvent(null, col.dataset.date, { allDay: false, start: hhmm(at), end: hhmm(at + 60) });
    }
  };
  const onKey = (k) => {
    if (!(k.ctrlKey || k.metaKey) || ['INPUT', 'TEXTAREA', 'SELECT'].includes(k.target.tagName) || !document.getElementById('modal').hidden) return;
    if (k.key === 'z' && !k.shiftKey) { k.preventDefault(); undo.undo(); }
    else if (k.key === 'y' || (k.key.toLowerCase() === 'z' && k.shiftKey)) { k.preventDefault(); undo.redo(); }
  };
  document.addEventListener('keydown', onKey);
  let frame;
  const onUpdate = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => { draw(); syncArea(); badge(); }); };
  ydoc.on('update', onUpdate);
  draw(); badge();
  return {
    show(d) { anchor = d; draw(); },
    destroy() { clearInterval(ticker); cancelAnimationFrame(frame); ydoc.off('update', onUpdate); document.removeEventListener('keydown', onKey); undo.destroy(); el.innerHTML = ''; },
  };
}
