// Read this installation's bound lists and their recent execution history.
// Only the compact input crosses the model boundary; snapshot remains private in this run.
import { readCloudMarker } from './plan.mjs';

import {studentProfile,dayOf,clockOf,midnight} from './profile.mjs';

const API = 'https://api.ticktick.com/open/v1';
const domains = ['school', 'sat', 'toefl'];
const all = [...domains, 'source', 'calendar'];
const DAY = 86400000;
const sections = {W:'写作', S:'口语', R:'阅读', L:'听力'};
const object = v => !!v && typeof v === 'object' && !Array.isArray(v);
const id = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const validDate = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,10) === v;
const add = (date, n) => new Date(Date.parse(date)+DAY*n).toISOString().slice(0,10);
const clean = (v, limit=240) => typeof v === 'string' ? v.replace(/\s+/g,' ').trim().slice(0,limit) : '';
const known = v => v != null && v !== '' && v !== 'unknown';
const textId = v => typeof v === 'number' || typeof v === 'string' ? String(v) : '';
const normalize = v => clean(v,1000).normalize('NFKC').toLowerCase().replace(/&|\band\b/g,' ').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const fail = code => { throw new Error('planner_input_' + code); };

function block(content, tag) {
  if (typeof content !== 'string') return null;
  const start = '--- '+tag+' ---', end = '--- /'+tag+' ---';
  const i = content.indexOf(start), j = content.indexOf(end);
  if (i<0 || j<i+start.length || content.indexOf(start,i+1)!==-1 || content.indexOf(end,j+1)!==-1) return null;
  try { const v = JSON.parse(content.slice(i+start.length,j)); return object(v) ? v : null; } catch { return null; }
}
function checkTasks(rows, project, history, from, to) {
  if (!Array.isArray(rows) || (history && rows.length >= 200)) fail(history ? 'history_incomplete' : 'project_invalid');
  const ids = new Set();
  for (const t of rows) {
    if (!object(t) || !id(t.id) || ids.has(t.id) || t.projectId !== project || ![-1,0,2].includes(t.status)) fail('task_identity');
    ids.add(t.id);
    if (history) {
      const time = Date.parse(t.completedTime);
      if (t.status !== 2 || !Number.isFinite(time) || time < from || time > to) fail('history_identity');
    }
  }
}
function checkedProject(data, project) {
  if (!object(data) || data.project?.id !== project || data.project.closed ||
      data.project.isShared === true || data.project.shared === true || data.project.kind === 'NOTE' ||
      (data.project.permission != null && !['', 'owner'].includes(String(data.project.permission).toLowerCase())))
    fail('project_identity');
  checkTasks(data.tasks,project,false);
  return data;
}
// The publisher changes the catalog to "publishing" before touching its source
// lists and to "ready" after verifying every changed row. A ready-to-ready read
// with matching generation and counts avoids mixing two publications.
function readyCatalog(project, now) {
  const markers=project.tasks.map(t=>({t,m:block(t.content,'student-sync-catalog.v1')}))
    .filter(({m})=>m);
  const marker=markers[0]?.m;
  if (markers.length!==1 || markers[0].t.status!==0 || marker.schema!=='student-sync-catalog.v1' ||
      marker.state!=='ready' || typeof marker.scopeHash!=='string' || !/^[a-f0-9]{64}$/i.test(marker.scopeHash) ||
      !Number.isSafeInteger(marker.sequence) || marker.sequence<1 ||
      ![marker.sources,marker.calendarDays].every(n=>Number.isSafeInteger(n)&&n>=0))
    fail('catalog_not_ready');
  const time=Date.parse(marker.observedAt);
  if (!Number.isFinite(time) || time>now || now-time>DAY) fail('catalog_stale');
  return {scopeHash:marker.scopeHash,sequence:marker.sequence,observedAt:marker.observedAt,
    sources:marker.sources,calendarDays:marker.calendarDays};
}

