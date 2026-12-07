import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {rolloverPatch,rollLoadedExecution} from '../rollover.mjs';
import {section,SOURCE,CATALOG} from '../markers.mjs';

const marked={domain:'school',sourceId:'sourceTask',stage:'part-1',minutes:25,writeId:'synthetic-write'};
const note='--- cloud-ai-work.v1 ---\nreview\n'+section('cloud-ai-plan.v1',marked)+'\n--- /cloud-ai-work.v1 ---';
const task={id:'exec',projectId:'work',title:'my session',content:note,timeZone:'Europe/London',status:0,isAllDay:true,
  startDate:'2030-03-29T00:00:00Z',dueDate:'2030-03-29T00:00:00Z'};
const source={id:'jupiter:fixture:7',course:'Art',title:'Worksheet 4',kind:'assignment',source_assignment_id:'7',
  source_evidence_scope:'assignment_facts_only',mirror_scope:'scope',present_in_latest_complete_scan:true,
  source_evidence:{identity:{school_id:'3',school_year:'2030',course:'Art',jupiter_assignment_id:'7'},
    cloud_observation:{title:'Worksheet 4',course:'Art',jupiter_assignment_id:'7',status:{},raw_assignment:{}}}};
const refs=new Map([['sourceTask',source]]);
test('only unfinished cloud work rolls; preserves local day over daylight saving',()=>{
  const move = t=>rolloverPatch(t,'school','2030-04-02','Europe/London',refs,new Set());
  assert.deepEqual(move(task),{startDate:'2030-04-02T00:00:00+01:00',dueDate:'2030-04-02T00:00:00+01:00'});
  for(const patch of [{status:2},{isAllDay:false},{repeatFlag:'RRULE:FREQ=WEEKLY'},{content:'personal work'}])
    assert.equal(move({...task,...patch}),null);
  const graded=structuredClone(source);graded.source_evidence.cloud_observation.raw_assignment.score=0;
  assert.equal(rolloverPatch(task,'school','2030-04-02',task.timeZone,new Map([['sourceTask',graded]]),new Set()),null);
  const alias=structuredClone(graded);alias.id='jupiter:fixture:8';alias.source_assignment_id='8';
  alias.source_evidence.identity.jupiter_assignment_id='8';alias.source_evidence.cloud_observation.jupiter_assignment_id='8';
  assert.equal(rolloverPatch(task,'school','2030-04-02',task.timeZone,new Map([...refs,['alias',alias]]),new Set()),null);
});
test('verified owned stage uses one GET / POST / GET; two hourly runs do not duplicate',async()=>{
  let remote=structuredClone(task);
  const key='ai-stage:school:sourceTask:part-1';
  const saved=new Map([[key,{id:task.id,state:'confirmed',noteHash:createHash('sha256').update(JSON.stringify(note)).digest('hex'),
    startMs:Date.parse(task.startDate),dueMs:Date.parse(task.dueDate)}]]);
  const storage={get:async k=>saved.get(k),put:async(k,v)=>saved.set(k,v)};
  const scope='scope';
  const sourceTask={id:'sourceTask',status:0,content:section(SOURCE,source)};
  const src={tasks:[sourceTask,{id:'handshake',status:0,content:section(CATALOG,{state:'ready',scopeHash:scope})}]};
  const profile={projects:{school:'work',source:'raw',calendar:'cal',feedback:'feed'},timezone:'Europe/London'};
  const calls=[];
  const fetchImpl=async(url,{method,body})=>{
    calls.push(method);
    if(method==='POST'){const patch=JSON.parse(body);assert.deepEqual(Object.keys(patch).sort(),['dueDate','id','projectId','startDate']);remote={...remote,...patch};}
    return Response.json(remote);
  };
  const run=()=>rollLoadedExecution({profile,token:'fake-token',storage,fetchImpl,now:Date.parse('2030-04-02T03:00:00Z'),
    loaded:{snapshot:{projects:{source:src,school:{tasks:[structuredClone(remote)]}}},feedbackProject:{tasks:[]}}});
  assert.equal((await run()).moved,1);assert.equal((await run()).moved,0);
  assert.deepEqual(calls,['GET','POST','GET']);assert.equal(saved.get(key).dueMs,Date.parse(remote.dueDate));
  assert.equal(remote.title,task.title);assert.equal(remote.status,0);
});
