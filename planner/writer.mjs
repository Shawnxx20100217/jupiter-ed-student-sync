import { readCloudMarker, validatePlan } from './plan.mjs';

import {dayOf,midnight} from './profile.mjs';

const BASE = 'https://api.ticktick.com/open/v1';
const QUEUE = 'ai-pending-v1';
const UNCERTAIN = 'ai-uncertain-v1';
const LIMIT = 2;
const volatile = new Set(['etag', 'modifiedTime', 'etimestamp', 'projectName']);
const dates = ['startDate','dueDate'];
const safeId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const keyFor = a => 'ai-stage:' + a.domain + ':' + a.sourceId + ':' + a.stage;
const receipt = () => ({status:'complete',created:0,updated:0,recovered:0,cancelled:0,uncertain:0,pending:0});

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
}
async function hashText(text) {
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest),byte => byte.toString(16).padStart(2,'0')).join('');
}
const fingerprint = value => hashText(JSON.stringify(stable(value)));
function sourceFingerprint(source) {
  const fields=[source.id,source.domain,source.due,source.dueAt,source.course,source.instructions];
  // Older, unrelated queued actions were fingerprinted using just the six fields above.
  if (source.afterSourceId || source.requiresRubric || source.notBefore)
    fields.push(source.afterSourceId ?? null,source.requiresRubric === true,source.notBefore ?? null);
  return fingerprint(fields);
}
function projection(task, ignored = []) {
  const fields = {};
  for (const [key,value] of Object.entries(task)) {
    if (volatile.has(key) || ignored.includes(key)) continue;
    if (key === 'tags' && (value == null || (Array.isArray(value) && !value.length))) continue;
    fields[key] = dates.includes(key) && value ? Date.parse(value) : value;
  }
  return fields;
}
function rawTask(snapshot,domain,id) {
  return snapshot.projects[domain].tasks.find(t => t.id === id) || snapshot.history[domain].find(t => t.id === id);
}
function matches(exact, request) {
  return exact.projectId === request.projectId && exact.title === request.title && exact.content === request.content &&
    exact.isAllDay === true && exact.timeZone === request.timeZone &&
    dates.every(k => Number.isFinite(Date.parse(exact[k])) && Date.parse(exact[k]) === Date.parse(request[k]));
}
function network(token, fetchImpl, projects) {
  if (typeof token !== 'string' || !token.trim() || /[\r\n]/.test(token)) throw Error('ticktick_token_missing');
  async function request(path, body) {
    const response = await fetchImpl(BASE+path, {
      method:body ? 'POST' : 'GET', redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{Authorization:'Bearer '+token.trim(),Accept:'application/json',...(body?{'Content-Type':'application/json'}:{})},
      ...(body? {body:JSON.stringify(body)} : {})
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error('ticktick_http_'+response.status);
    }
    if (body && path !== '/task') {
      await response.body?.cancel();
      return null;
    }
    return response.json();
  }
  return {
    get:async (projectId,id) => {
      if (!safeId(id) || !['school','sat','toefl'].some(d => projects[d]===projectId)) throw Error('invalid_task_identity');
      const t=await request('/project/'+projectId+'/task/'+id);
      if (t.id!==id || t.projectId!==projectId) throw Error('task_identity_changed');
      return t;
    },
    write:async (id, body) => {
      if (id !== null && (!safeId(id) || ['batch','completed','filter','project'].includes(id))) throw Error('invalid_task_identity');
      return request(id === null ? '/task' : '/task/'+id, body);
    }
  };
}

const noteOpen = '--- cloud-ai-work.v1 ---';
const noteClose = '--- /cloud-ai-work.v1 ---';
function region(content) {
  if (typeof content!=='string') return null;
  const start=content.indexOf(noteOpen), end=content.indexOf(noteClose);
  if (start<0 || end<=start || content.indexOf(noteOpen,start+1)>=0 || content.indexOf(noteClose,end+1)>=0) return null;
  return content.slice(start,end+noteClose.length);
}
function permitsDateChange(task,zone) {
  if (task.repeatFlag || task.isFloating || task.startDateLocal || task.dueDateLocal ||
      (task.kind && !['TEXT','CHECKLIST'].includes(task.kind))) return false;
  if (!task.startDate && !task.dueDate) return true;
  if (task.isAllDay!==true || task.timeZone!==zone || !task.startDate || !task.dueDate) return false;
  const start=Date.parse(task.startDate),end=Date.parse(task.dueDate);
  return Number.isFinite(start) && start===end && start===Date.parse(midnight(dayOf(task.startDate,zone),zone));
}
async function legacyContentEligible(task,domain) {
  const text=task.content ?? '';
  if (typeof text!=='string' || /---\s*\/?(?:cloud-ai-|jupiter-)/i.test(text)) return false;
  const markers=text.match(/^---\s*\/?[^\n]+?\.v[0-9]+\s*---$/gm) || [];
  if (!markers.length) return true;
  const open='--- learning-planner.v1 ---',close='--- /learning-planner.v1 ---';
  if (markers.length!==2 || markers[0]!==open || markers[1]!==close) return false;
  try {
    const marker=JSON.parse(text.slice(text.indexOf(open)+open.length,text.indexOf(close)).trim());
    return marker?.domain===domain && typeof marker.logical_key==='string' && marker.logical_key.startsWith(domain+':') &&
      marker.logical_key.length<=512 && marker.operation_id===await hashText(marker.logical_key);
  } catch { return false; }
}

function schoolBlockTitle(assignmentTitle, action) {
  const suffix = ` · 第${action.stage.slice('part-'.length)}段（初排 ${action.minutes} 分钟）`;
  // Existing titles must also fit the plan validator when later progress is applied.
  const room = 180 - suffix.length;
  const title = assignmentTitle.length <= room ? assignmentTitle
    : assignmentTitle.slice(0,room-1).replace(/[\uD800-\uDBFF]$/u,'').trimEnd()+'…';
  return title + suffix;
}

function desired(a,current,writeId,source,profile) {
  const previous = current ? readCloudMarker(current,profile.projects) : null;
  const applied = [...new Set([...(previous?.appliedFeedbackIds || []),previous?.feedbackId,a.feedbackId].filter(safeId))];
  const marker = {domain:a.domain,sourceId:a.sourceId,stage:a.stage,minutes:a.minutes,
    feedbackId:a.feedbackId,appliedFeedbackIds:applied,writeId};
  const detail=source.requiresRubric === true
    ? '先完成对应的 FRQ。等老师的评分标准开放后，再对照标准给自己的答案评分；尚未开放就先保留这项待办。'
    : a.detail;
  const note=noteOpen+'\n'+detail+'\n\n--- cloud-ai-plan.v1 ---\n'+JSON.stringify(marker)+
    '\n--- /cloud-ai-plan.v1 ---\n'+noteClose;
  const old=current?.content ?? '', managed=region(old);
  const content=managed ? old.replace(managed,()=>note) : (old ? old+'\n\n'+note : note);
  const when=midnight(a.date,profile.timezone);
  const title=current?.title ?? (a.domain==='school' ? schoolBlockTitle(source.title,a) : a.title);
  return {projectId:profile.projects[a.domain],title,content,isAllDay:true,timeZone:profile.timezone,startDate:when,dueDate:when};
}
async function saveConfirmed(storage,key,expected,task) {
  await storage.put(key,{id:task.id,state:'confirmed',noteHash:await fingerprint(region(expected.content)),
    startMs:Date.parse(expected.startDate),dueMs:Date.parse(expected.dueDate)});
}
// The same ledger protects both planning and rollover. Keep a write-ahead
// target so a successful date move survives a crash before its receipt is saved.
export async function confirmedRollover(storage,task,marker) {
  const key=keyFor(marker), saved=await storage.get(key);
  if (saved?.state!=='confirmed' || saved.id!==task.id || !region(task.content) ||
      saved.noteHash!==await fingerprint(region(task.content))) return null;
  const start=Date.parse(task.startDate),due=Date.parse(task.dueDate);
  if (start===saved.startMs && due===saved.dueMs) return saved;
  if (!saved.rolloverTarget || saved.rolloverTarget.startMs!==start || saved.rolloverTarget.dueMs!==due) return null;
  return recordRollover(storage,task,marker,saved);
}

export async function prepareRollover(storage,marker,prior,patch) {
  await storage.put(keyFor(marker),{...prior,rolloverTarget:{startMs:Date.parse(patch.startDate),dueMs:Date.parse(patch.dueDate)}});
}

export async function recordRollover(storage,task,marker,prior) {
  const {rolloverTarget,...confirmed}=prior;
  const updated={...confirmed,startMs:Date.parse(task.startDate),dueMs:Date.parse(task.dueDate)};
  await storage.put(keyFor(marker),updated);
  return updated;
}

function duplicateRows(snapshot,a) {
  const records=new Map();
  for (const t of [...snapshot.history[a.domain],...snapshot.projects[a.domain].tasks]) {
    const m=readCloudMarker(t,snapshot.profile.projects);
    if (m?.sourceId===a.sourceId && m.stage===a.stage) records.set(t.id,t);
  }
  return [...records.values()];
}
async function reconcile(stage,snapshot,net,storage) {
  const {action,expected,writeId}=stage;
  const rows=duplicateRows(snapshot,action);
  if (rows.length>1) return false;
  const id=stage.responseId || action.taskId || rows[0]?.id;
  if (!safeId(id)) return false;
  let t;
  try { t=await net.get(expected.projectId,id); }
  catch (error) {
    if (error?.message==='ticktick_http_404') return false;
    throw error;
  }
  if (![0,2].includes(t.status) || readCloudMarker(t,snapshot.profile.projects)?.writeId!==writeId || !matches(t,expected)) return false;
  if (stage.protectedHash && t.status===0 &&
      stage.protectedHash!==await fingerprint(projection(t,stage.mutating || ['content',...dates]))) return false;
  await saveConfirmed(storage,keyFor(action),expected,t);
  return true;
}
async function settleUncertain(params,snapshot,result,net) {
  const {storage}=params, list=await storage.get(UNCERTAIN) || [];
  if (!list.length) return;
  const key=list.shift(), stage=await storage.get(key);
  if (stage?.state==='sending') {
    if (await reconcile(stage,snapshot,net,storage)) result.recovered++;
    else list.push(key);
  }
  await storage.put(UNCERTAIN,list);
  result.uncertain=list.length;
}
async function sendOne(entry,fresh,params,result,net) {
  const {storage}=params, {input,snapshot}=fresh, a=entry.action,key=keyFor(a);
  const prior=await storage.get(key);
  if (prior?.state==='sending') {
    if (await reconcile(prior,snapshot,net,storage)) result.recovered++;
    else {
      const list=await storage.get(UNCERTAIN) || [];
      if (!list.includes(key)) await storage.put(UNCERTAIN,[...list,key]);
      result.uncertain=Math.max(result.uncertain,1);
    }
    return;
  }
  const existing=duplicateRows(snapshot,a);
  const row=input.executions.find(t=>t.id===a.taskId && t.domain===a.domain && t.sourceId===a.sourceId && t.stage===a.stage);
  const feedback=a.feedbackId && input.feedback.find(f=>f.id===a.feedbackId);
  const adopt=!prior && !existing.length && row?.adoptable===true && row.status===0 &&
    feedback?.kind==='progress' && feedback.taskId===a.taskId && (!feedback.sourceId || feedback.sourceId===a.sourceId);
  const owned=prior?.state==='confirmed' && prior.id===a.taskId && existing.length===1 && existing[0].id===a.taskId;
  if (existing.length>1 || (a.taskId===null && (prior || existing.length)) ||
      (a.taskId!==null && !owned && !adopt)) { result.cancelled++; return; }
  let exact=null,protectedHash=null;
  const mutating=['content',...dates];
  if (a.taskId!==null) {
    exact=await net.get(snapshot.profile.projects[a.domain],a.taskId);
    if (!entry.baseline || await fingerprint(projection(exact))!==entry.baseline ||
        !permitsDateChange(exact,snapshot.profile.timezone) || exact.status!==0 ||
        (adopt ? !await legacyContentEligible(exact,a.domain) : !region(exact.content) || await fingerprint(region(exact.content))!==prior.noteHash)) {
      result.cancelled++; return;
    }
    if (exact.dueDate) {
      const due=dayOf(exact.dueDate,snapshot.profile.timezone),start=dayOf(exact.startDate,snapshot.profile.timezone);
      const sameDates=adopt || (prior.startMs===Date.parse(exact.startDate) && prior.dueMs===Date.parse(exact.dueDate));
      const rolled=prior && dayOf(prior.dueMs,snapshot.profile.timezone)<input.today && due===input.today &&
        start===due && prior.startMs===prior.dueMs;
      if (due<input.today || (!sameDates && !rolled)) { result.cancelled++; return; }
    } else {
      // For a previously undated task, set the student’s local all-day convention explicitly.
      mutating.push('isAllDay','timeZone');
    }
    protectedHash=await fingerprint(projection(exact,mutating));
  }
  const source=input.sources.find(item=>item.id===a.sourceId && item.domain===a.domain);
  const writeId=crypto.randomUUID(), expected=desired(a,exact,writeId,source,snapshot.profile);
  if (new TextEncoder().encode(expected.content).length>32000) { result.cancelled++; return; }
  const body=exact ? {id:exact.id,projectId:exact.projectId,content:expected.content}:expected;
  if (exact && dates.some(k=>Date.parse(exact[k])!==Date.parse(expected[k]))) {
    for (const k of dates) body[k]=expected[k];
    if (!exact.startDate && !exact.dueDate) {body.isAllDay=true; body.timeZone=snapshot.profile.timezone;}
  }
  // Commit before POST. A timeout, crash, or unavailable readback may leave this
  // record behind; the only permitted recovery for it is an exact read, never a new create.
  const intent={state:'sending',action:a,writeId,expected,protectedHash,mutating};
  await storage.put(key,intent);
  const made=await net.write(a.taskId,body);
  const id=exact?.id || made?.id;
  if (!safeId(id) || (!exact && made?.projectId!==expected.projectId)) throw Error('write_reply_unverified');
  intent.responseId=id;
  await storage.put(key,intent);
  if (!await reconcile(intent,snapshot,net,storage)) throw Error('readback_unverified');
  if (exact) result.updated++;
  else result.created++;
}

// Call through one serialized named Durable Object. Save complete batches so a later
// invocation can finish the latter stages of an assignment after the first was created.
export async function uncertainCount(storage) {
  return (await storage.get(UNCERTAIN) || []).length;
}
export async function applyActions(params) {
  const {actions,blocked=[],input,snapshot,storage}=params;
  if (await storage.get(QUEUE)) return recoverActions(params);
  const result=receipt();
  validatePlan(input,{actions,blocked});
  if (!actions.length) {
    result.uncertain=await uncertainCount(storage);
    if (result.uncertain) result.status='partial';
    return result;
  }
  const entries=[];
  for (const a of actions) {
    const before=a.taskId===null ? null : rawTask(snapshot,a.domain,a.taskId);
    const source=input.sources.find(s=>s.id===a.sourceId);
    const feedback=a.feedbackId && input.feedback.find(f=>f.id===a.feedbackId);
    entries.push({action:a,baseline:before ? await fingerprint(projection(before)):null,
      sourceHash:await sourceFingerprint(source),
      feedbackHash:feedback ? await fingerprint(feedback):null});
  }
  await storage.put(QUEUE,{entries,original:actions});
  return recoverActions(params);
}

export async function recoverActions(params) {
  const {storage,refresh,token,fetchImpl=fetch}=params, batch=await storage.get(QUEUE);
  if (!batch && !(await storage.get(UNCERTAIN))?.length) return null;
  const fresh=await refresh(), net=network(token,fetchImpl,fresh.snapshot.profile.projects), result=receipt();
  await settleUncertain(params,fresh.snapshot,result,net);
  if (!batch) {
    // An uncertain stage is fenced. Continue operating on unrelated assignments.
    return result.recovered ? result : null;
  }
  const {input,snapshot}=fresh;
  // A crash can leave results on TickTick before local removal of their queue entries.
  // Reconcile these before planning validation so their new presence is never mistaken for cancellation.
  const remaining=[];
  for (const entry of batch.entries) {
    const a=entry.action, prior=await storage.get(keyFor(a));
    if (prior?.state==='sending') {
      await sendOne(entry,fresh,params,result,net);
      continue;
    }
    if (prior && (a.taskId===null || input.executions.some(t=>t.id===a.taskId && t.appliedFeedbackIds?.includes(a.feedbackId)))) continue;
    const source=input.sources.find(s=>s.id===a.sourceId);
    const f=a.feedbackId && input.feedback.find(v=>v.id===a.feedbackId);
    if (a.taskId===null && source && !source.allowCreate) {
      // Resuming an interrupted split is allowed only if another stage is a
      // confirmed creation by this same writer. An intervening manual task is insufficient.
      let ownStage=false;
      for (const t of input.executions.filter(t=>t.domain===a.domain && t.sourceId===a.sourceId && t.stage!==a.stage)) {
        const saved=await storage.get(keyFor({...a,stage:t.stage}));
        if (saved?.state==='confirmed' && saved.id===t.id) { ownStage=true; break; }
      }
      if (!ownStage) { result.cancelled++; continue; }
    }
    if (!source || entry.sourceHash!==await sourceFingerprint(source) ||
        entry.feedbackHash!==(f ? await fingerprint(f):null)) { result.cancelled++; continue; }
    remaining.push(entry);
  }
  if (remaining.length) {
    try { validatePlan(input,{actions:remaining.map(e=>e.action),blocked:[]},{priorIntentActions:batch.original}); }
    catch { result.cancelled+=remaining.length; remaining.length=0; }
  }
  for (let i=0;remaining.length && i<LIMIT;i++) {
    await sendOne(remaining[0],{input,snapshot},params,result,net);
    remaining.shift();
    await storage.put(QUEUE,{...batch,entries:remaining});
  }
  result.pending=remaining.length;
  if (!remaining.length) await storage.delete(QUEUE);
  if (result.uncertain || result.pending || result.cancelled) result.status='partial';
  return result;
}
