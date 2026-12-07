import test from 'node:test';
import assert from 'node:assert/strict';
import { applyActions, recoverActions } from '../writer.mjs';
import {profile,IDS,readCloudMarker} from './fixtures.mjs';
import { projectInputs } from '../inputs.mjs';

const clone = structuredClone;
const today='2031-04-04';
const source={id:'s',domain:'school',due:'2031-04-11',title:'Creative Worksheet',instructions:'Worksheets 3 and 4',allowCreate:true};
const baseAction={domain:'school',sourceId:'s',taskId:null,stage:'part-1',date:'2031-04-05',minutes:20,
  title:'Worksheet 3',detail:'整理第三份练习',feedbackId:null};
function fixture(domain='school',assignment=source) {
  const docs=new Map(),data=new Map(),posts=[];
  const storage={get:async k=>clone(data.get(k)),put:async(k,v)=>{data.set(k,clone(v));},delete:async k=>data.delete(k)};
  let throwPost=false, feedback=[];
  const fetchImpl=async (url,opts) => {
    const route=new URL(url).pathname.replace('/open/v1/','');
    if(opts.method==='GET') {
      const id=route.split('/').at(-1);
      return Response.json(clone(docs.get(id)),{status:docs.has(id)?200:404});
    }
    const p=JSON.parse(opts.body);
    posts.push(clone(p));
    const id=p.id || 'new'+posts.length;
    docs.set(id,{...(docs.get(id) || {id,status:0,priority:0}),...clone(p)});
    if (throwPost) {throwPost=false;throw Error('lost_connection');}
    return Response.json(clone(docs.get(id)));
  };
  const refresh=async () => {
    const tasks=[...docs.values()];
    const snapshot={profile,projects:{[domain]:{tasks:clone(tasks)}},history:{[domain]:[]}};
    const executions=tasks.map(t=>{const m=readCloudMarker(t);
      const target=!m && feedback.find(f=>f.kind==='progress' && f.taskId===t.id);
      return {id:t.id,domain,status:t.status,adoptable:!!target,
      title:t.title,start:t.startDate?.slice(0,10),end:t.dueDate?.slice(0,10),sourceId:m?.sourceId || target?.sourceId,
      stage:m?.stage || (target?(domain==='school'?'part-1':'work'):null),minutes:m?.minutes ?? 30,appliedFeedbackIds:m?.appliedFeedbackIds||[]};});
    const input={timezone:profile.timezone,today,now:today+'T10:00:00+08:00',sources:[{...assignment,domain,allowCreate:tasks.length===0}],
      executions,feedback:clone(feedback),days:Array.from({length:7},(_,n)=>{
        const date='2031-04-'+String(4+n).padStart(2,'0');
        return {date,budgetMinutes:80,scheduledMinutes:executions.filter(e=>e.start===date).reduce((a,e)=>a+e.minutes,0)};
      })};
    return {input,snapshot};
  };
  const params={refresh,token:'mock',fetchImpl,storage};
  return {docs,posts,data,loseReply:()=>{throwPost=true;},feedback:v=>{feedback=v;},refresh,params,
    apply:async actions=>applyActions({...params,...await refresh(),actions})};
}
test('split survives hourly boundary without duplicating stages',async()=>{
  const f=fixture();
  const r=await f.apply([baseAction,{...baseAction,stage:'part-2',date:'2031-04-06'},{...baseAction,stage:'part-3',date:'2031-04-07'}]);
  assert.deepEqual([r.created,r.pending],[2,1]);
  const recovered=await recoverActions(f.params);
  assert.deepEqual([recovered.created,recovered.pending,f.posts.length],[1,0,3]);
  assert.deepEqual(f.posts.map(p=>p.title),[
    'Creative Worksheet · 第1段（初排 20 分钟）',
    'Creative Worksheet · 第2段（初排 20 分钟）',
    'Creative Worksheet · 第3段（初排 20 分钟）',
  ]);
  assert.equal(await recoverActions(f.params),null);
});
test('a single school block keeps its estimated minutes and stage visible even with a long source title',async()=>{
  const f=fixture('school',{...source,title:'数学🧮'.repeat(60)});
  const r=await f.apply([{...baseAction,title:'Unverified Q1–7'}]);
  assert.equal(r.created,1);
  const actual=f.docs.get('new1').title;
  assert.ok(actual.length<=180 && actual.isWellFormed());
  assert.ok(actual.startsWith('数学🧮'));
  assert.ok(actual.endsWith('… · 第1段（初排 20 分钟）'));
  assert.ok(!actual.includes('Q1'));
});
test('fresh source hold cancels a pending Drawing stage and still writes unrelated Ceramics after Drawing is archived',async()=>{
  const f=fixture(), feedbackProject={tasks:[]};
  function mirror(id,assignment,course,title) {
    const identity={school_id:'100',school_year:'2031',course,jupiter_assignment_id:assignment};
    const source={id:'jupiter:100:2031:'+assignment,title,course,kind:'assignment',
      source_evidence_scope:'assignment_facts_only',due_date:'2031-04-10',due_precision:'date',
      present_in_latest_complete_scan:true,presence_status:'present',category:'Homework',
      source_evidence:{identity,cloud_observation:{title,course,jupiter_assignment_id:assignment},
        deadline_provenance:{identity_verified:true,course,jupiter_assignment_id:assignment,origin:'todo'}}};
    return {id,projectId:IDS.source,status:0,title,content:'--- jupiter-source.v1 ---\n'+JSON.stringify(source)+'\n--- /jupiter-source.v1 ---'};
  }
  const mirrors=[mirror('drawing','123','Drawing','Design Worksheet 3 & 4'),
    mirror('ceramics','456','Ceramics','Studio Design 2')];
  const refresh=async()=>{
    const snapshot={profile,observedAt:today+'T11:00:00+08:00',receipt:{complete:true},
      projects:Object.fromEntries(Object.entries(IDS).map(([name,id])=>[name,{project:{id},tasks:[]}])),
      history:{school:[],sat:[],toefl:[]}};
    snapshot.projects.source.tasks=clone(mirrors);
    for (const task of f.docs.values()) {
      (task.status===2?snapshot.history.school:snapshot.projects.school.tasks).push(clone(task));
    }
    return {snapshot,input:projectInputs(snapshot,{feedbackProject})};
  };
  const params={...f.params,refresh}, initial=await refresh();
  const actions=[
    {...baseAction,sourceId:'drawing'},
    {...baseAction,sourceId:'drawing',stage:'part-2',date:'2031-04-06'},
    {...baseAction,sourceId:'drawing',stage:'part-3',date:'2031-04-07'},
    {...baseAction,sourceId:'ceramics',title:'Studio Design 2',date:'2031-04-08'}
  ];
  const picked={...initial.input,sources:initial.input.sources.filter(s=>s.domain==='school')};
  const first=await applyActions({...params,snapshot:initial.snapshot,input:picked,actions});
  assert.deepEqual([first.created,first.pending],[2,2]);
  feedbackProject.tasks.push({id:'hold1',status:0,content:JSON.stringify({
    kind:'hold',sourceId:'drawing',text:'这份英语作业已经做完。'
  })});
  // The same hold also filters the source before both completed tasks reach history.
  assert.deepEqual((await refresh()).input.sources.filter(s=>s.domain==='school').map(s=>s.id),['ceramics']);
  for (const task of f.docs.values()) {
    task.status=2;
    task.completedTime=today+'T12:00:00+08:00';
  }
  const archived=clone([...f.docs.values()]);
  const latest=await refresh();
  assert.equal(latest.input.mirrorCoverage.held.user_school_hold,1);
  assert.equal(latest.snapshot.history.school.length,2);
  const next=await recoverActions(params);
  assert.deepEqual([next.created,next.cancelled,next.pending],[1,1,0]);
  assert.deepEqual(f.posts.map(p=>readCloudMarker(p).sourceId),['drawing','drawing','ceramics']);
  assert.deepEqual([...f.docs.values()].filter(t=>t.status===2),archived);
  assert.equal(await recoverActions(params),null);
});

