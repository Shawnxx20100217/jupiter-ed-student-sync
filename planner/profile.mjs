// The installer supplies the account-specific settings. Never discover lists by display name here.
const domains = ['school', 'source', 'calendar', 'feedback', 'sat', 'toefl'];
export function studentProfile(raw) {
  let p = raw;
  if (typeof p === 'string') {
    try { p = JSON.parse(p); } catch { throw Error('student_profile_invalid'); }
  }
  const invalid = () => { throw Error('student_profile_invalid'); };
  if (!p || typeof p !== 'object' || !p.projects || Array.isArray(p.projects)) invalid();
  const projects = {};
  for (const key of domains) {
    const value = p.projects[key];
    if (value == null && ['sat', 'toefl'].includes(key)) continue;
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) invalid();
    projects[key] = value;
  }
  if (new Set(Object.values(projects)).size !== Object.keys(projects).length) invalid();
  if (typeof p.timezone !== 'string' || !p.timezone.length) invalid();
  try { new Intl.DateTimeFormat('en', {timeZone:p.timezone}).format(0); } catch { invalid(); }
  if (!Array.isArray(p.dailyMinutes) || p.dailyMinutes.length !== 7 ||
      !p.dailyMinutes.every(n => Number.isInteger(n) && n >= 0 && n <= 1440)) invalid();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(p.dayEnd) || typeof (p.timetable ?? '') !== 'string' ||
      (p.timetable ?? '').length > 1200) invalid();
  const start = p.toeflStartSet ?? 1, completed = p.toeflCompleted ?? [], order = p.toeflSectionOrder ?? ['R','L','S','W'];
  if (!Number.isInteger(start) || start < 1 || start > 200 ||
      !Array.isArray(completed) || completed.length > 800 || !completed.every(s => typeof s === 'string' &&
        /^[1-9]\d{0,2}:[RLSW]$/.test(s) && Number(s.split(':')[0]) <= 200) ||
      !Array.isArray(order) || [...order].sort().join(',') !== 'L,R,S,W') invalid();
  return {projects, timezone:p.timezone, dailyMinutes:[...p.dailyMinutes], dayEnd:p.dayEnd,
    timetable:p.timetable ?? '', toeflStartSet:start,toeflCompleted:[...completed],toeflSectionOrder:[...order]};
}

const formatters = new Map();
function localParts(instant, timeZone) {
  if (!formatters.has(timeZone)) formatters.set(timeZone, new Intl.DateTimeFormat('en-US', {
    timeZone, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23'
  }));
  return Object.fromEntries(formatters.get(timeZone).formatToParts(instant).map(p => [p.type,p.value]));
}

export function dayOf(value, zone) {
  if (value == null) return null;
  const time = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const {year,month,day} = localParts(time,zone);
  return year+'-'+month+'-'+day;
}

export function clockOf(time,zone) {
  const {hour,minute} = localParts(time,zone);
  return hour+':'+minute;
}

// Resolve the offset for each actual date (including summer time). If midnight does
// not exist at a DST boundary, never guess the date of a written all-day task.
export function midnight(date, zone) {
  let guess = Date.parse(date+'T00:00:00Z');
  const utc = guess;
  for (let i = 0; i < 4; i++) {
    const {year,month,day,hour,minute} = localParts(guess,zone);
    const observed = Date.UTC(Number(year),Number(month)-1,Number(day),Number(hour),Number(minute));
    if (observed === utc) {
      const offset = (utc-guess)/60000;
      const nn = n => String(n).padStart(2,'0');
      return date+'T00:00:00'+(offset < 0 ? '-' : '+')+nn(Math.floor(Math.abs(offset)/60))+':'+nn(Math.abs(offset)%60);
    }
    guess += utc-observed;
  }
  throw Error('timezone_midnight_unavailable');
}
