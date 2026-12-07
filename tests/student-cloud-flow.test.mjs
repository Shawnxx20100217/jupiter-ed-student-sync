import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './helpers/synthetic-state.cjs';
import {buildState} from '../src/state.cjs';
import {buildEvidence} from '../src/todo-evidence.cjs';
import {projection} from '../bridge/records.mjs';
import {publishMirror} from '../bridge/publish.mjs';
import {ticktick} from '../bridge/ticktick.mjs';
import {loadInputs} from '../planner/inputs.mjs';
import {readCloudMarker} from '../planner/plan.mjs';
import {applyActions, recoverActions} from '../planner/writer.mjs';
import {runHourly} from '../planner/worker.mjs';

const instant = '2030-10-01T12:00:00.000Z';
const deadline = '2030-10-05';

function schoolSnapshot() {
  const f = fixture();
  const [first, second] = f.payload.student.courses;
  Object.assign(first.assignments[0], {
    name: 'Write two paragraphs', category_raw: 'Homework', score_raw: '/ 10', graded: false,
    percent_raw: null, letter_grade_raw: null
  });
  Object.assign(second.assignments[0], {
    name: 'Already graded drawing', category_raw: 'Homework', score_raw: '10 / 10', graded: true
  });
  const original = buildState(f.payload, null, f.context).state;
  const cards = f.payload.student.courses.map(c => ({
    visible: true, handler: 'goassign('+c.assignments[0].id+')', course_candidates: [c.name],
    cells: [{text:c.name}, {text:'Due '+deadline}, {text:c.assignments[0].name}]
  }));
  f.payload.deadline_evidence = buildEvidence({
    observed_at:instant, timezone:original.timezone, scope_hash:original.scope_hash,
    courses:original.courses.map(c=>c.name), identity_verified:true, view:{cards}
  }, original).evidence;
  return buildState(f.payload, null, f.context).state;
}

function isolatedTickTick(projects) {
  const docs = new Map();
  const call = async (url, init) => {
    const route = new URL(url).pathname.replace('/open/v1','');
    const body = init.body ? JSON.parse(init.body) : null;
    if (body && route === '/task/completed') {
      assert.deepEqual(body.projectIds, [projects.school]);
      return Response.json([]);
    }
    const list = route.match(/^\/project\/([\w-]+)\/data$/);
    if (list) {
      assert.ok(Object.values(projects).includes(list[1]));
      return Response.json({project:{id:list[1]}, tasks:[...docs.values()].filter(t=>t.projectId===list[1])});
    }
    const exact = route.match(/^\/project\/([\w-]+)\/task\/([\w-]+)$/);
    if (exact) {
      const task = docs.get(exact[2]);
      assert.equal(task?.projectId, exact[1]);
      return Response.json(task);
    }
    if (body && /^\/task(?:\/[\w-]+)?$/.test(route)) {
      assert.ok(Object.values(projects).includes(body.projectId));
      const id = route === '/task' ? 'item-'+(docs.size+1) : route.split('/').at(-1);
      const doc = {...docs.get(id), ...body, id, status:0};
      docs.set(id, doc);
      return Response.json(doc);
    }
    throw Error('unexpected fake TickTick endpoint: '+route);
  };
  return {call,docs};
}

test('Jupiter evidence becomes two earlier TickTick stages, with a graded item excluded and both workload and availability feedback applied', async () => {
  const projects={source:'origin', calendar:'calendar', feedback:'inbox-student', school:'my-school'};
  const profile={projects, timezone:'Europe/London', timetable:'Synthetic weekly schedule', dailyMinutes:Array(7).fill(90),dayEnd:'22:00'};
  const {docs,call} = isolatedTickTick(projects);
  const net = ticktick('synthetic-token',projects,call);
  const image = projection(schoolSnapshot(),Date.parse(instant));
  await publishMirror(net, projects, image);
  const again = await publishMirror(net, projects, image);
  assert.equal(again.changed, 0);
  const state = new Map();
  const storage = {
    get:async k=>structuredClone(state.get(k)), put:async (k,v)=>{state.set(k,structuredClone(v));},
    delete:async k=>state.delete(k), list:async ({prefix})=>new Map([...state].filter(([k])=>k.startsWith(prefix)))
  };
  const read = arg=>loadInputs({...arg, fetchImpl:call});
  const list = () => [...docs.values()].filter(t => t.projectId === projects.school);
  let uses = 0;
  const env = {PLANNER_ENABLED:'true',STUDENT_PROFILE:profile,TICKTICK_TOKEN:'synthetic-token'};
  const run = () => runHourly({env,storage,read, clock:()=>new Date(instant),
    recover: p=>recoverActions({...p,fetchImpl:call}), apply:p=>applyActions({...p,fetchImpl:call}),
    infer: async (_ai, ctx) => {
      uses++;
      assert.deepEqual(ctx.sources.map(s=>s.title),['Write two paragraphs']);
      const item = ctx.sources[0];
      assert.equal(item.due,deadline);
      const dates = ctx.feedback.some(f=>f.kind==='availability') ? ['2030-10-03','2030-10-04'] : ['2030-10-02','2030-10-03'];
      const actions=dates.map((date,i)=>{
        const stage='part-'+(i+1);
        const old=ctx.executions.find(t=>t.stage===stage);
        return {stage,date,minutes:old ? 15:30,title:old?.title ?? 'Writing phase '+(i+1),detail:'Draft and review the assigned paragraphs.',
          ...(old ? {taskId:old.id,feedbackId:ctx.feedback.find(f=>f.kind==='progress').id} : {})};
      });
      return {[item.decisionKey]:{actions,blockedReason:null}};
    }
  });
  const first = await run();
  assert.equal(first.writes?.created,2);
  assert.deepEqual(list().map(t=>t.startDate.slice(0,10)), ['2030-10-02','2030-10-03']);
  const sourceId=readCloudMarker(list()[0],projects).sourceId;
  await net.save(projects.feedback,null,{title:'I finished half of the whole essay',content:JSON.stringify({
    kind:'progress',text:'I finished half of the whole essay',sourceId,remainingFraction:0.5
  })});
  await net.save(projects.feedback,null,{title:'Wednesday is unavailable',content:JSON.stringify({
    kind:'availability',text:'Wednesday is unavailable',unavailableDates:['2030-10-02']
  })});
  const updated=await run();
  assert.equal(updated.writes?.updated,2);
  assert.equal(list().length,2);
  assert.deepEqual(list().map(t=>t.startDate.slice(0,10)), ['2030-10-03','2030-10-04']);
  assert.deepEqual(list().map(t=>readCloudMarker(t,projects).minutes),[15,15]);
  await run();
  assert.equal(uses,2);
});
