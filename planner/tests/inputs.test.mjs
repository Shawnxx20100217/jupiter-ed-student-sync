import test from 'node:test';
import assert from 'node:assert/strict';
import {profile,IDS} from './fixtures.mjs';
import { loadInputs, projectInputs } from '../inputs.mjs';

const now = '2031-04-04T04:00:00Z';
const local = '2031-04-04T00:00:00+0800';
const task = (domain, id, title, props={}) => ({projectId:IDS[domain], id, title, status:0, ...props});
const marker = (tag, value) => '--- '+tag+' ---\n'+JSON.stringify(value)+'\n--- /'+tag+' ---';
const makeSnapshot = () => ({
  profile,observedAt:now, receipt:{complete:true},
  projects:Object.fromEntries(Object.entries(IDS).map(([key,id])=>[key,{project:{id,name:key},tasks:[]}])),
  history:{sat:[],toefl:[],school:[]}
});
const feedbackProject = (...items) => ({project:{id:'feedback',name:'Feedback'},
  tasks:items.map(([id,content])=>({id,projectId:'feedback',status:0,createdTime:now,content:JSON.stringify(content)}))});
const dateFields={isAllDay:true,timeZone:'Asia/Shanghai',startDate:local,dueDate:local};
function assignment(snapshot, override={}) {
  const m={id:'jupiter:100:2031:1234',title:'Worksheet A',course:'Math',kind:'assignment',
    source_evidence_scope:'assignment_facts_only',due_date:'2031-04-08',due_precision:'date',
    present_in_latest_complete_scan:true,presence_status:'present',category:'Homework',
    source_evidence:{
      identity:{school_id:'100',school_year:'2031',course:'Math',jupiter_assignment_id:'1234'},
      cloud_observation:{title:'Worksheet A',course:'Math',jupiter_assignment_id:'1234',category:'Homework'},
      deadline_provenance:{identity_verified:true,course:'Math',jupiter_assignment_id:'1234',precision:'date',origin:'todo'}
    },...override};
  snapshot.projects.source.tasks.push(task('source','source1','Worksheet A',{content:marker('jupiter-source.v1',m)}));
}

test('an explicit source deadline supports planning while stale or missing evidence is held',()=>{
  const snap=makeSnapshot(); assignment(snap);
  const i=projectInputs(snap);
  assert.equal(i.sources.find(s=>s.domain==='school').due,'2031-04-08');
  assert.equal(i.mirrorCoverage.latestUpstreamSyncVerified,false);
  const stale=makeSnapshot();assignment(stale,{source_observed_at:'2031-04-01T03:00:00Z'});
  assert.equal(projectInputs(stale).mirrorCoverage.held.upstream_observation_stale,1);
  const missing=makeSnapshot();assignment(missing,{due_precision:'unknown'});
  assert.equal(projectInputs(missing).mirrorCoverage.held.deadline_unverified,1);
});

// Jupiter can show a score with graded=null, or only a denominator and a weight.
function mirroredHomework(snapshot, {id='1234', school='100', year='2031', course='Drawing',
  title='Design Worksheet 3&4', due='2031-04-10', earned=null, showDenominator=true}={}) {
  const score = earned === null ? (showDenominator ? '/ 5' : '') : earned+' / 5';
  const identity = {school_id:school,school_year:year,course,jupiter_assignment_id:id};
  const observation = {course,title,category:'Homework',jupiter_assignment_id:id,
    status:{display_text:score,graded:null,submission_status:null},
    grading:{score_text:score,worth_text:'5',percent_text:'',letter_grade_text:''},
    raw_assignment:{id,score:earned,points:earned,worth:5,score_raw:score,
      status_raw:score,worth_raw:'5',graded:null,submission_status:null}};
  const source = {id:'jupiter:'+school+':'+year+':'+id,kind:'assignment',course,title,
    source_evidence_scope:'assignment_facts_only',category:'Homework',due_date:due,due_precision:'date',
    present_in_latest_complete_scan:true,presence_status:'present',
    source_evidence:{identity,cloud_observation:observation,deadline_provenance:{
      course,jupiter_assignment_id:id,origin:'todo',identity_verified:true,precision:'date'}}};
  const taskId = 'source'+id;
  snapshot.projects.source.tasks.push(task('source',taskId,course+' · '+title,{content:marker('jupiter-source.v1',source)}));
  return taskId;
}

