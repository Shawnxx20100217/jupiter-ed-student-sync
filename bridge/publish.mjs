import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { SOURCE, CALENDAR, CATALOG, parseSection, section, digest } from './records.mjs';
import { checkProtected } from './ticktick.mjs';

function mirrorIndex(tasks, schema, scope) {
  const result = new Map();
  for (const t of tasks) {
    const row = parseSection(t.content, schema);
    if (!row) continue;
    if (row.mirror_scope !== scope || t.status !== 0) throw Error('mirror_task_scope_or_status');
    const key = schema === SOURCE ? row.id : row.date;
    if (!key || result.has(key)) throw Error('mirror_duplicate_identity');
    result.set(key, {row, task:t});
  }
  return result;
}
function header(tasks) {
  const headers = tasks.filter(t=>parseSection(t.content,CATALOG));
  if (headers.length > 1) throw Error('duplicate_sync_catalog');
  return headers[0] ?? null;
}
const titleFor = '学习规划同步状态';
async function writeVerified(net, projectId, before, content, title) {
  let patch = {content, title};
  if (before) {
    const fresh = await net.get(projectId, before.id);
    if (fresh.status !== 0 || fresh.content !== before.content || fresh.title !== before.title)
      throw Error('mirror_changed_before_update');
    before = fresh;
  }
  let id;
  try {
    id = await net.save(projectId, before?.id ?? null, patch);
  } catch (error) {
    if (!before && [400,401,403,404,422,429].includes(error.httpStatus)) error.definitelyDeclined = true;
    throw error;
  }
  const read = await net.get(projectId,id);
  if (read.status !== 0 || read.title !== title || read.content !== content)
    throw Error('mirror_readback_mismatch');
  if (before) checkProtected(before,read,['title','content']);
  return read;
}

// Own one delimited block. Leave student-added notes and customized titles in place.
function updateText(task, schema, record) {
  const old = task?.content || '';
  const marker = section(schema,record);
  if (!task) return marker;
  const begin = old.indexOf('--- '+schema+' ---');
  const endMark = '--- /'+schema+' ---', end = old.indexOf(endMark);
  if (begin < 0 || end < begin) throw Error('mirror_marker_missing');
  return old.slice(0,begin)+marker+old.slice(end+endMark.length);
}

export async function publishMirror(net, projects, plan, {journal, stopAt = Infinity} = {}) {
  const sourceProject = projects.source, calProject = projects.calendar;
  const [school, calendar] = await Promise.all([net.list(sourceProject),net.list(calProject)]);
  const catalogTask = header(school);
  let current = catalogTask && parseSection(catalogTask.content,CATALOG);
  if (current && (current.scopeHash !== plan.scopeHash || plan.sequence < current.sequence ||
                  !['ready','publishing'].includes(current.state))) throw Error('catalog_scope_or_sequence');
  const sources = mirrorIndex(school,SOURCE,plan.scopeHash);
  const days = mirrorIndex(calendar,CALENDAR,plan.scopeHash);
  if (!current && (sources.size || days.size)) throw Error('catalog_lost');
  if (current && (sources.size < (current.minSources ?? current.sources) || days.size < (current.minDays ?? current.calendarDays)))
    throw Error('managed_mirror_missing');
  // If a previous create lost its response, use its stable scoped marker to recover.
  // Do not repeat an ambiguous POST after a timeout or restart.
  if (current?.pending) {
    const pending = current.pending;
    const index = pending.schema === SOURCE ? sources : days;
    if (![...index.keys()].some(key=>digest(key) === pending.keyHash) && !(await journal?.rejected(pending.nonce)))
      throw Error('unconfirmed_mirror_create');
  }
  // Source history is retained by Student Sync. A changed scope requires a fresh dedicated setup.
  const desiredKeys = new Set(plan.sources.map(r=>r.key));
  if ([...sources.keys()].some(key=>!desiredKeys.has(key))) throw Error('source_history_missing');
  const desiredDays = new Map(plan.days.map(r=>[r.key,r]));
  for (const [key,{row,task}] of days) {
    if (!desiredDays.has(key)) desiredDays.set(key,{key,schema:CALENDAR,title:task.title,record:{...row, stale:true, items:[]}});
  }
  const expected = [...plan.sources,...desiredDays.values()];
  if (desiredKeys.size !== plan.sources.length || new Set(plan.days.map(r=>r.key)).size !== plan.days.length)
    throw Error('snapshot_has_duplicate_keys');
  const catalog = {schema:CATALOG,scopeHash:plan.scopeHash,sequence:plan.sequence,
    observedAt:plan.observedAt,sources:plan.sources.length,calendarDays:desiredDays.size};
  const work = expected.filter(r => !isDeepStrictEqual((r.schema===SOURCE ? sources : days).get(r.key)?.row,r.record));
  if (!work.length && current?.state === 'ready' && isDeepStrictEqual(current,{...catalog,state:'ready'}))
    return {changed:0,sources:sources.size,calendarDays:days.size,ready:true};
  let h = catalogTask;
  async function mark(data) {
    h = await writeVerified(net,sourceProject,h,updateText(h,CATALOG,data),h?.title ?? titleFor);
    current = data;
  }
  const staged = {...catalog,state:'publishing',minSources:sources.size,minDays:days.size};
  const bootstrapNonce=!h && journal?.claimBootstrap
    ? await journal.claimBootstrap(digest(JSON.stringify([plan.scopeHash,sourceProject,calProject]))) : null;
  try { await mark(staged); }
  catch(error) {
    if (bootstrapNonce && error.definitelyDeclined) await journal.store(bootstrapNonce);
    throw error;
  }
  let changed=0;
  for (const r of work) {
    if (Date.now() >= stopAt) return {ready:false,changed,sources:sources.size,calendarDays:days.size};
    const source = r.schema === SOURCE, index = source ? sources : days;
    const old = index.get(r.key)?.task;
    const ttl = old?.title ?? r.title;
    if (!old) {
      const nonce=randomUUID();
      try { await mark({...staged,pending:{schema:r.schema,keyHash:digest(r.key),nonce}}); }
      catch (error) {
        // Even if the reservation reached TickTick, the actual row create hasn't been attempted.
        await journal?.store(nonce);
        throw error;
      }
    }
    try {
      const result = await writeVerified(net,source ? sourceProject : calProject,old,updateText(old,r.schema,r.record),ttl);
      index.set(r.key,{row:r.record,task:result});
      changed++;
    } catch (error) {
      // The remote definitively rejected the create. Release just this intent when possible.
      if (!old && error.definitelyDeclined) {
        const nonce = current.pending.nonce;
        try { await mark(staged); } catch { await journal?.store(nonce); }
      }
      throw error;
    }
  }
  // Verify the complete visible collection, including rows not modified in this cycle.
  const [actualSchool,actualCalendar] = await Promise.all([net.list(sourceProject),net.list(calProject)]);
  const verifiedSource = mirrorIndex(actualSchool,SOURCE,plan.scopeHash), verifiedDays = mirrorIndex(actualCalendar,CALENDAR,plan.scopeHash);
  if (verifiedSource.size !== catalog.sources || verifiedDays.size !== catalog.calendarDays ||
      expected.some(r=>!isDeepStrictEqual((r.schema===SOURCE ? verifiedSource : verifiedDays).get(r.key)?.row,r.record)))
    throw Error('mirror_collection_readback_failed');
  await mark({...catalog,state:'ready'});
  return {changed:work.length,sources:sources.size,calendarDays:days.size,ready:true};
}
