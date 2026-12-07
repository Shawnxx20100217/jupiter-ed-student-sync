import { isDeepStrictEqual } from 'node:util';

export const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id) &&
  !['batch','completed','filter','project'].includes(id);

export function ticktick(token, projects, fetchImpl = fetch) {
  if (typeof token !== 'string' || !token.trim() || /\s/.test(token)) throw Error('ticktick_auth_invalid');
  const allowed = new Set(Object.values(projects));
  if ([...allowed].some(id => !validId(id)) || allowed.size !== Object.keys(projects).length)
    throw Error('ticktick_projects_invalid');
  function checkProject(id) {
    if (!allowed.has(id)) throw Error('ticktick_project_out_of_scope');
  }
  async function request(path, body) {
    const response = await fetchImpl('https://api.ticktick.com/open/v1'+path, {
      method: body ? 'POST' : 'GET', redirect:'error', signal:AbortSignal.timeout(18000),
      headers:{Authorization:'Bearer '+token, Accept:'application/json', ...(body ? {'Content-Type':'application/json'} : {})},
      ...(body ? {body: JSON.stringify(body)} : {})});
    if (!response.ok) {
      await response.body?.cancel();
      const error = Error('ticktick_http_'+response.status);
      error.httpStatus = response.status;
      throw error;
    }
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }
  return {
    async list(projectId) {
      checkProject(projectId);
      const result = await request('/project/'+projectId+'/data');
      if (result?.project?.id !== projectId || result.project.closed === true || !Array.isArray(result.tasks) ||
          result.tasks.some(task => task.projectId !== projectId || !validId(task.id)) ||
          new Set(result.tasks.map(t=>t.id)).size !== result.tasks.length) throw Error('ticktick_project_mismatch');
      return result.tasks;
    },
    async get(projectId, id) {
      checkProject(projectId);
      if (!validId(id)) throw Error('ticktick_task_id_invalid');
      const result = await request('/project/'+projectId+'/task/'+id);
      if (result?.id !== id || result.projectId !== projectId) throw Error('ticktick_task_mismatch');
      return result;
    },
    async save(projectId, id, data) {
      checkProject(projectId);
      if (id !== null && !validId(id)) throw Error('ticktick_task_id_invalid');
      const result = await request(id ? '/task/'+id : '/task', {...data,projectId,...(id ? {id} : {})});
      if (!id && (!validId(result?.id) || result.projectId !== projectId)) throw Error('ticktick_create_unverified');
      return result?.id ?? id;
    }
  };
}

const volatility = new Set(['modifiedTime','etag','etimestamp','modifiedBy']);
export function protectedFields(task, changed) {
  return Object.fromEntries(Object.entries(task).filter(([k])=>!volatility.has(k) && !changed.includes(k)));
}
export function checkProtected(before, after, changed) {
  if (!isDeepStrictEqual(protectedFields(before,changed),protectedFields(after,changed)))
    throw Error('other_task_fields_changed');
}
