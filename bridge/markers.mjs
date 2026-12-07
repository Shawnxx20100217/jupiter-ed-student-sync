export const SOURCE = 'jupiter-source.v1';
export const CALENDAR = 'jupiter-calendar-day-source.v1';
export const CATALOG = 'student-sync-catalog.v1';
export const DAY = 86400000;

// Source text can contain the delimiter itself. Escape it inside the JSON string.
export function section(schema, value) {
  const json = JSON.stringify(value).replaceAll('---', '\\u002d\\u002d\\u002d');
  return `--- ${schema} ---\n${json}\n--- /${schema} ---`;
}

export function parseSection(content, schema) {
  const begin = `--- ${schema} ---`, end = `--- /${schema} ---`;
  if (typeof content !== 'string' || !content.includes(begin)) return null;
  const i = content.indexOf(begin), j = content.indexOf(end);
  if (j <= i || content.indexOf(begin, i + 1) >= 0 || content.indexOf(end, j + 1) >= 0)
    throw Error('mirror_marker_invalid');
  const value = JSON.parse(content.slice(i + begin.length, j));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('mirror_marker_invalid');
  return value;
}