test('lost creation reply is resolved from an exact matching task without repeating POST',async()=>{
  const f=fixture();f.loseReply();
  await assert.rejects(f.apply([baseAction]),/lost_connection/);
  const r=await recoverActions(f.params);
  assert.deepEqual([r.recovered,f.posts.length],[1,1]);
});
test('a self-score note stays conditional on the FRQ and the rubric on first write and on updates',async()=>{
  const f=fixture('school',{...source,requiresRubric:true});
  const action={...baseAction,detail:'评分标准已经开放。'};
  assert.equal((await f.apply([action])).created,1);
  const task=f.docs.get('new1');
  const work=()=>task.content.split('--- cloud-ai-plan.v1 ---')[0];
  assert.match(work(),/先完成对应的 FRQ/);
  assert.match(work(),/等老师的评分标准开放/);
  assert.doesNotMatch(work(),/已经开放/);
  f.feedback([{id:'update1',kind:'progress',taskId:task.id,sourceId:'s',text:'继续自评',remainingMinutes:10}]);
  const update={...action,taskId:task.id,title:task.title,minutes:10,feedbackId:'update1'};
  assert.equal((await f.apply([update])).updated,1);
  assert.match(f.docs.get(task.id).content,/尚未开放就先保留这项待办/);
  assert.equal(f.posts[1].title,undefined);
});
test('a newly discovered rubric requirement invalidates pending unguarded stages',async()=>{
  const changing={...source};
  const f=fixture('school',changing);
  const actions=[baseAction,{...baseAction,stage:'part-2',date:'2031-04-06'},
    {...baseAction,stage:'part-3',date:'2031-04-07'}];
  assert.equal((await f.apply(actions)).pending,1);
  changing.requiresRubric=true;
  const recovered=await recoverActions(f.params);
  assert.equal(recovered.cancelled,1);
  assert.equal(f.posts.length,2);
});
test('progress changes remaining minutes and date only under a confirmed identity; human content wins',async()=>{
  const f=fixture();await f.apply([baseAction]);
  const feedback={id:'feed1',kind:'progress',taskId:'new1',sourceId:'s',text:'还剩十分钟',remainingMinutes:10,unavailableDates:[]};
  f.feedback([feedback]);
  const action={...baseAction,taskId:'new1',title:f.docs.get('new1').title,minutes:10,detail:'只做剩下的一半',date:'2031-04-06',feedbackId:'feed1'};
  const r=await f.apply([action]);assert.equal(r.updated,1);
  assert.deepEqual(Object.keys(f.posts[1]).sort(),['id','projectId','content','dueDate','startDate'].sort());
  assert.equal(readCloudMarker(f.docs.get('new1')).minutes,10);
  f.docs.get('new1').content+='\n我写的备注必须保留。';
  f.feedback([{...feedback,id:'feed2'}]);
  const next=await f.apply([{...action,feedbackId:'feed2'}]);
  assert.equal(next.updated,1);
  assert.equal(f.posts.length,3);
  f.docs.get('new1').content=f.docs.get('new1').content.replace('只做剩下的一半','我改了这一阶段的说明');
  f.feedback([{...feedback,id:'feed3'}]);
  assert.equal((await f.apply([{...action,feedbackId:'feed3'}])).cancelled,1);
  assert.equal(f.posts.length,3);
  assert.match(f.docs.get('new1').content,/我写的备注必须保留/);
});

