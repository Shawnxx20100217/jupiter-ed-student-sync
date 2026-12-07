import {rollLoadedExecution} from '../bridge/rollover.mjs';
import {studentProfile} from './profile.mjs';
import {loadInputs} from './inputs.mjs';
import {decisionSchema, unpackDecisions, plannerInstructions, validatePlan} from './plan.mjs';
import {applyActions, recoverActions, uncertainCount} from './writer.mjs';

const MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const BATCH_SIZE = 4;
const encoder = new TextEncoder();

function hasNewFeedback(source, input) {
  const tasks = input.executions.filter(task => task.sourceId === source.id && task.status === 0);
  return input.feedback.some(f => tasks.some(task => !task.appliedFeedbackIds?.includes(f.id) &&
    (f.kind === 'availability' ? f.unavailableDates.includes(task.start)
      : (!f.taskId || f.taskId === task.id) && (!f.sourceId || f.sourceId === task.sourceId))));
}

function candidates(input) {
  return input.sources.filter(s => s.allowCreate || hasNewFeedback(s, input))
    .sort((a,b) => Number(hasNewFeedback(b,input)) - Number(hasNewFeedback(a,input)) ||
      String(a.due || '9999').localeCompare(String(b.due || '9999')) || a.id.localeCompare(b.id));
}

// All current tasks contribute to the daily load, even when we send just the
// records relevant to this model request. The writer receives the full snapshot.
function modelContext(input, sources) {
  const ids = new Set(sources.map(s => s.id));
  const executions = input.executions.filter(t => ids.has(t.sourceId));
  const taskIds = new Set(executions.map(t => t.id));
  // Keep the latest progress for each target and the active availability notice
  // for each day. The full history remains available to the validator.
  const effective = new Map();
  for (const f of input.feedback) {
    if (f.kind === 'availability') {
      for (const date of f.unavailableDates) {
        if (date >= input.today && date <= input.horizon) effective.set('date:'+date, f);
      }
    } else if (ids.has(f.sourceId) || taskIds.has(f.taskId)) {
      effective.set('progress:'+ (f.taskId || f.sourceId), f);
    }
  }
  const feedback = [...new Set(effective.values())];
  return {today:input.today, horizon:input.horizon, timezone:input.timezone,timetable:input.timetable,
    sources:sources.map((source,index) => ({...source,decisionKey:'assignment'+(index+1),
      createOnly:source.allowCreate === true && !executions.some(t => t.sourceId===source.id) &&
        !input.feedback.some(f => f.kind==='progress' && f.sourceId===source.id)})), executions,
    days:input.days, calendar:input.calendar, slots:input.slots, feedback, domainState:input.domainState};
}