export async function loadInputs({token, now = new Date().toISOString(), fetchImpl = fetch, progressState = {}, profile:rawProfile}) {
  if (typeof token !== 'string' || !token.trim() || /[\r\n]/.test(token)) fail('token_missing');
  const end = Date.parse(now), start = end-14*DAY;
  if (!Number.isFinite(end)) fail('clock');
  async function read(route, body) {
    const res = await fetchImpl(API+route,{method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(18000),
      headers:{Authorization:'Bearer '+token.trim(),Accept:'application/json',...(body?{'Content-Type':'application/json'}:{})},
      ...(body ? {body:JSON.stringify(body)} : {})});
    if (!res.ok) { await res.body?.cancel(); fail('http_'+res.status); }
    return res.json();
  }
  const profile=studentProfile(rawProfile), ids=profile.projects;
  const snapshot={profile, observedAt:now, projects:{},history:{},receipt:{complete:false, sources:{}, history:{}}};
  // Series keeps free-account connections bounded; the first rejected auth stops the cycle.
  for (const key of all) {
    if (!ids[key]) {
      snapshot.projects[key]={project:null,tasks:[]};
      snapshot.history[key]=[];
      continue;
    }
    snapshot.projects[key]=checkedProject(await read('/project/'+ids[key]+'/data'),ids[key]);
    snapshot.receipt.sources[key]={state:'complete',records:snapshot.projects[key].tasks.length};
  }
  for (const key of domains.filter(key=>ids[key])) {
    const rows=await read('/task/completed',{projectIds:[ids[key]],startDate:new Date(start).toISOString(),endDate:new Date(end).toISOString()});
    checkTasks(rows,ids[key],true,start,end);
    snapshot.history[key]=rows;
    snapshot.receipt.history[key]={state:'complete',records:rows.length};
  }
  snapshot.receipt.sources.history={state:'complete',records:domains.reduce((n,d)=>n+snapshot.history[d].length,0)};
  snapshot.receipt.sources_read=Object.keys(snapshot.receipt.sources).length;
  const feedbackProject=checkedProject(await read('/project/'+ids.feedback+'/data'),ids.feedback);
  const catalog=readyCatalog(snapshot.projects.source,end);
  const verified=readyCatalog(checkedProject(await read('/project/'+ids.source+'/data'),ids.source),end);
  if (JSON.stringify(catalog)!==JSON.stringify(verified)) fail('catalog_changed');
  const sources=snapshot.projects.source.tasks.map(t=>block(t.content,'jupiter-source.v1')).filter(Boolean);
  const calendar=snapshot.projects.calendar.tasks.map(t=>block(t.content,'jupiter-calendar-day-source.v1')).filter(Boolean);
  if ([...sources,...calendar].some(record=>record.mirror_scope!==catalog.scopeHash) ||
      calendar.some(record=>record.timezone!==profile.timezone)) fail('catalog_scope_mismatch');
  if (sources.length!==catalog.sources || calendar.length!==catalog.calendarDays) fail('catalog_incomplete');
  snapshot.catalog=catalog;
  snapshot.receipt.complete=true;
  const input=projectInputs(snapshot,{feedbackProject,now,progressState});
  return {snapshot,input,feedbackProject,progressState:input.trainingProgress};
}

function executionsFrom(snapshot) {
  const executions=[], rawById=new Map();
  for (const domain of domains) {
    for (const t of [...snapshot.history[domain], ...snapshot.projects[domain].tasks]) {
      if (rawById.has(t.id) && rawById.get(t.id).domain!==domain) fail('execution_identity');
      rawById.set(t.id,{domain,t});
    }
  }
  for (const {domain,t} of rawById.values()) {
    const m=readCloudMarker(t,snapshot.profile.projects), start=dayOf(t.startDate || t.dueDate,snapshot.profile.timezone), end=dayOf(t.dueDate || t.startDate,snapshot.profile.timezone);
    const estimated=Number.isInteger(m?.minutes) && m.minutes>=1 && m.minutes<=240 ? m.minutes : {school:30,toefl:25,sat:20}[domain];
    executions.push({id:t.id, domain, status:t.status, title:clean(t.title,240), start,end, minutes:estimated,
      sourceId:m?.sourceId ?? null,stage:m?.stage ?? null,
      appliedFeedbackIds:[...new Set([...(Array.isArray(m?.appliedFeedbackIds)?m.appliedFeedbackIds:[]),m?.feedbackId].filter(id))]});
  }
  return {executions,rawById};
}
// Older mirrors keep their original source keys. Match the saved Jupiter ID,
// never the display title or a guessed course abbreviation.
function matchesSchoolSource(source, assignment) {
  if (typeof source.id!=='string' || !known(source.id)) return false;
  const locator=source.source_locator;
  if (known(locator?.course) && locator.course!==source.course) return false;
  const ids=[source.source_assignment_id,locator?.jupiter_task_id,source.source_evidence?.id,
    source.source_evidence?.cloud_observation?.raw_assignment?.id,
    source.source_evidence?.cloud_observation?.raw_assignment?.jupiter_task_id].filter(known).map(textId);
  if (ids.some(id=>id!==assignment)) return false;
  if (source.id.startsWith('jupiter:')) return source.id.endsWith(':'+assignment);
  const legacy=/^jupiter-[a-z]+-(\d+)$/i.exec(source.id);
  if (legacy) return legacy[1]===assignment;
  return [source.source_assignment_id,locator?.jupiter_task_id,source.source_evidence?.id]
    .filter(known).some(id=>textId(id)===assignment);
}

