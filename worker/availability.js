const TZ = "America/Chicago";
const DAY = 86400000;

export async function onRequestGet({ request, env, waitUntil }) {
  const url = new URL(request.url);
  const start = url.searchParams.get("start");
  const days = Math.min(Math.max(parseInt(url.searchParams.get("days") || "7", 10) || 7, 1), 42);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start || "")) return json({ error: "bad start" }, 400);

  const feeds = (env.CAL_FEEDS || env.CAL_FEED || "").split(/[\s,]+/).filter(Boolean);
  if (!feeds.length) return json({ configured: false, busy: [] });

  const cache = caches.default;
  const key = new Request(`${url.origin}/api/availability?start=${start}&days=${days}`);
  const hit = await cache.match(key);
  if (hit) return hit;

  const [y, m, d] = start.split("-").map(Number);
  const from = zonedToUtc(y, m, d, 0, 0, 0, TZ);
  const to = zonedToUtc(y, m, d + days, 0, 0, 0, TZ);

  let busy = [];
  let failed = 0;
  const problems = [];
  await Promise.all(feeds.map(async (f, i) => {
    try {
      const r = await fetch(f.replace(/^webcal:/, "https:"), { cf: { cacheTtl: 300 } });
      if (!r.ok) throw new Error(r.status);
      busy.push(...busyFromIcs(await r.text(), from, to));
    } catch (e) {
      failed++;
      problems.push({ feed: i + 1, host: (() => { try { return new URL(f.replace(/^webcal:/, "https:")).host; } catch { return "bad link"; } })(), error: String(e.message || e).slice(0, 60) });
    }
  }));

  const res = json({ configured: true, partial: failed > 0, feeds: feeds.length, problems, busy: mergeByType(busy) });
  res.headers.set("Cache-Control", "public, max-age=300");
  if (!failed) waitUntil(cache.put(key, res.clone()));
  return res;
}

function json(o, status = 200) {
  return new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
}

export function mergeByType(list) {
  const groups = {};
  for (const [s, e, t] of list) (groups[t] = groups[t] || []).push([s, e]);
  const out = [];
  for (const t in groups) for (const [s, e] of merge(groups[t])) out.push([s, e, t]);
  return out.sort((a, b) => a[0] - b[0]);
}

export function classify(summary, allDay, len) {
  const t = summary || "";
  if (/house ?sit|overnight|boarding|sleepover/i.test(t)) return "o";
  if (/drop[- ]?in|drop by|check[- ]?in visit|visit/i.test(t)) return "d";
  if (/walk/i.test(t)) return "w";
  if (allDay) return "u";
  if (len > 12 * 3600000) return "o";
  return "x";
}

export function merge(list) {
  const a = list.filter(([s, e]) => e > s).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [s, e] of a) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

export function busyFromIcs(text, from, to) {
  const lines = text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const events = [];
  let cur = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") { cur = { exdates: [] }; continue; }
    if (line === "END:VEVENT") { if (cur) events.push(cur); cur = null; continue; }
    if (!cur) continue;
    const i = line.indexOf(":");
    if (i < 0) continue;
    const head = line.slice(0, i), value = line.slice(i + 1);
    const [name, ...params] = head.split(";");
    const p = Object.fromEntries(params.map(x => x.split("=")));
    if (name === "DTSTART") cur.start = parseDate(value, p);
    else if (name === "DTEND") cur.end = parseDate(value, p);
    else if (name === "DURATION") cur.duration = value;
    else if (name === "RRULE") cur.rrule = Object.fromEntries(value.split(";").map(x => x.split("=")));
    else if (name === "EXDATE") value.split(",").forEach(v => cur.exdates.push(parseDate(v, p)));
    else if (name === "RECURRENCE-ID") cur.recurrenceId = parseDate(value, p);
    else if (name === "UID") cur.uid = value;
    else if (name === "STATUS") cur.status = value;
    else if (name === "SUMMARY") cur.summary = value.replace(/\\([,;\\])/g, "$1");
    else if (name === "TRANSP") cur.transp = value;
    else if (name === "DESCRIPTION") cur.description = value.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
  }

  const overrides = new Map();
  for (const ev of events) {
    if (ev.recurrenceId && ev.uid) {
      if (!overrides.has(ev.uid)) overrides.set(ev.uid, new Set());
      overrides.get(ev.uid).add(toUtc(ev.recurrenceId));
    }
  }

  const out = [];
  for (const ev of events) {
    if (!ev.start || ev.status === "CANCELLED" || ev.transp === "TRANSPARENT") continue;
    if (ev.start.allDay) applyRoverTimes(ev);
    const len = eventLength(ev);
    const skip = new Set(ev.exdates.map(toUtc));
    for (const o of overrides.get(ev.uid) && !ev.recurrenceId ? overrides.get(ev.uid) : []) skip.add(o);
    for (const occ of occurrences(ev, to)) {
      const s = toUtc(occ);
      if (skip.has(s)) continue;
      const e = occ.allDay ? toUtc(addDays(occ, Math.round(len / DAY))) : s + len;
      const type = classify(ev.summary, occ.allDay, e - s);
      const parts = !occ.allDay && type === "o" && e - s > 12 * 3600000 ? nightsOnly(s, e) : [[s, e]];
      for (const [a, b] of parts) if (b > from && a < to) out.push([Math.max(a, from), Math.min(b, to), type]);
    }
  }
  return out;
}