async function fingerprint(value) {
  const digest = await crypto.subtle.digest('SHA-256',encoder.encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join('');
}

async function askModel(ai, context, correction) {
  if (!ai || typeof ai.run !== 'function') throw new Error('ai_binding_missing');
  const text = JSON.stringify(context);
  if (encoder.encode(text).length > 19000) throw new Error('single_batch_context_too_large');
  const response = await ai.run(MODEL,{messages:[
    {role:'system',content:plannerInstructions + (correction ? '\nYour previous response failed validation with ' + correction + '. Recompute the requested plan from the input.' : '')},
    {role:'user',content:text}
  ], response_format:{type:'json_schema',json_schema:decisionSchema(context.sources)}, max_tokens:2400, temperature:0.12});
  const result = response?.response;
  if (typeof result === 'string') {
    try { return JSON.parse(result); } catch { throw new Error('model_json_invalid'); }
  }
  if (result && typeof result === 'object' && !Array.isArray(result)) return result;
  throw new Error('model_result_missing');
}

// Retain complete, valid decisions even if the provider overlooks another assignment.
// Validate the combined actions against shared capacity, feedback and existing tasks.
function checkDecisions(input, sources, reply) {
  const decisions = unpackDecisions(sources,reply);
  function combined(rows) {
    const scoped = {...input,sources:rows.map(row => row.source)};
    const blocked = rows.flatMap(row => row.blocked);
    const actions = validatePlan(scoped,{actions:rows.flatMap(row => row.actions),blocked});
    return {scoped,actions,blocked};
  }
  if (!decisions.length) throw Error('cloud_ai_missing_source_disposition');
  try { return combined(decisions); }
  catch (error) {
    if (decisions.length < 2 || !/^cloud_ai_[a-z_]+$/.test(error.message)) throw error;
    const accepted = [];
    let plan;
    for (const row of decisions) {
      try { plan = combined([...accepted,row]); accepted.push(row); }
      catch (invalid) { if (!/^cloud_ai_[a-z_]+$/.test(invalid.message)) throw invalid; }
    }
    if (!accepted.length) throw error;
    return plan;
  }
}

// Only replace an explicitly generic refusal. A specific obstacle from the
// model (for example a group dependency or an in-class requirement) stands.
function unspecifiedReason(reason) {
  return /^(?:unknown|unspecified|n\/?a|insufficient (?:information|details?)|(?:missing|no|insufficient) (?:assignment )?(?:instructions?|details?)|(?:信息|资料|细节)不足|缺少(?:具体)?(?:作业)?(?:说明|信息|详情)|未提供(?:具体)?(?:作业)?(?:要求|说明))[.!。！]?$/i.test(reason.trim());
}

// A bounded first pass on a verified title is useful even if inference failed.
// Do not guess completion, teacher requirements, feedback, or permission to edit.
function boundedSchoolPlan(input,sources,plan) {
  const originals = plan?.scoped.sources || [];
  let actions = plan?.actions || [];
  const modelCount = actions.length;
  let blocked = plan?.blocked || [];
  const reviewed = new Map(originals.map(s => [s.id,s]));
  let fallbackSources = 0;
  for (const source of sources) {
    const reason = blocked.find(row => row.sourceId===source.id);
    const resolvedScope = source.confirmedPersonalWork && /(?:classroom|classwork|in[ -]class|participation|attendance|课内|课外|课堂)/i.test(reason?.reason || '');
    const conditionalRubric = source.requiresRubric && /(?:rubric|self[ -]scor|FRQ|评分标准|自评)/i.test(reason?.reason || '');
    if (plan && (!reason || (!unspecifiedReason(reason.reason) && !resolvedScope && !conditionalRubric))) continue;
    if (!source.createOnly || source.domain!=='school' || !source.due || !source.title?.trim() ||
        input.executions.some(t => t.sourceId===source.id) ||
        input.feedback.some(f => f.kind==='progress' && f.sourceId===source.id)) continue;
    const text = source.title+' '+(source.instructions || '');
    if (/\bin[- ]class\b|\bduring class\b|课堂(?:内|上)|课内完成/i.test(text)) continue;
    const parts = source.title.match(/\b(worksheets?|practices?)\s*(\d{1,3})\s*(?:&|and|、)\s*(\d{1,3})\b/i);
    const agenda = parts ? [parts[2],parts[3]].map(n => parts[1]+' '+n) : [''];
    const stages = [];
    for (const part of agenda) {
      const day = input.days.find(d => d.date>=(source.notBefore||input.today) &&
        (d.date<source.due || (source.confirmedPersonalWork && d.date===source.due)) && !d.unavailable &&
        !input.feedback.some(f => f.kind==='availability' && f.unavailableDates.includes(d.date)) &&
        !stages.some(a => a.date===d.date) &&
        d.budgetMinutes-d.scheduledMinutes-actions.filter(a => a.date===d.date).reduce((sum,a)=>sum+a.minutes,0)>=10);
      if (!day) break;
      const reserved = actions.filter(a => a.date===day.date).reduce((sum,a)=>sum+a.minutes,0);
      stages.push({domain:'school',sourceId:source.id,taskId:null,feedbackId:null,stage:'part-'+(stages.length+1),
        date:day.date,minutes:Math.min(25,day.budgetMinutes-day.scheduledMinutes-reserved),
        title:part ? source.title+' · '+part : source.title,
        detail:'按已有作业说明完成本次可做的部分，记录剩余进度。'});
    }
    if (!stages.length) continue;
    const candidateActions = [...actions,...stages];
    const candidateBlocks = blocked.filter(row => row.sourceId!==source.id);
    const candidateSources = [...reviewed.values()].filter(s => s.id!==source.id).concat(source);
    try { validatePlan({...input,sources:candidateSources},{actions:candidateActions,blocked:candidateBlocks}); }
    catch (error) { if (!/^cloud_ai_[a-z_]+$/.test(error.message)) throw error; continue; }
    actions = candidateActions;
    blocked = candidateBlocks;
    reviewed.set(source.id,source);
    fallbackSources++;
  }
  // Persist model actions in their original order. Interleave only the new
  // fallback stages so the first two writes can cover two different assignments.
  if (fallbackSources>1) {
    actions = actions.slice(0,modelCount).concat(actions.slice(modelCount).sort((a,b) => a.stage.localeCompare(b.stage)));
  }
  return {scoped:{...input,sources:[...reviewed.values()]},actions,blocked,fallbackSources};
}

const unusableDecision = error => /^(?:cloud_ai_[a-z_]+|model_json_invalid|model_result_missing)$/.test(error?.message || '');

export async function runHourly({env, storage, read = loadInputs, infer = askModel,
  recover = recoverActions, apply = applyActions, roll = rollLoadedExecution, clock = () => new Date()}) {
  if (env.PLANNER_ENABLED !== 'true') return {status:'disabled'};
  if (!env.TICKTICK_TOKEN || !env.STUDENT_PROFILE) throw new Error('planner_setup_incomplete');
  let latest;
  async function refresh() {
    latest = await read({token:env.TICKTICK_TOKEN,profile:env.STUDENT_PROFILE,
      progressState:await storage.get('training-progress'),now:clock().toISOString()});
    if (!latest?.snapshot?.receipt?.complete) throw new Error('reader_incomplete');
    if (latest.progressState) await storage.put('training-progress',latest.progressState);
    return latest;
  }
  const writer = {storage,token:env.TICKTICK_TOKEN,refresh};
  const recovered = await recover(writer);
  if (recovered) return {status:recovered.status, phase:'recovery', writes:recovered,
    schoolRecordsHeld:latest?.input?.mirrorCoverage?.held};

  if (!latest) await refresh();
  const uncertain = await uncertainCount(storage);
  // The same Durable Object owns both date rollover and model edits. Finish or
  // quarantine queued writes first, then reread dates after a verified rollover.
  const rollover = uncertain ? {moved:0} : await roll({token:env.TICKTICK_TOKEN,
    profile:latest.snapshot.profile,loaded:latest,storage,now:clock().getTime()});
  if (rollover.moved) await refresh();
  const {input,snapshot} = latest;
  const all = candidates(input);
  const receipt = {sourcesRead:snapshot.receipt.sources_read, eligible:all.length, uncertain, rolled:rollover.moved,
    schoolRecordsExamined:input.mirrorCoverage?.examined, schoolRecordsHeld:input.mirrorCoverage?.held,
    upstreamSyncVerified:input.mirrorCoverage?.latestUpstreamSyncVerified,
    feedbackIssues:input.feedbackIssues?.length || 0};
  if (!all.length) return {status:uncertain ? 'partial' : 'no_eligible_changes',...receipt};

  // Prefer items the worker has never evaluated with these facts. Include blocked
  // items again after three hours so an earlier inconclusive answer isn't permanent.
  const seen = await storage.get('ai-reviews') || {};
  const outstanding = [];
  const observedAt = clock().getTime();
  const nextSeen = {};
  for (const source of all) {
    const single = modelContext(input,[source]);
    const sig = await fingerprint(single);
    const prev = Object.hasOwn(seen,source.id) ? seen[source.id] : null;
    if (prev) nextSeen[source.id] = prev;
    if (!prev || sig !== prev.sig || !prev.at || observedAt - prev.at >= 10800000)
      outstanding.push({source,sig,seenAt:prev?.sig === sig ? (prev.at || prev.attempted || 0) : 0});
  }
  if (!outstanding.length) return {status:uncertain ? 'partial' : 'already_reviewed',...receipt};
  outstanding.sort((a,b) => a.seenAt - b.seenAt);
  let selected = outstanding.slice(0,BATCH_SIZE);
  let batch = modelContext(input,selected.map(x => x.source));
  while (selected.length > 1 && encoder.encode(JSON.stringify(batch)).length > 19000) {
    selected = selected.slice(0,-1);
    batch = modelContext(input,selected.map(x => x.source));
  }
  // Rotate past an oversized or invalid batch on the next wake. An attempted
  // review still needs a confirmed, valid decision before it is cached.
  for (const {source,sig} of selected) nextSeen[source.id] = {sig,attempted:observedAt};
  await storage.put('ai-reviews',nextSeen);
  let plan;
  let rejected;
  try { plan = checkDecisions(input,batch.sources,await infer(env.AI,batch)); }
  catch (error) {
    if (!unusableDecision(error)) throw error;
    // If the entire batch is unusable, dedicate the single correction call to the
    // most urgent outstanding source. Other sources remain eligible on the next wake.
    const focus = selected[0];
    const retry = modelContext(input,[focus.source]);
    if (selected.length > 1) {
      nextSeen[focus.source.id].attempted = Math.max(clock().getTime(),observedAt+1);
      await storage.put('ai-reviews',nextSeen);
    }
    try { plan = checkDecisions(input,retry.sources,await infer(env.AI,retry,error.message)); }
    catch (second) {
      if (!unusableDecision(second)) throw second;
      rejected = second;
    }
  }
  const {scoped,actions,blocked,fallbackSources} = boundedSchoolPlan(input,batch.sources,plan);
  if (!scoped.sources.length && rejected) throw rejected;
  const reviewed = new Set(scoped.sources.map(source => source.id));
  const deferred = selected.length - reviewed.size;
  const result = actions.length ? await apply({...writer,actions,blocked,input:scoped,snapshot}) : null;
  if (!result || ['applied','complete','confirmed','noop'].includes(result.status)) {
    for (const {source,sig} of selected) {
      if (reviewed.has(source.id)) nextSeen[source.id] = {sig,at:observedAt};
    }
    await storage.put('ai-reviews',nextSeen);
  }
  return {status:(uncertain || deferred) ? 'partial' : result?.status || (blocked.length ? 'needs_evidence' : 'reviewed'), ...receipt,
    reviewed:reviewed.size, queued:outstanding.length-reviewed.size, deferred, blocked:blocked.length, fallbackSources,
    proposed:actions.length, writes:result};
}

// A single named Durable Object serializes writer runs. The public Worker has
// no HTTP entry point for running the planner, viewing a plan or writing feedback.
export class Planner {
  constructor(ctx,env) { this.storage=ctx.storage; this.env=env; this.running=null; }
  async fetch(request) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/cron') return new Response(null,{status:404});
    if (this.running) return Response.json({status:'in_progress'});
    this.running=this.execute();
    try { const result=await this.running; return Response.json(result,{status:result.status==='failed'?503:200}); }
    finally { this.running=null; }
  }
  async execute() {
    const time = new Date().toISOString();
    let receipt;
    try { receipt = await runHourly({env:this.env,storage:this.storage}); }
    catch (e) {
      const message = String(e?.message || '');
      // Only fixed machine codes are published. SDK errors can contain data sent to a provider.
      const code = /^[a-z][a-z0-9_]{1,70}$/.test(message) ? message :
        (e?.status===429 || /quota|neuron|rate limit/i.test(message) ? 'quota_or_rate_limit' : 'service_or_model_error');
      receipt={status:'failed',code};
    }
    await this.storage.put('last-receipt',{time,...receipt});
    console.log(JSON.stringify({time,...receipt}));
    return receipt;
  }
}
export default {
  fetch() { return new Response(null,{status:404}); },
  async scheduled(_event,env) {
    if (env.PLANNER_ENABLED !== 'true') return;
    const projects=studentProfile(env.STUDENT_PROFILE).projects;
    const stub = env.PLANNER.get(env.PLANNER.idFromName('study-plan:'+projects.school));
    const result=await stub.fetch('https://planner.internal/cron',{method:'POST'});
    if (!result.ok) throw new Error('planner_run_failed');
  }
};
