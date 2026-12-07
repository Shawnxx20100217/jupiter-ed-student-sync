import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { runHourly } from '../worker.mjs';
import { validatePlan } from '../plan.mjs';
import {profile,IDS,readCloudMarker} from './fixtures.mjs';
import { applyActions, recoverActions } from '../writer.mjs';

const today='2031-04-04', first='2031-04-05', second='2031-04-06', due='2031-04-07';
const source={domain:'school',id:'src1',title:'写作作业',course:'Art',due,
  instructions:'先写初稿，再修改定稿',allowCreate:true};
const draft={domain:'school',sourceId:source.id,taskId:null,stage:'part-1',date:first,minutes:30,
  title:'写作作业 · 初稿',detail:'先列要点并完成初稿。',feedbackId:null};
const revise={...draft,stage:'part-2',date:second,title:'写作作业 · 修改',detail:'参照初稿修改。'};

function actionFields(action) {
  const {stage,date,minutes,title,detail} = action;
  return {stage,date,minutes,title,detail};
}
function setup({budgetMinutes=60, sourceDetails={}, feedback=[]}={}) {
  const values=new Map(), docs=new Map(), calls=[];
  const storage={
    get:async key=>structuredClone(values.get(key)),
    put:async (key,value)=>{values.set(key,structuredClone(value));},
    delete:async key=>values.delete(key),
    list:async ({prefix=''}={})=>new Map([...values].filter(([k])=>k.startsWith(prefix)).map(([k,v])=>[k,structuredClone(v)]))
  };
  const read=async ({token,profile:settings,now})=>{
    assert.equal(token,'synthetic-token'); assert.equal(settings,profile);
    calls.push('read');
    const tasks=[...docs.values()].map(x=>structuredClone(x));
    const executions=tasks.map(t=>{
      const m=readCloudMarker(t);
      return {id:t.id,domain:'school',sourceId:m.sourceId,stage:m.stage,title:t.title,start:t.startDate.slice(0,10),
        minutes:m.minutes,appliedFeedbackIds:m.appliedFeedbackIds,status:t.status};
    });
    return {input:{timezone:profile.timezone,timetable:profile.timetable,today,now,horizon:due,sources:[{...source,...sourceDetails,allowCreate:!tasks.length}],feedback,feedbackIssues:[],
      days:[today,first,second,due].map(date=>({date,budgetMinutes,
        scheduledMinutes:executions.filter(e=>e.start===date).reduce((n,e)=>n+e.minutes,0)})),
      executions,calendar:[],slots:[],domainState:{}},snapshot:{profile,receipt:{complete:true,sources_read:6},
      projects:{school:{tasks}},history:{school:[]}}};
  };
  const fetchImpl=async (url,init)=>{
    const path=new URL(url).pathname.replace('/open/v1','');
    if (init.method==='POST' && path==='/task') {
      calls.push('create'); const body=JSON.parse(init.body);
      const item={...body,id:'created'+(docs.size+1),status:0}; docs.set(item.id,item); return Response.json(item);
    }
    const id=path.split('/').at(-1);
    if (init.method==='GET' && path==='/project/'+IDS.school+'/task/'+id && docs.has(id)) {
      calls.push('verify'); return Response.json(docs.get(id));
    }
    throw Error('unexpected_ticktick_operation');
  };
  let output={assignment1:{actions:[draft,revise].map(actionFields),blockedReason:null}};
  const env={PLANNER_ENABLED:'true',TICKTICK_TOKEN:'synthetic-token',STUDENT_PROFILE:profile,
    AI:{run:async (_model,request)=>{
      calls.push('infer');
      const context=JSON.parse(request.messages.find(m => m.role==='user').content);
      const schema=request.response_format.json_schema;
      assert.deepEqual(schema.required, context.sources.map(s => s.decisionKey));
      if (context.executions.length===0 && context.feedback.length===0) {
        for (const s of context.sources) {
          const fields=schema.properties[s.decisionKey].properties.actions.items;
          assert.deepEqual([...fields.required].sort(),['date','detail','minutes','stage','title']);
          assert.equal(fields.additionalProperties,false);
        }
      }
      return {response:JSON.stringify(typeof output === 'function' ? output(context) : output)};
    }}};
  const args={env,storage,read,roll:async()=>({moved:0}),clock:()=>new Date('2031-04-04T03:00:00Z'),
    recover:p=>recoverActions({...p,fetchImpl}),apply:p=>applyActions({...p,fetchImpl})};
  return {args,calls,values,docs,output:value=>{output=value;}};
}