export function nightsOnly(s, e, eveningHour = 18, morningHour = 9) {
  const out = [];
  const p = localParts(s - DAY);
  for (let i = 0; i < 400; i++) {
    const n0 = zonedToUtc(p.y, p.m, p.d + i, eveningHour, 0, 0, TZ);
    const n1 = zonedToUtc(p.y, p.m, p.d + i + 1, morningHour, 0, 0, TZ);
    if (n0 >= e) break;
    const a = Math.max(s, n0), b = Math.min(e, n1);
    if (b > a) out.push([a, b]);
  }
  return out;
}

function localParts(ts) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
  const q = Object.fromEntries(f.formatToParts(new Date(ts)).map(x => [x.type, x.value]));
  return { y: +q.year, m: +q.month, d: +q.day };
}

function applyRoverTimes(ev) {
  const t = ev.description || "";
  const a = t.match(/Starts \w+, (\w+) (\d+) from (\d+):(\d+) (AM|PM)/);
  const b = t.match(/Ends \w+, (\w+) (\d+) from (\d+):(\d+) (AM|PM)/);
  if (!a || !b) return;
  const pick = (mm, base) => {
    const mon = MONTHS.indexOf(mm[1].slice(0, 3).toLowerCase()) + 1;
    if (!mon) return null;
    let year = base.y;
    if (mon < base.m - 6) year++;
    let h = +mm[3] % 12;
    if (mm[5] === "PM") h += 12;
    return { y: year, m: mon, d: +mm[2], h, mi: +mm[4], s: 0, tz: TZ, allDay: false };
  };
  const s = pick(a, ev.start);
  const e = pick(b, ev.start);
  if (!s || !e) return;
  ev.start = s;
  ev.end = e;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function parseDate(v, p) {
  if (p.VALUE === "DATE" || /^\d{8}$/.test(v)) {
    return { y: +v.slice(0, 4), m: +v.slice(4, 6), d: +v.slice(6, 8), h: 0, mi: 0, s: 0, tz: TZ, allDay: true };
  }
  const m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!m) return null;
  return { y: +m[1], m: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +m[6], tz: m[7] ? "UTC" : (p.TZID || TZ), allDay: false };
}

function toUtc(t) {
  if (!t) return NaN;
  return t.tz === "UTC" ? Date.UTC(t.y, t.m - 1, t.d, t.h, t.mi, t.s) : zonedToUtc(t.y, t.m, t.d, t.h, t.mi, t.s, t.tz);
}

function eventLength(ev) {
  if (ev.end) return toUtc(ev.end) - toUtc(ev.start);
  if (ev.duration) {
    const m = ev.duration.match(/P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?/) || [];
    return (((+m[1] || 0) * 7 + (+m[2] || 0)) * 24 * 3600 + (+m[3] || 0) * 3600 + (+m[4] || 0) * 60 + (+m[5] || 0)) * 1000;
  }
  return ev.start.allDay ? DAY : 0;
}

function addDays(t, n) {
  const x = new Date(Date.UTC(t.y, t.m - 1, t.d + n));
  return { ...t, y: x.getUTCFullYear(), m: x.getUTCMonth() + 1, d: x.getUTCDate() };
}

const WD = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

function* occurrences(ev, to) {
  const st = ev.start;
  if (!ev.rrule) { yield st; return; }
  const r = ev.rrule;
  const freq = r.FREQ;
  const interval = +r.INTERVAL || 1;
  const count = r.COUNT ? +r.COUNT : Infinity;
  const until = r.UNTIL ? toUtc(parseDate(r.UNTIL, {})) : Infinity;
  const byday = r.BYDAY ? r.BYDAY.split(",").map(x => WD.indexOf(x.slice(-2))) : null;
  const wdOf = t => new Date(Date.UTC(t.y, t.m - 1, t.d)).getUTCDay();
  let n = 0;
  const ok = t => {
    const u = toUtc(t);
    if (u > until || n >= count) return false;
    return true;
  };
  if (freq === "WEEKLY" && byday) {
    const weekStart = addDays(st, -wdOf(st));
    for (let w = 0; w < 5000; w++) {
      const base = addDays(weekStart, w * 7 * interval);
      for (const wd of [...byday].sort((a, b) => a - b)) {
        const t = addDays(base, wd);
        if (toUtc(t) < toUtc(st)) continue;
        if (!ok(t)) return;
        if (toUtc(t) >= to) return;
        n++;
        yield t;
      }
    }
    return;
  }
  for (let i = 0; i < 20000; i++) {
    let t;
    if (freq === "DAILY") t = addDays(st, i * interval);
    else if (freq === "WEEKLY") t = addDays(st, i * 7 * interval);
    else if (freq === "MONTHLY") {
      const x = new Date(Date.UTC(st.y, st.m - 1 + i * interval, 1));
      t = { ...st, y: x.getUTCFullYear(), m: x.getUTCMonth() + 1 };
      if (new Date(Date.UTC(t.y, t.m - 1, t.d)).getUTCMonth() !== t.m - 1) continue;
    } else if (freq === "YEARLY") t = { ...st, y: st.y + i * interval };
    else { yield st; return; }
    if (byday && freq === "DAILY" && !byday.includes(wdOf(t))) continue;
    if (!ok(t)) return;
    if (toUtc(t) >= to) return;
    n++;
    yield t;
  }
}

export function zonedToUtc(y, m, d, h, mi, s, tz) {
  const guess = Date.UTC(y, m - 1, d, h, mi, s);
  let off = offset(guess, tz);
  let u = guess - off;
  const off2 = offset(u, tz);
  if (off2 !== off) u = guess - off2;
  return u;
}

const fmts = {};
function offset(ts, tz) {
  const f = fmts[tz] || (fmts[tz] = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }));
  const p = Object.fromEntries(f.formatToParts(new Date(ts)).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ts / 1000) * 1000;
}