test('an earned numerator including zero holds homework, while an unscored denominator and weight allow planning',()=>{
  for (const earned of [5,0]) {
    const snap=makeSnapshot();
    const id=mirroredHomework(snap,{earned});
    const input=projectInputs(snap);
    assert.equal(input.sources.some(source=>source.id===id),false);
    assert.equal(input.mirrorCoverage.held.school_graded_or_completed,1);
  }
  for (const showDenominator of [true,false]) {
    const snap=makeSnapshot();
    const id=mirroredHomework(snap,{showDenominator});
    assert.equal(projectInputs(snap).sources.find(source=>source.id===id)?.allowCreate,true);
  }
});

function legacyAssignment({key='jupiter-geo-1234', category='Homework', instruction, change=()=>{}}={}) {
  const snapshot=makeSnapshot();
  mirroredHomework(snapshot,{title:'Ch 10 Task 1',course:'Media Studies'});
  const task=snapshot.projects.source.tasks[0];
  const payload=JSON.parse(task.content.split('--- jupiter-source.v1 ---')[1].split('--- /jupiter-source.v1 ---')[0]);
  payload.id=key;
  payload.category=category;
  payload.source_locator={course:'Media Studies',jupiter_task_id:'1234'};
  const observation=payload.source_evidence.cloud_observation;
  observation.category=category;
  if (instruction) observation.raw_assignment.instructions_raw=instruction;
  change(payload);
  task.content=marker('jupiter-source.v1',payload);
  return projectInputs(snapshot);
}

test('verified legacy school keys retain their TickTick ID, requiring exact identity and independent due evidence',()=>{
  for (const key of ['jupiter-geo-1234','geo-hdi']) {
    const input=legacyAssignment({key});
    assert.equal(input.sources.find(source=>source.domain==='school')?.id,'source1234');
  }
  for (const opts of [
    {key:'jupiter-geo-4321'},
    {key:'jupiter:scope:4321'},
    {change:p=>{p.source_locator.jupiter_task_id='4321';}},
    {change:p=>{p.source_locator.course='Math';}},
    {key:'geo-hdi',change:p=>{delete p.source_locator;}},
    {change:p=>{delete p.source_evidence.identity;}},
    {change:p=>{delete p.source_evidence.deadline_provenance;}},
    {change:p=>{p.source_evidence.planning_private_done={checked:true};}},
    {change:p=>{p.source_evidence.cloud_observation.raw_assignment.score=0;}}
  ]) assert.equal(legacyAssignment(opts).sources.some(source=>source.domain==='school'),false);
});

test('mixed classwork needs an explicit teacher requirement to work at home and an independently verified personal deadline',()=>{
  const base={category:'Home/ Classwork'};
  const instruction='Please complete this worksheet at home.';
  const eligible=opts=>legacyAssignment({...base,...opts}).sources.some(source=>source.domain==='school');
  assert.equal(eligible({instruction}),true);
  for (const opts of [{},{instruction:'Read chapter 10.'},{instruction:'Complete this worksheet at home if you have time.'},
    {instruction:'Complete this worksheet at home. This is optional.'},{instruction:'Finish the worksheet in class.'},
    {instruction,category:'Participation / Attendance'},{instruction,change:p=>{p.source_evidence.deadline_provenance.origin='calendar';}},
    {change:p=>{p.instructions=instruction;}}]) assert.equal(eligible(opts),false);
});

test('earlier graded same-title homework under another Jupiter ID holds the new item while unrelated Ceramics work is planned',()=>{
  const snap=makeSnapshot();
  mirroredHomework(snap,{id:'1000',due:'2031-04-03',earned:5});
  mirroredHomework(snap,{id:'1001'});
  const ceramics=mirroredHomework(snap,{id:'2001',course:'Ceramics',title:'Studio Design 2',due:'2031-04-11'});
  const input=projectInputs(snap);
  assert.deepEqual(input.sources.filter(source=>source.domain==='school').map(source=>source.id),[ceramics]);
  assert.equal(input.mirrorCoverage.held.school_title_identity_conflict,1);
});

test('graded records from another school, year, course or assignment do not suppress ungraded homework',()=>{
  const snap=makeSnapshot();
  const upcoming=mirroredHomework(snap);
  const variants=[{school:'200'},{year:'2030'},{course:'Literature'},{title:'Design Worksheet 3&7'}];
  variants.forEach((fields,index)=>mirroredHomework(snap,{id:String(2000+index),due:'2031-04-03',earned:5,...fields}));
  const input=projectInputs(snap);
  assert.equal(input.sources.find(source=>source.id===upcoming)?.allowCreate,true);
  assert.equal(input.mirrorCoverage.held.school_title_identity_conflict||0,0);
});