test('a scheduled invocation plans a school assignment over two study days before the deadline, writes both, and exact-reads both',async()=>{
  const f=setup(); const result=await runHourly(f.args);
  assert.equal(result.sourcesRead,6);
  assert.equal(result.fallbackSources,0);
  assert.equal(result.writes.created,2);
  assert.deepEqual([...f.docs.values()].map(t=>[t.projectId,t.startDate.slice(0,10),readCloudMarker(t).stage]),
    [[IDS.school,first,'part-1'],[IDS.school,second,'part-2']]);
  assert.deepEqual(f.calls.filter(x=>['create','verify'].includes(x)),['create','verify','create','verify']);
  const next=await runHourly(f.args);
  assert.equal(next.status,'no_eligible_changes');
  assert.equal(f.calls.filter(x=>x==='infer').length,1);
  assert.equal(f.docs.size,2);
});

test('incomplete source reads fail before inference or writes, and paused deployments perform no reads',async()=>{
  const f=setup();
  const paused=await runHourly({...f.args,env:{...f.args.env,PLANNER_ENABLED:'false'}});
  assert.equal(paused.status,'disabled'); assert.deepEqual(f.calls,[]);
  await assert.rejects(runHourly({...f.args,read:async()=>({snapshot:{profile,receipt:{complete:false}}})}),/reader_incomplete/);
  assert.deepEqual(f.calls,[]);
});

test('prior unfinished writes take precedence over a new model result',async()=>{
  const f=setup();
  const result=await runHourly({...f.args,recover:async()=>({status:'partial',pending:1})});
  assert.equal(result.phase,'recovery'); assert.equal(result.writes.pending,1); assert.deepEqual(f.calls,[]);
});

test('a specific blocked school source is revisited only after evidence changes or the review expires',async()=>{
  const f=setup(); f.output({assignment1:{actions:[],blockedReason:'缺少具体分工'}});
  const blocked=await runHourly(f.args);
  assert.equal(blocked.status,'needs_evidence');
  assert.equal(blocked.fallbackSources,0);
  assert.equal(blocked.writes,null);
  assert.equal(f.docs.size,0);
  assert.equal((await runHourly(f.args)).status,'already_reviewed');
  const changed=async p=>{const state=await f.args.read(p);state.input.sources[0].instructions+='；已确认自己负责两段。';return state;};
  f.output({assignment1:{actions:[draft,revise].map(actionFields),blockedReason:null}});
  assert.equal((await runHourly({...f.args,read:changed})).writes.created,2);
});

test('a missing assignment decision is deferred while a valid decision is written and read back',async()=>{
  const f=setup();
  const other={...source,id:'src2',title:'微积分作业'};
  const read=async p=>{
    const state=await f.args.read(p);
    state.input.sources.push(other);
    return state;
  };
  f.output({assignment1:{actions:[actionFields(draft)],blockedReason:null}});
  const result=await runHourly({...f.args,read});
  assert.equal(result.status,'partial');
  assert.equal(result.writes.created,1);
  assert.equal(result.reviewed,1); assert.equal(result.queued,1); assert.equal(result.deferred,1);
  assert.equal(f.docs.size,1); assert.equal(readCloudMarker([...f.docs.values()][0]).sourceId,source.id);
  assert.ok(f.values.get('ai-reviews')[source.id].at);
  assert.equal(f.values.get('ai-reviews')[other.id].at,undefined);
  assert.deepEqual(f.calls.filter(x=>['create','verify'].includes(x)),['create','verify']);
});

test('after an unusable batch the correction targets one assignment and never trusts a spoofed source ID',async()=>{
  const f=setup(), asked=[];
  const read=async p=>{
    const state=await f.args.read(p);
    state.input.sources.push({...source,id:'src2'});
    return state;
  };
  f.output(context=>{
    asked.push(context.sources.map(s => s.id));
    if (context.sources.length===2) return {assignment2:{actions:[draft],blockedReason:null}};
    return {assignment1:{actions:[actionFields(draft)],blockedReason:null}};
  });
  const result=await runHourly({...f.args,read});
  assert.deepEqual(asked,[[source.id,'src2'],[source.id]]);
  assert.equal(result.writes.created,1); assert.equal(result.deferred,1);
  assert.equal(readCloudMarker([...f.docs.values()][0]).sourceId,source.id);
});

test('valid groups still share the same daily budget',async()=>{
  const f=setup();
  const read=async p=>{
    const state=await f.args.read(p);
    state.input.sources.push({...source,id:'src2'});
    return state;
  };
  const row={actions:[actionFields({...draft,minutes:40})],blockedReason:null};
  f.output({assignment1:row,assignment2:row});
  const result=await runHourly({...f.args,read});
  assert.equal(result.reviewed,1); assert.equal(result.deferred,1);
  assert.equal(result.writes.created,1);
});

