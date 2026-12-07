import { createHash } from 'node:crypto';
import { studentProfile } from '../planner/profile.mjs';

const API = 'https://api.ticktick.com/open/v1';
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const roles = { school: '学习安排', source: '学校作业来源', calendar: '学校校历', sat: 'SAT', toefl: 'TOEFL' };
const setupTitle = '学习规划器设置（请保留）';
const setupKind = 'student_planner_setup';
const isId = x => typeof x === 'string' && ID.test(x);
const distinct = rows => new Set(rows).size === rows.length;

function validateInput(input) {
  if (!input || !isId(input.ticktickAnchorId) || /^(example|replace|paste|your|inbox)/i.test(input.ticktickAnchorId))
    throw Error('请填写自己新建反馈清单的真实 ID。');
  for (const key of ['enableSAT','enableTOEFL']) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') throw Error('备考开关须为 true 或 false。');
  }
  // Validate scheduling settings with the runtime schema before creating any lists.
  studentProfile({...input,projects:{school:'school',source:'source',calendar:'calendar',feedback:'feedback'}});
}

function writable(project) {
  if (!project || !isId(project.id) || project.closed || project.kind === 'NOTE' ||
      project.isShared === true || project.shared === true ||
      (project.permission != null && !['', 'owner'].includes(String(project.permission).toLowerCase())))
    throw Error('有清单缺失、关闭、共享或不可写。请检查是否授权了自己的滴答账户。');
}

function requester(token, fetchImpl) {
  if (typeof token !== 'string' || !token || /\s/.test(token)) throw Error('滴答授权格式错误。');
  return async (path, body) => {
    const response = await fetchImpl(API + path, {
      method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token,
        ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error', signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) throw Error('滴答接口返回 HTTP ' + response.status);
    return response.json();
  };
}

// The owner selects a private TickTick list once. Its permanent ID, plus a settings task in
// that list, pin every subsequent lookup. Renaming any list cannot redirect writes.
export async function resolveStudentProfile(token, input, {
  create = false, fetchImpl = fetch, repositoryId = process.env.GITHUB_REPOSITORY_ID
} = {}) {
  validateInput(input);
  if (!/^[1-9]\d*$/.test(String(repositoryId))) throw Error('缺少私有安装仓库标识。');
  const request = requester(token, fetchImpl);
  const anchor = input.ticktickAnchorId;
  const getProjects = async () => {
    const projects = await request('/project');
    if (!Array.isArray(projects)) throw Error('滴答清单列表响应无效。');
    writable(projects.find(x => x.id === anchor));
    return projects;
  };
  const data = async id => {
    const result = await request('/project/' + id + '/data');
    if (result?.project?.id !== id || !Array.isArray(result.tasks))
      throw Error('滴答未能核对清单身份或内容。');
    writable(result.project);
    return result.tasks;
  };
  async function readManifest() {
    const tasks = await data(anchor);
    const matches = tasks.filter(task => {
      if (task.title === setupTitle) return true;
      try { return JSON.parse(task.content).kind === setupKind; } catch { return false; }
    });
    if (matches.length > 1) throw Error('反馈清单里有多份安装配置，请先核对。');
    if (!matches.length) return { tasks };
    const row = matches[0];
    let record;
    try { record = JSON.parse(row.content); } catch { throw Error('滴答中的安装配置格式不正确。'); }
    if (!isId(row.id) || row.projectId !== anchor || record.kind !== setupKind || record.version !== 1 ||
        record.repositoryId !== String(repositoryId) || record.anchor !== anchor || record.projects?.feedback !== anchor ||
        Object.keys(record.projects).some(k => !(k === 'feedback' || Object.hasOwn(roles,k))) ||
        !Object.values(record.projects).every(isId) || !distinct(Object.values(record.projects)))
      throw Error('现有清单绑定属于其他安装或已损坏，拒绝写入。');
    return { tasks, row, record };
  }
  let all = await getProjects();
  const first = await readManifest();
  if (!first.record && !create) throw Error('请先完成 Deploy student planner 安装。');
  if (!first.record && first.tasks.length) throw Error('首次安装需要学生自己新建的空白反馈清单。');
  const projects = { ...(first.record?.projects ?? {feedback:anchor}) };
  const active = ['school','source','calendar', ...(input.enableSAT ? ['sat'] : []), ...(input.enableTOEFL ? ['toefl'] : [])];
  // Include the installation identity when recovering a partially completed first run.
  const suffix = createHash('sha256').update(String(repositoryId) + '/' + anchor).digest('hex').slice(0,10);
  for (const key of active) {
    if (Object.hasOwn(projects,key)) { writable(all.find(p => p.id === projects[key])); continue; }
    if (!create) throw Error('清单角色尚未初始化。请重新运行 Deploy student planner。');
    const name = roles[key] + ' · ' + suffix;
    let found = all.filter(p => !p.closed && p.name === name);
    if (!found.length) {
      // A lost POST response may still have created the list. Always reconcile via GET.
      let createError;
      try { await request('/project',{name,kind:'TASK'}); } catch (error) { createError = error; }
      all = await getProjects();
      found = all.filter(p => !p.closed && p.name === name);
      if (!found.length && createError) throw createError;
    }
    if (found.length !== 1) throw Error('无法确定唯一的规划器专用清单。');
    writable(found[0]);
    const listId = found[0].id;
    if (Object.values(projects).includes(listId) || (await data(listId)).length)
      throw Error('要认领的清单已有任务或已用于另一个角色。');
    projects[key] = listId;
  }
  if (!first.record || JSON.stringify(projects) !== JSON.stringify(first.record.projects)) {
    const record = { kind:setupKind,version:1,repositoryId:String(repositoryId),anchor,projects };
    const body = { projectId:anchor, title:setupTitle, content:JSON.stringify(record) };
    if (first.row) Object.assign(body,{id:first.row.id});
    // No dates, status or reminders are set on this installation record.
    let postError;
    try { await request(first.row ? '/task/' + first.row.id : '/task',body); } catch (error) { postError=error; }
    const check = await readManifest();
    if (JSON.stringify(check.record) !== JSON.stringify(record)) {
      if (postError) throw postError;
      throw Error('滴答没有确认清单绑定，请核对后重新运行安装。');
    }
  }
  const resolved = {timezone:input.timezone,dailyMinutes:input.dailyMinutes,timetable:input.timetable,dayEnd:input.dayEnd,
    projects:Object.fromEntries(['feedback',...active].map(key => [key,projects[key]]))};
  if (input.enableTOEFL) for (const key of ['toeflStartSet','toeflCompleted','toeflSectionOrder']) {
    if (input[key] !== undefined) resolved[key] = input[key];
  }
  return studentProfile(resolved);
}