test('a hold applies only to the exact school source and rejects unknown IDs',()=>{
  const snap=makeSnapshot();
  const held=mirroredHomework(snap);
  const other=mirroredHomework(snap,{id:'4567',course:'Ceramics',title:'Studio Design 2'});
  const feedback=feedbackProject(['f1',{kind:'hold',sourceId:held,text:'这份作业待老师确认'}],
    ['f2',{kind:'hold',sourceId:'not-in-school-source-list',text:'先别排'}]);
  const input=projectInputs(snap,{feedbackProject:feedback});
  assert.deepEqual(input.sources.filter(source=>source.domain==='school').map(source=>source.id),[other]);
  assert.equal(input.mirrorCoverage.held.user_school_hold,1);
  assert.deepEqual(input.feedbackIssues,[{id:'f2',code:'school_hold_target_invalid'}]);
  assert.deepEqual(input.feedback,[]);
});

test('a graded weekly journal does not suppress a later installment with the same generic title',()=>{
  const snap=makeSnapshot();
  mirroredHomework(snap,{id:'1240',title:'Weekly Journal',due:'2031-04-03',earned:5});
  const next=mirroredHomework(snap,{id:'1241',title:'Weekly Journal'});
  const input=projectInputs(snap);
  assert.equal(input.sources.find(source=>source.id===next)?.allowCreate,true);
  assert.equal(input.mirrorCoverage.held.school_title_identity_conflict||0,0);
});

test('only exact targeted progress may adopt a unique legacy school task, preserving source and one-time half budget',()=>{
  const snap=makeSnapshot();assignment(snap);
  const raw=task('school','old','Math | Worksheet A',{...dateFields,content:'user notes'});
  snap.projects.school.tasks.push(raw);
  assert.equal(projectInputs(snap).sources.some(s=>s.domain==='school'),false);
  const project=feedbackProject(['f1',{kind:'progress',taskId:'old',text:'做了一半',remainingFraction:0.5}]);
  const first=projectInputs(snap,{feedbackProject:project});
  assert.equal(first.feedback[0].remainingMinutes,15);
  assert.equal(first.executions[0].adoptable,true);
  assert.equal(first.sources.find(s=>s.id==='source1').allowCreate,false);
  raw.content=marker('cloud-ai-plan.v1',{domain:'school',sourceId:'source1',stage:'part-1',minutes:15});
  const again=projectInputs(snap,{feedbackProject:project,progressState:first.trainingProgress});
  assert.equal(again.feedback[0].remainingMinutes,15);
  raw.content=marker('cloud-ai-plan.v1',{domain:'school',sourceId:'source1',stage:'part-1',minutes:15,appliedFeedbackIds:['f1']});
  assert.deepEqual(projectInputs(snap,{feedbackProject:project,progressState:first.trainingProgress}).feedback,[]);
});

test('only confirmed training tasks can be adopted; a memo and a recurring task remain protected',()=>{
  const snap=makeSnapshot();snap.projects.toefl.tasks.push(task('toefl','training','TOEFL 第3套听力',dateFields),task('toefl','memo','考试报名'));
  snap.projects.sat.tasks.push(task('sat','tracker','SAT 词汇追踪',{...dateFields,repeatFlag:'RRULE:FREQ=DAILY'}));
  const project=feedbackProject(...['training','memo','tracker'].map((id,i)=>['f'+i,{kind:'progress',taskId:id,text:'还剩10分钟',remainingMinutes:10}]),
    ['blocked-day',{kind:'availability',text:'周五没空',unavailableDates:['2031-04-04']}]);
  const i=projectInputs(snap,{feedbackProject:project});
  assert.equal(i.feedback.find(f=>f.taskId==='training').sourceId,'legacy-training');
  assert.equal(i.feedbackIssues.length,2);
  assert.equal(i.days[0].unavailable,true);
});

test('TOEFL respects real history and persists completed sections without advancing from a single segment',()=>{
  const snap=makeSnapshot();
  snap.history.toefl.push(task('toefl','listening','第3套听力',{status:2,completedTime:now}));
  snap.profile={...profile,toeflStartSet:3,toeflSectionOrder:['L','W','S','R']};
  const i=projectInputs(snap);
  assert.ok(i.trainingProgress.toeflCompleted.includes('3:L'));
  assert.equal(i.sources.find(s=>s.domain==='toefl').id,'toefl-3-W');
  snap.history.toefl=[task('toefl','piece','第3套写作 第1段',{status:2,completedTime:now})];
  const partial=projectInputs(snap,{progressState:i.trainingProgress});
  assert.equal(partial.domainState.toefl,'partial_or_sequence_held');
  assert.equal(partial.sources.some(s=>s.domain==='toefl'),false);
  snap.history.toefl=[];
  assert.equal(projectInputs(snap,{progressState:partial.trainingProgress}).domainState.toefl,'partial_or_sequence_held');
});