test('when both model decisions are unusable, write one bounded block for an eligible named assignment',async()=>{
  const f=setup({sourceDetails:{title:'Studio Design 2',instructions:''}});
  f.output({assignment1:{actions:[],blockedReason:null}});
  const result=await runHourly(f.args);
  assert.equal(f.calls.filter(x=>x==='infer').length,2);
  assert.equal(result.fallbackSources,1);
  assert.equal(result.writes.created,1);
  assert.deepEqual(f.calls.filter(x=>['create','verify'].includes(x)),['create','verify']);
  const [task]=f.docs.values(), marker=readCloudMarker(task);
  assert.equal(marker.sourceId,source.id);
  assert.equal(marker.stage,'part-1');
  assert.ok(marker.minutes>0 && marker.minutes<=25);
  assert.ok(task.title.includes('Studio Design 2'));
  assert.ok(task.startDate.slice(0,10)>=today && task.startDate.slice(0,10)<due);
  await runHourly(f.args);
  assert.equal(f.docs.size,1);
});

test('generic missing instructions do not prevent a study block for a verified named source',async()=>{
  const f=setup({sourceDetails:{title:'Studio Design 2',instructions:''}});
  f.output({assignment1:{actions:[],blockedReason:'缺少具体作业说明'}});
  const result=await runHourly(f.args);
  assert.equal(result.fallbackSources,1);
  assert.equal(result.writes.created,1);
  assert.equal(readCloudMarker([...f.docs.values()][0]).sourceId,source.id);
});

test('invalid decisions with no available capacity cannot create study work',async()=>{
  const f=setup({budgetMinutes:0});
  f.output({assignment1:{actions:[],blockedReason:null}});
  await assert.rejects(runHourly(f.args),/cloud_ai_missing_source_disposition/);
  assert.equal(f.docs.size,0);
  assert.equal(f.calls.filter(x=>x==='infer').length,2);
});

test('source-specific progress must not be replaced by a generic new study block',async()=>{
  const f=setup({feedback:[{kind:'progress',id:'feedback1',sourceId:source.id,
    taskId:null,remainingMinutes:8}]});
  f.output({assignment1:{actions:[],blockedReason:'缺少具体作业说明'}});
  const result=await runHourly(f.args);
  assert.equal(result.status,'needs_evidence');
  assert.equal(result.fallbackSources,0);
  assert.equal(result.writes,null);
  assert.equal(f.docs.size,0);
});

test('an existing task with new feedback cannot receive a default replacement or duplicate',async()=>{
  const feedback=[];
  const f=setup({feedback});
  await runHourly(f.args);
  const before=structuredClone([...f.docs.values()]);
  feedback.push({kind:'progress',id:'feedback1',taskId:before[0].id,sourceId:source.id,remainingMinutes:8});
  f.output({assignment1:{actions:[],blockedReason:'缺少具体作业说明'}});
  const result=await runHourly(f.args);
  assert.equal(result.status,'needs_evidence');
  assert.equal(result.fallbackSources,0);
  assert.equal(result.writes,null);
  assert.deepEqual([...f.docs.values()],before);
});

test('validator rejects concentrating both stages on deadline day when earlier capacity exists',async()=>{
  const f=setup(), {input}=await f.args.read({token:'synthetic-token',profile,now:'2031-04-04T03:00:00Z'});
  assert.throws(()=>validatePlan(input,{actions:[{...draft,date:due},{...revise,date:due}],blocked:[]}),/earlier_study_day_available/);
});

test('public fetch cannot start a plan or return student data',async()=>{
  assert.equal((await worker.fetch(new Request('https://example.com/cron',{method:'POST'}))).status,404);
});

test('a conditional self-score respects the last FRQ date even when the rubric has not been published',async()=>{
  const f=setup({sourceDetails:{title:'Studio 3 FRQ - Self Score',notBefore:due,afterSourceId:'frq-source',
    confirmedPersonalWork:true,requiresRubric:true}});
  const {input}=await f.args.read({token:'synthetic-token',profile,now:'2031-04-04T03:00:00Z'});
  assert.throws(()=>validatePlan(input,{actions:[draft],blocked:[]}),/source_or_date_invalid/);
  assert.doesNotThrow(()=>validatePlan(input,{actions:[{...draft,date:due}],blocked:[]}));
  f.output({assignment1:{actions:[],blockedReason:'等待 FRQ 评分标准'}});
  const actual=await runHourly(f.args);
  assert.equal(actual.writes.created,1);
  const [task]=f.docs.values();
  assert.equal(task.startDate.slice(0,10),due);
  assert.match(task.content,/评分标准/);
});


test('the serialized run refreshes its plan after verified rollover and skips rollover during pending recovery', async()=>{
  const f=setup(), events=[];
  const read=async args=>{events.push('load');return f.args.read(args);};
  const cfg={...f.args,read,roll:async ({storage,loaded,profile:settings})=>{
    events.push('roll'); assert.equal(storage,f.args.storage); assert.equal(loaded.snapshot.profile,settings);
    return {moved:1};
  }};
  const r=await runHourly(cfg);
  assert.deepEqual(events.slice(0,3),['load','roll','load']);
  assert.equal(r.rolled,1);
  events.length=0;
  const recover=async()=>({status:'partial',recovered:1});
  assert.equal((await runHourly({...cfg,recover})).phase,'recovery');
  assert.deepEqual(events,[]);
});
