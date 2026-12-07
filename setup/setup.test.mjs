import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveStudentProfile } from './lists.mjs';
import { workerIdentity, checkCloudflare } from './deploy.mjs';
import { authorizationURL, exchangeCode } from './authorize-ticktick.mjs';

const input={ticktickAnchorId:'anchor-demo',timezone:'Asia/Shanghai',dailyMinutes:[0,35,35,35,35,20,45],
  timetable:'周四下午社团',dayEnd:'21:30'};
function fake() {
  const projects=[{id:'anchor-demo',name:'My private feedback',kind:'TASK'}], tasks=new Map();
  let writes=0;
  const res=(body,status=200)=>Response.json(body,{status});
  async function fetchImpl(url,opts) {
    const path=new URL(url).pathname.replace('/open/v1','');
    assert.equal(opts.headers.Authorization,'Bearer demo-token'); assert.equal(opts.redirect,'error');
    const body=opts.body && JSON.parse(opts.body);
    if (opts.method==='POST') writes++;
    if (path==='/project' && !body) return res(projects);
    if (path==='/project' && body) {
      const project={...body,id:'p'+projects.length};projects.push(project);return res(project);
    }
    const id=path.match(/^\/project\/([\w-]+)\/data$/)?.[1];
    if (id) return res({project:projects.find(p=>p.id===id),tasks:[...tasks.values()].filter(t=>t.projectId===id)});
    if (path==='/task' || path.startsWith('/task/')) {
      const row={...body,id:body.id??'t'+tasks.size,status:0};tasks.set(row.id,row);return res(row);
    }
    return res({},404);
  }
  const resolve=(raw=input,opts={})=>resolveStudentProfile('demo-token',raw,{repositoryId:'77',fetchImpl,...opts});
  return {resolve,projects,tasks,get writes(){return writes;}};
}

test('first install provisions only opted-in personal lists, read-only bridge and redeploy are idempotent',async()=>{
  const f=fake();await assert.rejects(f.resolve(),/先完成/);assert.equal(f.writes,0);
  const installed=await f.resolve(input,{create:true});
  assert.deepEqual(Object.keys(installed.projects).sort(),['calendar','feedback','school','source']);
  assert.equal(f.writes,4);
  f.projects[0].name='改名后的反馈';f.projects[1].name='学生改名';
  assert.deepEqual((await f.resolve()).projects,installed.projects);
  await f.resolve(input,{create:true});assert.equal(f.writes,4);
  await assert.rejects(f.resolve({...input,enableSAT:true}),/尚未初始化/);assert.equal(f.writes,4);
  const enabled=await f.resolve({...input,enableSAT:true,enableTOEFL:true},{create:true});
  assert.equal(f.writes,7);assert.equal(f.tasks.size,1);
  assert.ok(enabled.projects.sat && enabled.projects.toefl);
  assert.deepEqual((await f.resolve()).projects,installed.projects);
  assert.deepEqual((await f.resolve({...input, enableSAT:true,enableTOEFL:true})).projects,enabled.projects);
});
test('wrong account, foreign repo, malformed schedule and non-empty anchor fail without writes',async()=>{
  const f=fake();
  await assert.rejects(f.resolve({...input,ticktickAnchorId:'another-account'},{create:true}));
  await assert.rejects(f.resolve({...input,dailyMinutes:['5']},{create:true}));
  f.tasks.set('preexisting',{id:'preexisting',projectId:'anchor-demo',title:'An existing task'});
  await assert.rejects(f.resolve(input,{create:true}),/空白/);assert.equal(f.writes,0);
  f.tasks.clear();await f.resolve(input,{create:true});const before=f.writes;
  await assert.rejects(f.resolve(input,{create:true,repositoryId:'88'}),/其他安装/);
  f.projects[1].closed=true;await assert.rejects(f.resolve(input,{create:true}),/不可写/);assert.equal(f.writes,before);
});
test('unknown Worker, non-free plan, mismatched bindings and foreign 404 stop before deployment',async()=>{
  const identity=workerIdentity('77','demo');
  assert.notEqual(identity.name,workerIdentity('88','demo').name);
  assert.notEqual(identity.lock,workerIdentity('77','other').lock);
  const settings={accountId:'a'.repeat(32),token:'token',...identity};
  const run=(subscriptions,settingsResult)=>checkCloudflare(settings,async u=>u.endsWith('/subscriptions')?subscriptions:settingsResult);
  const res=(body,status=200)=>Response.json(body,{status});
  const unpaid=()=>res({success:true,result:[]});
  await run(unpaid(),res({errors:[{code:10007}]},404));
  await run(unpaid(),res({success:false,errors:[{code:10090}]},404));
  await run(res({},403),res({success:true,result:{bindings:[{name:'STUDENT_INSTANCE',type:'plain_text',text:identity.lock}]}}));
  await assert.rejects(run(unpaid(),res({},404)));
  await assert.rejects(run(res({success:true,result:[{rate_plan:{public_name:'Workers Paid'}}]}),res({},404)),/非免费/);
  await assert.rejects(run(unpaid(),res({success:true,result:{bindings:[]}})),/另一套/);
});
test('OAuth gives personal tasks scopes and local callback only',()=>{
  const url=new URL(authorizationURL('example-id','abc'));
  assert.equal(url.origin,'https://ticktick.com');
  assert.equal(url.searchParams.get('redirect_uri'),'http://127.0.0.1:8765/callback');
  assert.equal(url.searchParams.get('scope'),'tasks:read tasks:write');
  assert.equal(url.searchParams.get('state'),'abc');assert.ok(!url.searchParams.has('client_secret'));
});

test('token exchange sends client credentials only to the fixed provider, requires full granted scopes',async()=>{
  const capture=async(url,request)=>{
    assert.equal(url,'https://ticktick.com/oauth/token');
    assert.equal(request.redirect,'error');assert.equal(request.method,'POST');
    assert.equal(request.headers.Authorization,'Basic '+Buffer.from('sample:example').toString('base64'));
    assert.ok(!request.body.toString().includes('example'));
    assert.equal(request.body.get('code'),'code');
    return Response.json({access_token:'fake-for-test',scope:'tasks:write tasks:read'});
  };
  assert.equal(await exchangeCode({id:'sample',secret:'example'},'code',capture),'fake-for-test');
  await assert.rejects(exchangeCode({id:'sample',secret:'example'},'code',
    async()=>Response.json({access_token:'demo',scope:'tasks:read'})),/scope/);
  await assert.rejects(exchangeCode({id:'sample',secret:'example'},'code',
    async()=>Response.json({error:'invalid_grant'},{status:400})),/oauth/);
});