test('B’s exact progress feedback can adopt an undated existing task, retaining original title, notes and subtasks',async()=>{
  const f=fixture(), original='校内小组会议\n\n继续使用我原来的资料。  ';
  f.docs.set('old',{id:'old',projectId:IDS.school,status:0,title:'Worksheet 3',content:original,
    tags:['ours'],priority:3,items:[{id:'c',title:'My checked item',status:2}],reminders:[]});
  const feedback={id:'b1',kind:'progress',taskId:'old',sourceId:'s',text:'做了一半，还需十分钟',remainingMinutes:10,unavailableDates:[]};
  f.feedback([feedback]);
  const a={...baseAction,taskId:'old',feedbackId:'b1',minutes:10};
  assert.equal((await f.apply([a])).updated,1);
  const adopted=f.docs.get('old');
  assert.ok(adopted.content.startsWith(original+'\n\n--- cloud-ai-work.v1 ---'));
  assert.equal(adopted.title,'Worksheet 3');
  assert.deepEqual(adopted.items,[{id:'c',title:'My checked item',status:2}]);
  assert.equal(readCloudMarker(adopted).minutes,10);
  assert.deepEqual(f.posts.map(p=>[p.id,p.title,p.tags,p.items]),[['old',undefined,undefined,undefined]]);
  // A second user message revises just the generated region even after manual changes.
  adopted.content='新加的个人笔记\n'+adopted.content+'\n课后找老师';
  f.feedback([{...feedback,id:'b2'}]);
  assert.equal((await f.apply([{...a,feedbackId:'b2',date:'2031-04-06'}])).updated,1);
  assert.ok(f.docs.get('old').content.startsWith('新加的个人笔记\n'+original));
  assert.ok(f.docs.get('old').content.endsWith('课后找老师'));
});
test('individual time, recurring task, and unrelated owner cannot be adopted',async()=>{
  for(const extra of [
    {timeZone:'Asia/Shanghai',isAllDay:false,startDate:'2031-04-05T15:00:00+0800',dueDate:'2031-04-05T16:00:00+0800'},
    {repeatFlag:'RRULE:FREQ=WEEKLY'}, {content:'--- foreign-owner.v1 ---\n{}\n--- /foreign-owner.v1 ---'}
  ]) {
    const f=fixture();
    f.docs.set('old',{id:'old',projectId:IDS.school,status:0,title:'Worksheet 3',content:'原始备注',...extra});
    f.feedback([{id:'b1',kind:'progress',taskId:'old',sourceId:'s',text:'还需十分钟',remainingMinutes:10,unavailableDates:[]}]);
    assert.equal((await f.apply([{...baseAction,taskId:'old',feedbackId:'b1',minutes:10}])).cancelled,1);
    assert.equal(f.posts.length,0);
  }
});

