import { CATALOG, SOURCE, parseSection } from './markers.mjs';
import { checkProtected, validId, ticktick } from './ticktick.mjs';

import { dayOf, midnight } from '../planner/profile.mjs';
import { confirmedRollover, prepareRollover, recordRollover } from '../planner/writer.mjs';

import { schoolIdentity } from '../planner/inputs.mjs';

// Only the planner's dated, all-day execution blocks qualify. Preserve the school deadline in source.
export function rolloverPatch(task, domain, today, zone, sources, holds) {
  const marker = parseSection(task.content,'cloud-ai-plan.v1');
  if (task.status !== 0 || !marker || marker.domain !== domain || !validId(marker.sourceId) || !marker.writeId ||
      (domain === 'school' ? !/^part-[1-8]$/.test(marker.stage) : marker.stage !== 'work') ||
      task.isAllDay !== true || task.timeZone !== zone || task.repeatFlag || task.isFloating ||
      task.startDateLocal || task.dueDateLocal || !task.startDate || !task.dueDate ||
      Date.parse(task.startDate) !== Date.parse(task.dueDate)) return null;
  const prev = dayOf(task.dueDate,zone);
  if (!prev || prev >= today || holds.has(marker.sourceId)) return null;
  if (domain === 'school') {
    const src = sources.get(marker.sourceId);
    const identity=schoolIdentity(src);
    if (!identity || !src.present_in_latest_complete_scan || identity.settled) return null;
    if (identity.titleKey && [...sources.values()].some(other=>{
      const comparison=schoolIdentity(other);
      return comparison && comparison.assignment !== identity.assignment &&
        comparison.titleKey === identity.titleKey && (comparison.settled ||
          (identity.date && comparison.date && identity.date!==comparison.date));
    })) return null;
  }
  if (Date.parse(task.dueDate) !== Date.parse(midnight(prev,zone))) return null;
  const desired = midnight(today,zone);
  return {startDate:desired,dueDate:desired};
}

// Invoked only inside the Worker's per-student serialized planning cycle, after any
// journaled decision has been recovered. Use the snapshot it has just verified.
export async function rollLoadedExecution({token,profile,loaded,storage,now=Date.now(),fetchImpl=fetch}) {
  const {projects,timezone} = profile;
  const today = dayOf(now instanceof Date ? now.getTime() : now,timezone), sourceMap = new Map();
  const {snapshot,feedbackProject} = loaded;
  const src = snapshot.projects.source.tasks;
  const headers = src.map(t=>parseSection(t.content,CATALOG)).filter(Boolean);
  if (headers.length !== 1 || headers[0].state !== 'ready') throw Error('rollover_snapshot_changed');
  for(const t of src) {
    const row = parseSection(t.content,SOURCE);
    if(row && row.mirror_scope === headers[0].scopeHash && t.status === 0) sourceMap.set(t.id,row);
  }
  const holds = new Set();
  let unavailable = loaded.input?.days?.some(day=>day.date===today && (day.unavailable || day.budgetMinutes===0)) ?? false;
  for (const task of feedbackProject?.tasks || []) {
    if(task.status !== 0) continue;
    let f; try { f=JSON.parse(task.content); } catch { continue; }
    if(f?.kind === 'availability' && Array.isArray(f.unavailableDates) && f.unavailableDates.includes(today)) unavailable = true;
    if(f?.kind === 'hold' || (f?.kind === 'progress' && (f.remainingFraction === 0 || f.remainingMinutes === 0))) {
      holds.add(f.sourceId);
      holds.add(f.taskId);
    }
  }
  if(unavailable) return {moved:0,unavailable:true};
  const net=ticktick(token,projects,fetchImpl);
  let moved=0,attempted=0;
  for(const domain of ['school','sat','toefl']) {
    const projectId=projects[domain]; if(!projectId) continue;
    for(const row of snapshot.projects[domain]?.tasks || []) {
      if(holds.has(row.id) || !rolloverPatch(row,domain,today,timezone,sourceMap,holds)) continue;
      // Bound outgoing requests even if the user keeps editing the rows selected for rollover.
      if(attempted>=2) return {moved,more:true};
      const marker=parseSection(row.content,'cloud-ai-plan.v1');
      const ownership=await confirmedRollover(storage,row,marker);
      if(!ownership) continue;
      attempted++;
      const before = await net.get(projectId,row.id);
      const patch = rolloverPatch(before,domain,today,timezone,sourceMap,holds);
      if (!patch || before.content!==row.content || before.startDate !== row.startDate ||
          before.dueDate !== row.dueDate) continue;
      await prepareRollover(storage,marker,ownership,patch);
      await net.save(projectId,before.id,patch);
      const after=await net.get(projectId,before.id);
      if (Date.parse(after.startDate) !== Date.parse(patch.startDate) ||
          Date.parse(after.dueDate) !== Date.parse(patch.dueDate)) throw Error('rollover_readback_mismatch');
      checkProtected(before,after,['startDate','dueDate']);
      await recordRollover(storage,after,marker,ownership);
      moved++;
    }
  }
  return {moved};
}