function geographyParticipation(snap,id,title,{earned=null,origin='todo',instructions=''}={}) {
  const sourceId=mirroredHomework(snap,{id,course:'Media Studies',title,earned});
  const task=snap.projects.source.tasks.at(-1);
  const row=JSON.parse(task.content.split('\n')[1]);
  row.category=row.source_evidence.cloud_observation.category='Participation / Attendance';
  row.source_evidence.cloud_observation.raw_assignment.instructions_raw=instructions;
  row.source_evidence.deadline_provenance.origin=origin;
  task.content=marker('jupiter-source.v1',row);
  return {kind:'school_work',sourceId,jupiterAssignmentId:id,course:'Media Studies',date:'2031-04-10',text:'自己找时间做，可以自动排'};
}

test('only explicitly confirmed personal coursework qualifies and conditional self-score follows the last real FRQ stage',()=>{
  const snap=makeSnapshot();
  const mc=geographyParticipation(snap,'1001','Studio 3 Check MC');
  const frq=geographyParticipation(snap,'1002','Studio 3 Check FRQ');
  const self={...geographyParticipation(snap,'1003','Studio 3 Check FRQ - Self Score'),afterSourceId:frq.sourceId,requiresRubric:true};
  geographyParticipation(snap,'1004','Studio 4 Check MC');
  const f=feedbackProject(['scope1',mc],['scope2',frq],['scope3',self]);
  const withScope=()=>projectInputs(snap,{feedbackProject:f});
  const first=withScope();
  assert.deepEqual(first.sources.filter(s=>s.domain==='school').map(s=>s.id),[mc.sourceId,frq.sourceId]);
  assert.equal(first.mirrorCoverage.held.waiting_for_prerequisite_plan,1);
  assert.deepEqual(first.feedbackIssues,[]);
  for(const [index,date] of ['2031-04-06','2031-04-08'].entries()) {
    const at=date+'T00:00:00+0800';
    snap.projects.school.tasks.push(task('school','study'+index,'Media Studies · '+frq.sourceId,{startDate:at,dueDate:at,
      content:marker('cloud-ai-plan.v1',{domain:'school',sourceId:frq.sourceId,stage:'part-'+(index+1),minutes:25})}));
  }
  const target=withScope().sources.find(s=>s.id===self.sourceId);
  assert.equal(target.requiresRubric,true);
  assert.equal(target.notBefore,'2031-04-09');
  f.tasks.push(...feedbackProject(['holdFRQ',{kind:'hold',sourceId:frq.sourceId,text:'先暂停'}]).tasks);
  assert.equal(withScope().sources.some(s=>s.id===self.sourceId),false);
});

test('source confirmations never override identity, published due, explicit in-class rules, grades, or source holds',()=>{
  for (const [overrides,settings] of [[{course:'Different'},{}],[{date:'2031-04-09'},{}],
     [{jupiterAssignmentId:'1235'},{}],[{},{origin:'calendar'}],[{},{earned:0}],[{},{instructions:'In-class only.'}]]) {
    const snap=makeSnapshot();
    const scope=geographyParticipation(snap,'1234','Studio 3 MC',settings);
    const feedback=feedbackProject(['scope',{...scope,...overrides}]);
    assert.equal(projectInputs(snap,{feedbackProject:feedback}).sources.some(s=>s.id===scope.sourceId),false);
  }
  const snap=makeSnapshot();
  const scope=geographyParticipation(snap,'1234','Studio 3 MC');
  const scoped=feedbackProject(['scope',scope],['hold',{kind:'hold',sourceId:scope.sourceId,text:'先暂停'}]);
  assert.equal(projectInputs(snap,{feedbackProject:scoped}).sources.some(s=>s.id===scope.sourceId),false);
  const self=geographyParticipation(snap,'1235','Studio 3 FRQ - Self Score');
  for(const condition of [{},{afterSourceId:scope.sourceId,requiresRubric:true}]) {
    const next=projectInputs(snap,{feedbackProject:feedbackProject(['scope',{...self,...condition}])});
    assert.equal(next.sources.some(s=>s.id===self.sourceId),false);
    assert.equal(next.feedbackIssues[0].code,'school_work_confirmation_mismatch');
  }
});