test('exact progress can move the original SAT or TOEFL task without creating a second tracker',async()=>{
  for (const domain of ['sat','toefl']) {
    const f=fixture(domain);
    const notes=domain==='sat'?'词汇追踪 Day 7':'planner:type=toefl;mock=14;section=L';
    const title=domain==='sat'?'SAT 词汇追踪':'TOEFL 第3套听力';
    f.docs.set('old',{id:'old',projectId:IDS[domain],title,content:notes,status:0,isAllDay:true,timeZone:'Asia/Shanghai',
      startDate:'2031-04-04T00:00:00+0800',dueDate:'2031-04-04T00:00:00+0800'});
    f.feedback([{id:'b1',kind:'progress',taskId:'old',sourceId:'s',text:'做了一半',remainingMinutes:10,unavailableDates:[]}]);
    const r=await f.apply([{...baseAction,domain,stage:'work',title,taskId:'old',feedbackId:'b1',minutes:10}]);
    assert.equal(r.updated,1);
    assert.equal(f.docs.size,1);
    assert.ok(f.docs.get('old').content.startsWith(notes+'\n'));
    assert.equal(f.docs.get('old').dueDate,'2031-04-05T00:00:00+08:00');
  }
});


test('date rollover recovers a confirmed write after process loss and preserves subsequent manual edits', async()=>{
  const {confirmedRollover,prepareRollover,recordRollover}=await import('../writer.mjs');
  const f=fixture();
  await f.apply([baseAction]);
  const before=f.docs.get('new1'),marker=readCloudMarker(before);
  const prior=await confirmedRollover(f.params.storage,before,marker);
  assert.equal(prior.id,before.id);
  const patch={startDate:'2031-04-06T00:00:00+08:00',dueDate:'2031-04-06T00:00:00+08:00'};
  assert.equal(await confirmedRollover(f.params.storage,{...before,...patch},marker),null);
  await prepareRollover(f.params.storage,marker,prior,patch);
  const after={...before,...patch};
  const resumed=await confirmedRollover(f.params.storage,after,marker);
  assert.equal(resumed.startMs,Date.parse(patch.startDate));
  assert.equal(resumed.rolloverTarget,undefined);
  await recordRollover(f.params.storage,after,marker,resumed);
  assert.equal(await confirmedRollover(f.params.storage,{...after,content:after.content.replace('整理第三份练习','Edited')},marker),null);
});
