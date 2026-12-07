import test from 'node:test';
import assert from 'node:assert/strict';
import stateFixture from '../../tests/helpers/synthetic-state.cjs';
import calendarFixture from '../../tests/helpers/synthetic-calendar.cjs';
import {projection, SOURCE, CALENDAR, CATALOG, parseSection, section} from '../records.mjs';
import {publishMirror} from '../publish.mjs';

const projects={source:'source', calendar:'calendar'};
function plan() {
  const f=stateFixture.fixture();
  calendarFixture.attachObservation(f);
  f.payload.deadline_evidence={schema:'jupiter-deadline-evidence.v1',scope_hash:f.payload.provenance.school_identity.scope_hash,
    timezone:f.config.timezone,observed_at:f.payload.observed_at,records:[
      {origin:'todo',course:f.config.expected_courses[0],jupiter_assignment_id:'910001',label:'Due',due_text:'10/12',
        year_evidence:{kind:'calendar_date_attribute',identity_method:'exact_course_and_numeric_id',raw:'2030-10-12'},
        identity_evidence:{method:'exact_course_dom_container_and_numeric_handler'}}]};
  return projection(f.state(),Date.parse(f.payload.observed_at)+100);
}
function network() {
  const rows=new Map(),stats={writes:0,created:0};
  return {rows,stats,
    async list(id){return structuredClone([...rows.values()].filter(t=>t.projectId===id));},
    async get(project,id){const t=rows.get(id);if(!t||t.projectId!==project)throw Error('missing');return structuredClone(t);},
    async save(projectId,id,body) {
      stats.writes++;
      if(!id){id='task'+(++stats.created);}
      rows.set(id,{...rows.get(id),id,projectId,status:0,...structuredClone(body)});
      return id;
    }};
}
const bySchema=(net,schema)=>[...net.rows.values()].filter(t=>parseSection(t.content,schema));
test('actual public schema, exact To Do proof, no invented year; redacted calendar and grade proof',()=>{
  const x=plan();
  const math=x.sources.find(x=>x.record.course==='Example Mathematics').record;
  assert.equal(math.due_date,'2030-10-12');
  assert.equal(math.source_evidence.deadline_provenance.origin,'todo');
  assert.equal(math.source_evidence.cloud_observation.status.graded,true);
  assert.equal(x.sources.find(x=>x.record.course==='Example Art').record.due_date,null);
  assert.equal(x.days.length,2);
  assert.deepEqual(Object.keys(x.days[0].record.items[0]).sort(),['course','display_text','title']);
  assert(!JSON.stringify(x).includes('Example Student'));
  assert(!JSON.stringify(x).includes('Example Teacher'));
  const text='deadline\n--- /jupiter-source.v1 ---';
  assert.equal(parseSection(section(SOURCE,{text}),SOURCE).text,text);
});
test('stale school data cannot be republished as new',()=>{
  const f=stateFixture.fixture();
  assert.throws(()=>projection(f.state(),Date.parse(f.payload.observed_at)+86400001),/stale/);
});
test('all records verified, no duplicate on repeat, personalized note survives a real update',async()=>{
  const data=plan(), net=network();
  const initial=await publishMirror(net,projects,data);
  assert.deepEqual(initial,{ready:true,changed:4,sources:2,calendarDays:2});
  assert.equal(bySchema(net,CATALOG).length,1);
  const writes=net.stats.writes;
  const quiet=await publishMirror(net,projects,data);
  assert.equal(quiet.changed,0);assert.equal(writes,net.stats.writes);
  const t=bySchema(net,SOURCE)[0]; t.content='My private note\n'+t.content;t.title='My label';t.startDate='2031-01-03';
  data.sequence++;data.sources[0].record.category='Revised';
  await publishMirror(net,projects,data);
  assert.equal(net.rows.get(t.id).title,'My label');assert.equal(net.rows.get(t.id).startDate,'2031-01-03');
  assert(net.rows.get(t.id).content.startsWith('My private note'));
});
test('expired or missing calendar records are invalidated, original date never becomes availability',async()=>{
  const data=plan(), net=network();await publishMirror(net,projects,data);
  data.days=[];data.sequence++;await publishMirror(net,projects,data);
  assert(bySchema(net,CALENDAR).every(t=>parseSection(t.content,CALENDAR).items.length===0 && parseSection(t.content,CALENDAR).stale));
});
test('new account scope and removal of a previously published source fail closed',async()=>{
  const data=plan(),net=network();await publishMirror(net,projects,data);
  await assert.rejects(publishMirror(net,projects,{...data,scopeHash:'other'}),/scope/);
  const removed=bySchema(net,SOURCE)[0];net.rows.delete(removed.id);
  await assert.rejects(publishMirror(net,projects,data),/managed_mirror_missing/);
});
test('lost create response recovered once by marker; no blind retry for absent ambiguous row',async()=>{
  const data=plan(),net=network(),save=net.save.bind(net);
  let first=true;
  net.save=async (p,id,body)=>{
    if(first&&parseSection(body.content,SOURCE)){first=false;await save(p,id,body);throw Error('lost');}
    return save(p,id,body);
  };
  await assert.rejects(publishMirror(net,projects,data),/lost/);
  assert.equal(parseSection(bySchema(net,CATALOG)[0].content,CATALOG).state,'publishing');
  await publishMirror(net,projects,data);assert.equal(bySchema(net,SOURCE).length,2);
  const other=network(),saveOther=other.save.bind(other);
  other.save=async (p,id,body)=>{if(parseSection(body.content,SOURCE))throw Error('lost');return saveOther(p,id,body);};
  await assert.rejects(publishMirror(other,projects,data),/lost/);other.save=saveOther;
  await assert.rejects(publishMirror(other,projects,data),/unconfirmed_mirror_create/);
});
test('authoritative rate limit & rate-limited cleanup resume, while a failed readback never licenses another create',async()=>{
  const data=plan(),net=network(),save=net.save.bind(net);
  const rejected=new Set(), journal={store:async x=>rejected.add(x),rejected:async x=>rejected.has(x)};
  let blocked=false;
  net.save=async (p,id,body)=>{
    if (parseSection(body.content,SOURCE) || blocked){blocked=true;throw Object.assign(Error('limited'),{httpStatus:429});}
    return save(p,id,body);
  };
  await assert.rejects(publishMirror(net,projects,data,{journal}),/limited/);
  assert.equal(rejected.size,1);net.save=save;
  await publishMirror(net,projects,data,{journal});assert.equal(bySchema(net,SOURCE).length,2);
});
test('budget pause keeps catalog closed and a subsequent invocation finishes',async()=>{
  const net=network(),data=plan();
  assert.equal((await publishMirror(net,projects,data,{stopAt:0})).ready,false);
  assert.equal(parseSection(bySchema(net,CATALOG)[0].content,CATALOG).state,'publishing');
  assert.equal((await publishMirror(net,projects,data)).ready,true);
});
