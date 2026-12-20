// Public holiday rules per region, so a check works offline for any year.
// A rule is a fixed date { month, day }, the nth weekday of a month { month, weekday, n }
// (weekday 0 is Sunday, a negative n counts from the end), { easter } days from Easter Sunday, or a
// { hijri: [month, day] } of the Islamic (Umm al-Qura) calendar, which can fall twice in one year.
// shortcut: no "observed" weekday shifts for holidays falling on a weekend; add a rule kind if asked.
export const REGIONS = {
  US: { name: 'United States', rules: [
    { name: "New Year's Day", month: 1, day: 1 },
    { name: 'Martin Luther King Jr. Day', month: 1, weekday: 1, n: 3 },
    { name: "Presidents' Day", month: 2, weekday: 1, n: 3 },
    { name: 'Memorial Day', month: 5, weekday: 1, n: -1 },
    { name: 'Juneteenth', month: 6, day: 19 },
    { name: 'Independence Day', month: 7, day: 4 },
    { name: 'Labor Day', month: 9, weekday: 1, n: 1 },
    { name: 'Columbus Day', month: 10, weekday: 1, n: 2 },
    { name: 'Veterans Day', month: 11, day: 11 },
    { name: 'Thanksgiving', month: 11, weekday: 4, n: 4 },
    { name: 'Christmas Day', month: 12, day: 25 },
  ] },
  GB: { name: 'United Kingdom', rules: [
    { name: "New Year's Day", month: 1, day: 1 },
    { name: 'Good Friday', easter: -2 },
    { name: 'Easter Monday', easter: 1 },
    { name: 'Early May bank holiday', month: 5, weekday: 1, n: 1 },
    { name: 'Spring bank holiday', month: 5, weekday: 1, n: -1 },
    { name: 'Summer bank holiday', month: 8, weekday: 1, n: -1 },
    { name: 'Christmas Day', month: 12, day: 25 },
    { name: 'Boxing Day', month: 12, day: 26 },
  ] },
  DE: { name: 'Germany', rules: [
    { name: 'Neujahr', month: 1, day: 1 },
    { name: 'Karfreitag', easter: -2 },
    { name: 'Ostermontag', easter: 1 },
    { name: 'Tag der Arbeit', month: 5, day: 1 },
    { name: 'Christi Himmelfahrt', easter: 39 },
    { name: 'Pfingstmontag', easter: 50 },
    { name: 'Tag der Deutschen Einheit', month: 10, day: 3 },
    { name: '1. Weihnachtstag', month: 12, day: 25 },
    { name: '2. Weihnachtstag', month: 12, day: 26 },
  ] },
  FR: { name: 'France', rules: [
    { name: "Jour de l'an", month: 1, day: 1 },
    { name: 'Lundi de Pâques', easter: 1 },
    { name: 'Fête du Travail', month: 5, day: 1 },
    { name: 'Victoire 1945', month: 5, day: 8 },
    { name: 'Ascension', easter: 39 },
    { name: 'Lundi de Pentecôte', easter: 50 },
    { name: 'Fête nationale', month: 7, day: 14 },
    { name: 'Assomption', month: 8, day: 15 },
    { name: 'Toussaint', month: 11, day: 1 },
    { name: 'Armistice', month: 11, day: 11 },
    { name: 'Noël', month: 12, day: 25 },
  ] },
  NL: { name: 'Netherlands', rules: [
    { name: 'Nieuwjaarsdag', month: 1, day: 1 },
    { name: 'Goede Vrijdag', easter: -2 },
    { name: 'Eerste Paasdag', easter: 0 },
    { name: 'Tweede Paasdag', easter: 1 },
    { name: 'Koningsdag', month: 4, day: 27 },
    { name: 'Hemelvaartsdag', easter: 39 },
    { name: 'Eerste Pinksterdag', easter: 49 },
    { name: 'Tweede Pinksterdag', easter: 50 },
    { name: 'Eerste Kerstdag', month: 12, day: 25 },
    { name: 'Tweede Kerstdag', month: 12, day: 26 },
  ] },
  TR: { name: 'Türkiye', rules: [
    { name: 'Yılbaşı', month: 1, day: 1 },
    { name: 'Ulusal Egemenlik ve Çocuk Bayramı', month: 4, day: 23 },
    { name: 'Emek ve Dayanışma Günü', month: 5, day: 1 },
    { name: "Atatürk'ü Anma, Gençlik ve Spor Bayramı", month: 5, day: 19 },
    { name: 'Demokrasi ve Milli Birlik Günü', month: 7, day: 15 },
    { name: 'Zafer Bayramı', month: 8, day: 30 },
    { name: 'Cumhuriyet Bayramı', month: 10, day: 29 },
    ...[1, 2, 3].map((d) => ({ name: `Ramazan Bayramı ${d}. gün`, hijri: [10, d] })),
    ...[1, 2, 3, 4].map((d) => ({ name: `Kurban Bayramı ${d}. gün`, hijri: [12, 9 + d] })),
  ] },
};

// dates are "YYYY-MM-DD" strings, handled as UTC so time zones never shift a day
export const toDate = (s) => new Date(s + 'T00:00:00Z');
export const fmt = (d) => d.toISOString().slice(0, 10);
export const addDays = (s, n) => { const d = toDate(s); d.setUTCDate(d.getUTCDate() + n); return fmt(d); };

// Easter Sunday by the Anonymous Gregorian algorithm
export function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return fmt(new Date(Date.UTC(y, month - 1, day)));
}

// "month-day" of the Islamic calendar -> the dates in year y that fall on it
const hijriCache = new Map();
function hijriDays(y) {
  if (!hijriCache.has(y)) {
    const f = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', { timeZone: 'UTC', month: 'numeric', day: 'numeric' }), days = new Map();
    for (let d = new Date(Date.UTC(y, 0, 1)); d.getUTCFullYear() === y; d.setUTCDate(d.getUTCDate() + 1)) {
      const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value])), k = `${+p.month}-${+p.day}`;
      days.set(k, [...(days.get(k) || []), fmt(d)]);
    }
    hijriCache.set(y, days);
  }
  return hijriCache.get(y);
}

function ruleDates(r, y) {
  if (r.hijri) return hijriDays(y).get(r.hijri.join('-')) || [];
  return [ruleDate(r, y)];
}

function ruleDate(r, y) {
  if (r.easter !== undefined) return addDays(easter(y), r.easter);
  if (r.day) return fmt(new Date(Date.UTC(y, r.month - 1, r.day)));
  if (r.n > 0) {
    const first = new Date(Date.UTC(y, r.month - 1, 1)).getUTCDay();
    return fmt(new Date(Date.UTC(y, r.month - 1, 1 + ((r.weekday - first + 7) % 7) + 7 * (r.n - 1))));
  }
  const last = new Date(Date.UTC(y, r.month, 0));
  return fmt(new Date(Date.UTC(y, r.month - 1, last.getUTCDate() - ((last.getUTCDay() - r.weekday + 7) % 7) + 7 * (r.n + 1))));
}

const cache = new Map();
// date string -> holiday name, for one region and year
export function holidays(region, y) {
  const key = region + y;
  if (!cache.has(key)) cache.set(key, new Map((REGIONS[region]?.rules || []).flatMap((r) => ruleDates(r, y).map((d) => [d, r.name]))));
  return cache.get(key);
}
export const holidayName = (region, date) => holidays(region, +date.slice(0, 4)).get(date);