export function schoolIdentity(s) {
  const e=s?.source_evidence, observed=e?.cloud_observation, identity=e?.identity;
  if (s?.kind!=='assignment' || s.source_evidence_scope!=='assignment_facts_only' ||
      !identity?.school_year || !/^[0-9]+$/.test(textId(identity.school_id ?? identity.school)) ||
      !/^[0-9]+$/.test(textId(identity.jupiter_assignment_id)) || !s.course || s.course!==identity.course ||
      !clean(s.title) || observed?.course!==identity.course || observed?.title!==s.title ||
      textId(observed?.jupiter_assignment_id)!==textId(identity.jupiter_assignment_id) ||
      !matchesSchoolSource(s,textId(identity.jupiter_assignment_id))) return null;
  const scope=[textId(identity.school_year),textId(identity.school_id ?? identity.school),normalize(s.course)];
  const assignment=textId(identity.jupiter_assignment_id);
  const title=normalize(s.title).replace(/(\p{L})(\p{N})/gu,'$1 $2');
  // Repeated generic titles can be independent assignments (weekly journals,
  // attendance, participation). Cross-ID matching needs a named work identifier.
  const distinctive=!/\b(?:daily|weekly|attendance|participation)\b|每周|每天|考勤|课堂参与/.test(title) &&
    (/\b\d{1,3}\b/.test(title) || /\b(?:worksheet|practice|chapter|part|unit|section)\s+[a-z]\b/i.test(title));
  const due=e.deadline_provenance;
  const verifiedDate=validDate(s.due_date) && due?.identity_verified===true &&
    due.course===s.course && textId(due.jupiter_assignment_id)===assignment &&
    ['todo','assignment_detail','calendar'].includes(due.origin) &&
    ['date','time'].includes(s.due_precision) && (!validDate(due.year_evidence?.raw) || due.year_evidence.raw===s.due_date);
  const raw=observed.raw_assignment;
  // A denominator (/ 5) and assignment worth are not earned scores. Zero earned is explicit grading.
  const scored=Number.isFinite(raw?.score) || [observed.grading?.score_text,raw?.score_raw].some(
    v=>typeof v==='string' && /^\s*\d+(?:\.\d+)?\s*(?:\/\s*\d+(?:\.\d+)?)?\s*$/.test(v));
  const settled=scored || observed.status?.graded===true || raw?.graded===true ||
    observed.status?.personal_done===true || e.planning_private_done?.checked===true ||
    [s.status,s.submission_status,s.completion_evidence,s.submission_evidence,observed.status?.submission_status,
      raw?.submission_status,raw?.status_raw].some(v=>typeof v==='string' && /^(?:graded|done|submitted|completed?|turned in)$/i.test(v.trim()));
  return {assignment,titleKey:distinctive ? JSON.stringify([...scope,title]) : null,catalogKey:JSON.stringify([...scope,assignment]),settled,
    date:verifiedDate ? s.due_date : null};
}

