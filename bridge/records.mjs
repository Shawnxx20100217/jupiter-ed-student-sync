import { createHash } from 'node:crypto';
import deadlineEvidence from '../src/deadline-evidence.cjs';

import { SOURCE, CALENDAR, DAY } from './markers.mjs';
export { SOURCE, CALENDAR, CATALOG, DAY, parseSection, section } from './markers.mjs';
export function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

const keyOf = (course, assignmentId) => JSON.stringify([course, String(assignmentId)]);
function deadlines(state) {
  const evidence = state.source_snapshot.deadline_evidence;
  const rows = new Map();
  if (!evidence) return rows;
  if (evidence.schema !== 'jupiter-deadline-evidence.v1' || evidence.scope_hash !== state.scope_hash ||
      evidence.timezone !== state.timezone || evidence.observed_at !== state.last_success_at ||
      !Array.isArray(evidence.records)) throw Error('school_deadline_scope_invalid');
  for (const r of evidence.records) {
    const key = keyOf(r.course, r.jupiter_assignment_id);
    if (rows.has(key)) throw Error('school_deadline_identity_duplicate');
    if (r.identity_evidence?.method !== 'exact_course_dom_container_and_numeric_handler' ||
        r.origin !== 'todo' || !/^\d+$/.test(r.jupiter_assignment_id)) continue;
    const result = deadlineEvidence.assessFresh(r, state.timezone);
    if (result.conflict || !result.day?.year) continue;
    rows.set(key, {date: result.day.date, time: result.day.time, precision: result.day.precision,
      provenance: {origin: r.origin, identity_verified: true, course: r.course,
        jupiter_assignment_id: r.jupiter_assignment_id, precision: result.day.precision,
        year_evidence: {raw: result.day.date}}});
  }
  return rows;
}

const scalar = value => ['string', 'number', 'boolean'].includes(typeof value) ? value : null;
function assignment(task, scopeHash, dates) {
  const {identity, raw, observed} = task;
  const present = task.presence === 'present';
  const due = present && dates.get(keyOf(identity.course, identity.jupiter_assignment_id));
  const minimal = {};
  for (const k of ['score','score_raw','graded','submission_status','status_raw',
                    'instructions_raw','requirements_raw','description_raw']) {
    if (scalar(raw[k]) !== null) minimal[k] = raw[k];
  }
  const record = {id: task.id, mirror_scope: scopeHash, kind: 'assignment',
    course: identity.course, title: observed.title, category: observed.category,
    source_assignment_id: identity.jupiter_assignment_id,
    present_in_latest_complete_scan: present, presence_status: task.presence,
    source_evidence_scope: 'assignment_facts_only', due_date: due?.date || null,
    due_at: due?.time || null, due_precision: due?.precision || 'unknown',
    source_evidence: {identity, deadline_provenance: due?.provenance || null,
      cloud_observation: {course: identity.course, title: observed.title,
        jupiter_assignment_id: identity.jupiter_assignment_id, category: observed.category,
        status: observed.status, grading: {score_text:observed.grading?.score_text ?? null}, raw_assignment: minimal}}};
  return record;
}

export function projection(state, now = Date.now()) {
  const age = now - Date.parse(state?.last_success_at);
  if (!Number.isFinite(age) || age < 0 || age > DAY || state.coverage?.complete !== true ||
      !Number.isSafeInteger(state.sequence) || state.sequence < 1) throw Error('school_snapshot_missing_or_stale');
  const dates = deadlines(state);
  const sources = state.tasks.map(task => {
    const record = assignment(task, state.scope_hash, dates);
    return {schema: SOURCE, key: record.id, title: record.course+' · '+record.title, record};
  });
  const summary = state.calendar_date_summaries;
  const current = ['read','partial'].includes(state.calendar_collection_status?.status) &&
      summary?.last_observed_at === state.last_success_at;
  const days = (summary?.records ?? []).map(day => {
    const stale = !current || day.stale || day.fetched_at !== state.last_success_at;
    const record = {schema: CALENDAR, mirror_scope: state.scope_hash, date: day.observed.date,
      timezone: state.timezone, stale, items: stale ? [] : day.observed.items.map(item => ({
        title: item.title, course: item.course, display_text: item.display_text}))};
    return {schema: CALENDAR, key: record.date, title: record.date+' · 校历', record};
  });
  return {scopeHash: state.scope_hash, sequence: state.sequence, observedAt: state.last_success_at, sources, days};
}
