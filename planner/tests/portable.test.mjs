import test from 'node:test';
import assert from 'node:assert/strict';
import {studentProfile,dayOf,clockOf,midnight} from '../profile.mjs';
import {loadInputs} from '../inputs.mjs';
import {readCloudMarker} from '../plan.mjs';
import {profile} from './fixtures.mjs';

const now = '2031-04-04T12:00:00Z';
const schoolOnly = studentProfile({...profile,projects:{...profile.projects,sat:null,toefl:null},
  timezone:'America/New_York',dailyMinutes:[0,30,0,30,0,25,0],dayEnd:'18:00',timetable:'Friday after class'});
const wrap=(kind,data)=>'--- '+kind+' ---\n'+JSON.stringify(data)+'\n--- /'+kind+' ---';
const catalog = {schema:'student-sync-catalog.v1',sequence:1,scopeHash:'a'.repeat(64),
  state:'ready',observedAt:now,sources:0,calendarDays:0};

function publisher(settings, {before=catalog,after=before,feedback=[],cal=[],source=[]}={}) {
  let snapshots = 0;
  const routes=[];
  const fetchImpl=async (url,opts)=>{
    assert.equal(opts.headers.Authorization,'Bearer mock-token');
    const path=new URL(url).pathname.slice('/open/v1'.length); routes.push(path);
    if (path==='/task/completed') return Response.json([]);
    const project=path.split('/')[2];
    const task=(id,content)=>({id,projectId:project,status:0,title:'Fixture',content});
    let tasks=[];
    if (project===settings.projects.source) {
      tasks=[task('catalog',wrap('student-sync-catalog.v1',snapshots++ ? after : before)),...source];
    }
    if (project===settings.projects.calendar) tasks=cal;
    if (project===settings.projects.feedback) tasks=feedback;
    assert.ok(Object.values(settings.projects).includes(project));
    return Response.json({project:{id:project,name:'Student chose a localized label'},tasks});
  };
  return {routes,run:()=>loadInputs({token:'mock-token',now,profile:settings,fetchImpl})};
}

test('one student can omit both exam projects, use their own timezone and set daily capacity',async()=>{
  const p=publisher(schoolOnly,{feedback:[{id:'setup',projectId:schoolOnly.projects.feedback,status:0,
    content:JSON.stringify({kind:'student_planner_setup',version:1})}]});
  const result=await p.run();
  assert.equal(result.snapshot.receipt.complete,true);
  assert.equal(result.input.mirrorCoverage.latestUpstreamSyncVerified,true);
  assert.deepEqual(result.input.sources,[]);
  assert.deepEqual(result.input.feedbackIssues,[]);
  assert.equal(result.input.domainState.sat,'disabled');
  assert.equal(result.input.domainState.toefl,'disabled');
  assert.equal(result.input.timetable,'Friday after class');
  assert.equal(result.input.days[0].budgetMinutes,25);
  assert.equal(result.input.days[1].budgetMinutes,0);
  assert.equal(p.routes.filter(v=>v==='/task/completed').length,1);
  assert.ok(!p.routes.some(v=>v.includes('fake-sat') || v.includes('fake-toefl')));
});

test('ready generation, record counts and freshness are all required for reading',async()=>{
  for (const [mutation,code] of [
    [{before:{...catalog,state:'publishing'}},'catalog_not_ready'],
    [{after:{...catalog,sequence:2}},'catalog_changed'],
    [{before:{...catalog,sources:1}},'catalog_incomplete'],
    [{before:{...catalog,calendarDays:1}},'catalog_incomplete'],
    [{before:{...catalog,observedAt:'2031-04-01T12:00:00Z'}},'catalog_stale']
  ]) await assert.rejects(publisher(schoolOnly,mutation).run(),new RegExp(code));
});

test('a fresh training profile begins at its selected set without another account’s baseline',async()=>{
  const p=studentProfile({...profile,toeflStartSet:2,toeflSectionOrder:['L','R','S','W'],toeflCompleted:['2:L']});
  const result=await publisher(p).run();
  assert.deepEqual(result.input.sources.map(s=>s.id),['sat-2031-04-04','toefl-2-R']);
});

test('profile rejects aliased lists, malformed quotas, and invalid zones',()=>{
  for (const bad of [{timezone:'Mars/Arsia'},{dailyMinutes:[15]},
    {projects:{...profile.projects,school:profile.projects.source}},{toeflCompleted:['500:W']}]) {
    assert.throws(()=>studentProfile({...profile,...bad}),/student_profile_invalid/);
  }
  const good=studentProfile(JSON.stringify(profile));
  assert.deepEqual(good,profile);
  const content=wrap('cloud-ai-plan.v1',{domain:'school',stage:'part-1',sourceId:'origin-1'});
  assert.equal(readCloudMarker({projectId:'someone-else',content},profile.projects),null);
});

test('all-day writes honor student timezone and daylight saving boundaries',()=>{
  const zone='America/New_York';
  assert.equal(midnight('2031-01-10',zone),'2031-01-10T00:00:00-05:00');
  assert.equal(midnight('2031-07-10',zone),'2031-07-10T00:00:00-04:00');
  assert.equal(dayOf('2031-07-10T02:00:00Z',zone),'2031-07-09');
  assert.equal(clockOf(Date.parse('2031-07-10T02:00:00Z'),zone),'22:00');
});

test('count-matching entries from a different student are rejected before inference',async()=>{
  const source=[{id:'alien-task',projectId:schoolOnly.projects.source,status:0,
    content:wrap('jupiter-source.v1',{mirror_scope:'b'.repeat(64)})}];
  await assert.rejects(publisher(schoolOnly,{before:{...catalog,sources:1},source}).run(),/catalog_scope_mismatch/);
});