function requiresHomeworkOutsideClass(raw) {
  const instructions=[raw?.instructions_raw,raw?.requirements_raw,raw?.description_raw]
    .filter(value=>typeof value==='string' && known(value.trim())).join('\n').trim();
  if (!instructions || /\b(?:not|never|optional|may|might|if|unless|instead|example|sample)\b|n['’]t\b|\b(?:in|during) class\b|可选|可以|不必|不要|无需|如果|例如|课内完成/i.test(instructions)) return false;
  return instructions.split(/[.!?。！？\n]+/u).some(sentence=>{
    const line=sentence.trim();
    return /^(?:homework\s*:\s*)?(?:please\s+|you (?:must|are required to)\s+)?(?:complete|finish|do) (?:this|the|your) (?:assignment|worksheet|task|exercise|project|work) (?:at home|outside (?:of )?class|for homework)$/i.test(line) ||
      /^(?:请|务必)?在(?:家|课后)完成(?:本次|这(?:份|项)|该)(?:作业|练习|任务|项目)$/.test(line);
  });
}
// A scope confirmation only identifies work the student must schedule personally.
// The deadline and assignment identity still come from the independently verified school row.
function schoolConfirmations(project, sourceTasks) {
  const refs=new Map(sourceTasks.map(t=>[t.id,block(t.content,'jupiter-source.v1')]));
  const confirmed=new Map(), rejected=new Set(), issues=[];
  for(const t of project?.tasks || []) {
    if(t.status!==0) continue;
    let f;
    try { f=JSON.parse(t.content); } catch { continue; }
    if (f?.kind!=='school_work') continue;
    const source=refs.get(f.sourceId), identity=source?.source_evidence?.identity;
    const prerequisite=refs.get(f.afterSourceId), priorIdentity=prerequisite?.source_evidence?.identity;
    const depends=f.afterSourceId!==undefined || f.requiresRubric!==undefined;
    const selfScore=typeof source?.title==='string' && /\bself[ -]scor(?:e|ing)\s*$/i.test(source.title);
    if (!id(f.sourceId) || typeof f.jupiterAssignmentId!=='string' || !/^\d+$/.test(f.jupiterAssignmentId) || f.jupiterAssignmentId!==textId(identity?.jupiter_assignment_id) ||
        !clean(f.text,1200) || f.text.length>1200 || !source || f.course!==source.course ||
        !validDate(f.date) || f.date!==source.due_date ||
        Object.keys(f).some(k=>!['kind','sourceId','jupiterAssignmentId','course','date','text','afterSourceId','requiresRubric'].includes(k)) ||
        (depends && (!id(f.afterSourceId) || f.afterSourceId===f.sourceId || f.requiresRubric!==true ||
          !priorIdentity || !schoolIdentity(prerequisite) || priorIdentity.course!==identity.course ||
          (selfScore && normalize(prerequisite.title)!==normalize(source.title.replace(/[\s:·–—-]*self[ -]scor(?:e|ing)\s*$/i,''))) ||
          priorIdentity.school_year!==identity.school_year || textId(priorIdentity.school_id??priorIdentity.school)!==textId(identity.school_id??identity.school))) ||
        (!depends && selfScore)) {
      issues.push({id:t.id,code:'school_work_confirmation_mismatch'});continue;
    }
    const existing=confirmed.get(f.sourceId);
    if (existing && existing.afterSourceId!==f.afterSourceId) {
      rejected.add(f.sourceId);
      issues.push({id:t.id,code:'school_work_prerequisite_conflict'});
    } else confirmed.set(f.sourceId,f);
  }
  for (const id of rejected) confirmed.delete(id);
  return {confirmed,issues};
}

function schoolRow(t,s,facts,now,today,horizon,confirmation,zone,catalogObservedAt) {
  if (!s || t.status!==0 || !validDate(s.due_date) || s.due_date<today || s.due_date>horizon) return {};
  const bad=reason=>({reason}), e=s.source_evidence, due=e?.deadline_provenance, observed=e?.cloud_observation, identity=e?.identity;
  if (s.kind!=='assignment' || s.source_evidence_scope!=='assignment_facts_only' ||
      s.present_in_latest_complete_scan!==true || s.presence_status!=='present' ||
      s.possible_duplicate===true || s.duplicate_of?.length) return bad('unconfirmed_current_assignment');
  if (!facts) return bad('identity_unverified');
  if (facts.settled) return bad('school_graded_or_completed');
  const categories=[s.category,e.category,observed.category].filter(known).map(v=>clean(v).toLowerCase().replace(/\s*\/\s*/g,'/'));
  const mixedHomework=categories[0]==='home/classwork' && requiresHomeworkOutsideClass(observed.raw_assignment);
  const classOnly=[observed.raw_assignment?.instructions_raw,observed.raw_assignment?.requirements_raw,observed.raw_assignment?.description_raw]
    .some(v=>typeof v==='string' && /\bin[- ]class only\b|\b(?:must|required to) (?:be )?(?:completed?|done|finished?) (?:in|during) class\b|仅限课(?:堂|内)|必须在课堂(?:内|上)?完成/i.test(v));
  const personal=!!confirmation && !classOnly;
  if (classOnly || new Set(categories).size>1 || (!['homework','group/individual project'].includes(categories[0]) && !mixedHomework && !personal)) return bad('coursework_scope_unknown');
  if (due?.identity_verified!==true || !['todo','assignment_detail','calendar'].includes(due.origin) ||
      ((categories[0]==='group/individual project' || mixedHomework || personal) && !['todo','assignment_detail'].includes(due.origin)) ||
      textId(due.jupiter_assignment_id)!==textId(identity.jupiter_assignment_id) || due.course!==identity.course ||
      !['date','time'].includes(s.due_precision) || (known(due.precision) && due.precision!==s.due_precision) ||
      (validDate(due.year_evidence?.raw) && due.year_evidence.raw!==s.due_date)) return bad('deadline_unverified');
  const dueAt=s.due_precision==='time' ? s.due_at : null;
  if (dueAt && (dayOf(dueAt,zone)!==s.due_date || Date.parse(dueAt)<=now)) return bad('deadline_time_invalid');
  if (s.due_precision==='time' && !dueAt) return bad('deadline_time_missing');
  const unpublished=['','unknown','missing','not_submitted','not submitted','unsubmitted','not_started','not started','pending','open','assigned','incomplete'];
  if ([s.status,s.completion_evidence,s.submission_evidence,s.submission_status,observed.status?.submission_status,observed.raw_assignment?.submission_status]
    .some(v=>v!=null && !unpublished.includes(String(v).trim().toLowerCase())) ||
      /^(done|submitted|complete[d]?|turned in)$/i.test(observed.raw_assignment?.status_raw || '')) return bad('completed_or_ambiguous');
  if (e.planning_private_done?.checked===true) return bad('private_done');
  // The publication receipt dates the full observation, including rows whose content did not change.
  const stamp=e.source_observed_at ?? s.source_observed_at ?? e.cloud_observation?.source_observed_at ?? catalogObservedAt;
  if (stamp!==null && (!Number.isFinite(Date.parse(stamp)) || Date.parse(stamp)>now || now-Date.parse(stamp)>DAY)) return bad('upstream_observation_stale');
  const instructions=[s.instructions,s.requirements,s.description,e.instructions,e.requirements,e.description,observed.raw_assignment?.instructions_raw,
    observed.raw_assignment?.requirements_raw,observed.raw_assignment?.description_raw].filter(v=>typeof v==='string' && known(v.trim())).map(v=>clean(v,800));
  const item={domain:'school',id:t.id,title:clean(s.title),course:clean(s.course,120),due:s.due_date,dueAt,
    instructions:[...new Set(instructions)].join(' ').slice(0,1400),allowCreate:true, upstreamObservedAt:stamp};
  if (personal) {
    item.confirmedPersonalWork=true;
    if (confirmation.afterSourceId) {
      item.afterSourceId=confirmation.afterSourceId;
      item.requiresRubric=true;
    }
  }
  return {catalogKey:facts.catalogKey, facts, identity:s.id, item};
}

function progressTargets(project) {
  const targets = new Map();
  for (const t of project?.tasks || []) {
    if (t.status!==0) continue;
    try {
      const f=JSON.parse(t.content);
      if (f?.kind==='progress' && id(f.taskId) && (f.sourceId==null || id(f.sourceId)) && clean(f.text,1200))
        targets.set(f.taskId,f.sourceId||null);
    } catch { /* Report invalid feedback during the full feedback pass. */ }
  }
  return targets;
}
function adoptable(t,zone) {
  if (t.status!==0 || t.repeatFlag || t.repeatFrom || t.repeatFirstDate || /---\s*\/?cloud-ai-plan/i.test(t.content||'') ||
    !t.title || clean(t.title)!==t.title || t.title.length>180) return false;
  if (!t.startDate && !t.dueDate) return true;
  const dates=[t.startDate,t.dueDate].filter(Boolean);
  return t.isAllDay===true && t.timeZone===zone && dates.every(d=>Number.isFinite(Date.parse(d)) &&
    Date.parse(d)===Date.parse(midnight(dayOf(d,zone),zone))) && (dates.length===1 || Date.parse(dates[0])===Date.parse(dates[1]));
}
function adopt(e,sourceId) {
  e.sourceId=sourceId;
  e.stage=e.domain==='school'?'part-1':'work';
  e.adoptable=true;
}
function projectSchools(snapshot,now,today,horizon,rawById,executions,targets,confirmations) {
  const rows=[], counts=new Map(), byTitle=new Map(), excludes={},sources=[];
  for (const t of snapshot.projects.source.tasks) {
    const s=block(t.content,'jupiter-source.v1'), facts=schoolIdentity(s);
    if (facts?.titleKey) {
      if (!byTitle.has(facts.titleKey)) byTitle.set(facts.titleKey,[]);
      byTitle.get(facts.titleKey).push(facts);
    }
    const row=schoolRow(t,s,facts,now,today,horizon,confirmations.get(t.id),snapshot.profile.timezone,snapshot.catalog?.observedAt ?? null);
    if (row.item) { rows.push(row); counts.set(row.catalogKey,(counts.get(row.catalogKey)||0)+1); }
    else if (row.reason) excludes[row.reason]=(excludes[row.reason]||0)+1;
  }
  const candidates=new Map(),inverse=new Map();
  for (const {item,catalogKey,identity,facts} of rows) {
    if (counts.get(catalogKey)!==1) {excludes.identity_collision=(excludes.identity_collision||0)+1;continue;}
    if (byTitle.get(facts.titleKey)?.some(other=>other.assignment!==facts.assignment &&
        (other.settled || (other.date && facts.date && other.date!==facts.date)))) {
      excludes.school_title_identity_conflict=(excludes.school_title_identity_conflict||0)+1;
      continue;
    }
    const title=normalize(item.title), course=normalize(item.course);
    const matches=[...rawById.values()].filter(({domain,t})=>{
      const owned=readCloudMarker(t,snapshot.profile.projects);
      if (domain!=='school' || owned?.sourceId===item.id || (owned && item.confirmedPersonalWork)) return false;
      const old=block(t.content,'learning-planner.v1');
      if (typeof old?.logical_key==='string' && old.logical_key.startsWith('school:source_review:')) return false;
      const label=' '+normalize(t.title)+' ', notes=String(t.content||'');
      const exactRef=notes.includes(item.id) || (identity && notes.includes(identity));
      const sameTitle=label.includes(' '+title+' ') && (label.includes(' '+course+' ') || normalize(t.title)===title);
      // A dedicated source verification is not a completed assignment.
      return (sameTitle || exactRef) && !/(?:来源核对|来源核实|核对任务)/.test(t.title||'');
    }).map(({t})=>t);
    candidates.set(item.id,{item,matches});
    for (const t of matches) inverse.set(t.id,(inverse.get(t.id)||0)+1);
  }
  for (const {item,matches} of candidates.values()) {
    const owned=executions.filter(e=>e.domain==='school'&&e.sourceId===item.id);
    if (matches.length) {
      const target=matches[0];
      if (!owned.length && matches.length===1 && inverse.get(target.id)===1 && targets.has(target.id) &&
          (!targets.get(target.id)||targets.get(target.id)===item.id) && adoptable(target,snapshot.profile.timezone)) {
        adopt(executions.find(e=>e.id===target.id),item.id);
        item.allowCreate=false;
        sources.push(item);
      } else {
        excludes.existing_execution=(excludes.existing_execution||0)+1;
        if (matches.some(t=>t.status===0&&!t.startDate&&!t.dueDate))
          excludes.undated_existing_execution=(excludes.undated_existing_execution||0)+1;
      }
      continue;
    }
    if (owned.length && owned.every(e=>e.status!==0)) {excludes.previously_planned=(excludes.previously_planned||0)+1;continue;}
    item.allowCreate=owned.length===0;
    sources.push(item);
  }
  return {sources,excludes};
}

function resolveSchoolDependencies(sources,snapshot,executions,holds,excludes,today) {
  const raw=new Map(snapshot.projects.source.tasks.map(t=>[t.id,t]));
  return sources.filter(s=>{
    if (!s.afterSourceId) return true;
    const parent=raw.get(s.afterSourceId), facts=schoolIdentity(block(parent?.content,'jupiter-source.v1'));
    if (!holds.has(s.afterSourceId) && facts?.settled) { s.notBefore=today; return true; }
    // Queue recovery completes a previous write batch before planning another.
    // Wait for the real FRQ dates, including its final segment, to become visible.
    const stages=executions.filter(t=>t.domain==='school'&&t.sourceId===s.afterSourceId);
    const open=stages.filter(t=>t.status===0);
    if (!holds.has(s.afterSourceId) && stages.length && stages.every(t=>t.status===2 || (t.status===0 && validDate(t.end)))) {
      const finish=open.map(t=>t.end).sort().at(-1);
      if (!finish || finish<=s.due) {
        s.notBefore=!finish || finish<today ? today : finish===s.due ? finish : add(finish,1);
        return true;
      }
    }
    excludes.waiting_for_prerequisite_plan=(excludes.waiting_for_prerequisite_plan||0)+1;
    return false;
  });
}

function trainingIdentity(t) {
  const m=/第\s*(\d{1,3})\s*套/.exec(t.title || ''), names=Object.keys(sections).filter(key=>String(t.title||'').includes(sections[key]));
  const meta=/planner:type=toefl;mock=(\d{1,3});section=([RLWS])(?:[;\s]|$)/.exec(t.content||'');
  const titleKey=m && names.length===1 ? Number(m[1])+':'+names[0] : null;
  const metaKey=meta ? Number(meta[1])+':'+meta[2] : null;
  if (titleKey && metaKey && titleKey!==metaKey) return null;
  const key=titleKey || metaKey;
  const legacy=block(t.content,'learning-planner.v1');
  if (legacy && (legacy.domain!=='toefl' || legacy.logical_key!=='toefl:'+key)) return null;
  return key && Number(key.split(':')[0])>0 && Number(key.split(':')[0])<=200 ? key : null;
}
function training(snapshot,rawById,executions,today,progressState,targets) {
  const saved=Array.isArray(progressState?.toeflCompleted) ? progressState.toeflCompleted : [];
  const savedPartial=Array.isArray(progressState?.toeflPartial) ? progressState.toeflPartial : [];
  const sectionKey=v=>/^\d{1,3}:[RLSW]$/.test(v);
  const completed=new Set([...snapshot.profile.toeflCompleted,...saved.filter(sectionKey)]), partial=new Set(savedPartial.filter(sectionKey));
  const activeSat=[],activeToefl=[]; let satToday=false;
  for (const {domain,t} of rawById.values()) {
    if (domain==='sat') {
      if (t.status===0) activeSat.push(t);
      if (t.status===2 && dayOf(t.completedTime,snapshot.profile.timezone)===today && /SAT.*(?:词汇|追踪)|planner:type=sat/i.test(t.title+' '+(t.content||''))) satToday=true;
    }
    if (domain!=='toefl') continue;
    const key=trainingIdentity(t);
    if (t.status===0 && (key || !/考试日期|报名|考位/.test(t.title||''))) activeToefl.push(t);
    if (t.status===2 && key) {
      if (/planner:(?:segment|part)=|第\s*\d+\s*段|分段\s*\d/.test(t.title+' '+(t.content||''))) partial.add(key);
      else completed.add(key);
    }
  }
  for (const [domain,active] of [['sat',activeSat],['toefl',activeToefl]]) {
    if (active.length!==1 || !targets.has(active[0].id)) continue;
    const t=active[0], e=executions.find(e=>e.id===t.id);
    const sourceId='legacy-'+t.id;
    const confirmed=domain==='toefl' ? trainingIdentity(t) : /SAT.*(?:词汇|追踪)|planner:type=sat/i.test(t.title+' '+(t.content||''));
    if (!e.sourceId && confirmed && id(sourceId) && (!targets.get(t.id)||targets.get(t.id)===sourceId) && adoptable(t,snapshot.profile.timezone))
      adopt(e,sourceId);
  }
  const sources=executions.filter(e=>e.domain!=='school'&&e.sourceId&&e.status===0).map(e=>({id:e.sourceId,domain:e.domain,title:e.title,
    allowCreate:false,due:null,dueAt:null,instructions:'保留现有训练内容并按真实进度续接。'}));
  function successor(domain,key,title,instructions) {
    sources.push({id:key,domain,title,canonicalTitle:title,instructions,allowCreate:true,due:null,dueAt:null});
  }
  if (snapshot.profile.projects.sat && !activeSat.length && !satToday) successor('sat','sat-'+today,'SAT词汇｜到期旧词复习＋按实际进度继续','复习到期旧词，再按词书实际进度继续。');
  let next=null;
  if (snapshot.profile.projects.toefl && !activeToefl.length) {
    for (let n=snapshot.profile.toeflStartSet;n<=200&&!next;n++) for (const s of snapshot.profile.toeflSectionOrder) if (!completed.has(n+':'+s)) { next=[n,s];break; }
    if (next && !partial.has(next.join(':'))) successor('toefl','toefl-'+next.join('-'),
      'TOEFL 第'+next[0]+'套｜'+sections[next[1]]+'（分次完成并复盘）','只安排该科实际剩余内容，完成整科后再续接。');
  }
  return {sources,toeflCompleted:[...completed].sort(),toeflPartial:[...partial].filter(key=>!completed.has(key)).sort(),
    domainState:{sat:!snapshot.profile.projects.sat?'disabled':activeSat.length?'existing':satToday?'completed_today':'successor',
    toefl:!snapshot.profile.projects.toefl?'disabled':activeToefl.length?'existing':next&&!partial.has(next.join(':'))?'successor':'partial_or_sequence_held'}};
}

function calendarRows(snapshot,today,horizon) {
  const days=[];
  for (const t of snapshot.projects.calendar.tasks) {
    const d=block(t.content,'jupiter-calendar-day-source.v1');
    if(t.status!==0 || d?.stale===true || d?.schema!=='jupiter-calendar-day-source.v1' || d.timezone!==snapshot.profile.timezone ||
        !validDate(d.date) || d.date<today || d.date>horizon || !Array.isArray(d.items)) continue;
    days.push({date:d.date,items:d.items.map(item=>({title:clean(item.title,120),details:clean(item.display_text,240),course:clean(item.course,100)}))});
  }
  return days.sort((a,b)=>a.date.localeCompare(b.date));
}
function parseFeedback(project,executions,sources,bases,schoolSourceIds) {
  const feedback=[],issues=[],schoolHolds=new Set();
  for (const t of project?.tasks || []) {
    if(t.status!==0) continue;
    let f;
    try { f=JSON.parse(t.content); } catch { f=null; }
    const issue = code=>issues.push({id:t.id,code});
    if (f?.kind==='student_planner_setup') continue;
    if (f?.kind==='school_work') continue; // checked against school sources before this pass
    if(!object(f) || !['progress','availability','hold'].includes(f.kind) || !clean(f.text,1200) || f.text.length>1200){
      issue('feedback_format_invalid');continue;
    }
    if (f.kind==='hold') {
      if (!id(f.sourceId) || !schoolSourceIds.has(f.sourceId) ||
          Object.keys(f).some(k=>!['kind','sourceId','text'].includes(k))) {
        issue('school_hold_target_invalid');continue;
      }
      schoolHolds.add(f.sourceId);
      continue;
    }
    const dates=f.unavailableDates ?? [];
    if (!Array.isArray(dates) || dates.length>90 || !dates.every(validDate) || (f.kind==='availability'&&!dates.length)){
      issue('feedback_dates_invalid');continue;
    }
    const sourceId=f.sourceId??null, taskId=f.taskId??null;
    const row={id:t.id,kind:f.kind,text:clean(f.text,1200),sourceId,taskId,unavailableDates:[...new Set(dates)],
      remainingMinutes:null,recordedAt:t.modifiedTime||t.createdTime||null};
    if(f.kind==='availability'){
      if(taskId!==null||sourceId!==null){issue('availability_target_unexpected');continue;}
      feedback.push(row);continue;
    }
    if ((taskId!==null&&!id(taskId)) || (sourceId!==null&&!id(sourceId)) || (!taskId&&!sourceId)){
      issue('progress_target_missing');continue;
    }
    const target=taskId ? executions.find(e=>e.id===taskId) : null;
    if(taskId && (!target || !target.sourceId || target.status!==0 || (sourceId&&sourceId!==target.sourceId))){
      issue('progress_target_unowned_or_closed');continue;
    }
    row.sourceId=sourceId||target.sourceId;
    if(!sources.some(s=>s.id===row.sourceId)){issue('progress_source_unavailable');continue;}
    const group=executions.filter(e=>e.sourceId===row.sourceId && (!taskId || e.id===taskId) && e.status===0);
    if(group.length && group.every(e=>e.appliedFeedbackIds.includes(t.id))) continue;
    if(f.remainingMinutes!=null) {
      if(!Number.isInteger(f.remainingMinutes)||f.remainingMinutes<0||f.remainingMinutes>10080){
        issue('remaining_time_invalid');continue;
      }
      row.remainingMinutes=f.remainingMinutes;
    } else if(f.remainingFraction!=null){
      if(typeof f.remainingFraction!=='number' || !Number.isFinite(f.remainingFraction) || f.remainingFraction<0 || f.remainingFraction>1){
        issue('remaining_fraction_invalid');continue;
      }
      const identity=JSON.stringify([row.sourceId,taskId,f.remainingFraction]);
      const prior=bases[t.id];
      if(prior&&prior.identity!==identity){issue('feedback_was_edited_create_a_new_record');continue;}
      const original=prior?.minutes ?? f.originalMinutes ?? group.reduce((n,e)=>n+e.minutes,0);
      if(!Number.isInteger(original)||original<=0||original>10080){issue('original_workload_unavailable');continue;}
      bases[t.id]={identity,minutes:original};
      row.remainingMinutes=Math.ceil(original*f.remainingFraction);
    }
    feedback.push(row);
  }
  feedback.sort((a,b)=>String(a.recordedAt||'').localeCompare(String(b.recordedAt||'')) || a.id.localeCompare(b.id));
  return {feedback,issues,schoolHolds};
}
export function projectInputs(snapshot,{feedbackProject=null,now=snapshot.observedAt,progressState={}}={}) {
  const time=Date.parse(now), today=dayOf(time,snapshot.profile.timezone),horizon=add(today,7);
  if(!snapshot.receipt?.complete) fail('snapshot_incomplete');
  const {rawById,executions}=executionsFrom(snapshot);
  const targets=progressTargets(feedbackProject);
  const scopes=schoolConfirmations(feedbackProject,snapshot.projects.source.tasks);
  const school=projectSchools(snapshot,time,today,horizon,rawById,executions,targets,scopes.confirmed);
  const study=training(snapshot,rawById,executions,today,progressState,targets);
  const candidates=[...school.sources,...study.sources];
  const bases=Object.fromEntries(Object.entries(progressState?.feedbackBases||{}).filter(([key])=>feedbackProject?.tasks?.some(t=>t.status===0&&t.id===key)));
  const schoolSourceIds=new Set(snapshot.projects.source.tasks.map(t=>t.id));
  const {feedback,issues,schoolHolds}=parseFeedback(feedbackProject,executions,candidates,bases,schoolSourceIds);
  const sources=resolveSchoolDependencies(candidates.filter(s=>!schoolHolds.has(s.id)),snapshot,executions,schoolHolds,school.excludes,today);
  issues.push(...scopes.issues);
  if (schoolHolds.size) school.excludes.user_school_hold=schoolHolds.size;
  const calendar=calendarRows(snapshot,today,horizon);
  const unavailable=new Set(feedback.flatMap(f=>f.unavailableDates));
  const days=[];
  for(let date=today;date<=horizon;date=add(date,1)){
    const weekday=new Date(date+'T12:00:00Z').getUTCDay();
    // Weekly capacity is the student's stated upper bound; it does not imply a free calendar slot.
    let budget=snapshot.profile.dailyMinutes[weekday];
    if((date===today&&clockOf(time,snapshot.profile.timezone)>=snapshot.profile.dayEnd) || unavailable.has(date)) budget=0;
    const scheduledMinutes=executions.filter(e=>e.status===0&&e.start&&e.start<=date&&(e.end>=date || (date===today&&e.end<today)))
      .reduce((n,e)=>n+e.minutes,0);
    days.push({date,budgetMinutes:budget,scheduledMinutes,unavailable:unavailable.has(date)});
  }
  const trainingProgress={toeflCompleted:study.toeflCompleted,toeflPartial:study.toeflPartial,feedbackBases:bases};
  return {today,horizon,now,timezone:snapshot.profile.timezone,timetable:snapshot.profile.timetable,sources,executions,feedback,feedbackIssues:issues,
    feedbackListStatus:feedbackProject?'connected':'not_created',calendar,slots:[],days,trainingProgress,
    domainState:{...study.domainState,school:'published_evidence_only'},
    mirrorCoverage:{examined:snapshot.projects.source.tasks.length,held:school.excludes,latestUpstreamSyncVerified:!!snapshot.catalog,
      sourceRecordsWithCollectionTime:school.sources.filter(s=>s.upstreamObservedAt).length,
      calendarDateSummaries:calendar.length,unlistedDatesAreFree:false}};
}
