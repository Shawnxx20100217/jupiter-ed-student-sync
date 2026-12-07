import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { resolveStudentProfile } from './lists.mjs';

export function workerIdentity(repoId, anchor) {
  if (!/^[1-9]\d*$/.test(repoId) || typeof anchor !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(anchor))
    throw Error('仓库或反馈清单标识无效。');
  return { name: 'student-planner-' + repoId, lock:createHash('sha256').update(repoId+'/'+anchor).digest('hex') };
}

export async function checkCloudflare({accountId,token,name,lock}, fetchImpl = fetch) {
  if (!/^[0-9a-f]{32}$/i.test(accountId || '') || !token || /\s/.test(token))
    throw Error('Cloudflare 账户 ID 或部署授权无效。');
  const get = path => fetchImpl('https://api.cloudflare.com/client/v4/accounts/' + accountId + path,
    {headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(20000)});
  const subscriptions = await get('/subscriptions');
  if (![401,403].includes(subscriptions.status)) {
    const s = await subscriptions.json();
    if (!subscriptions.ok || !s.success || !Array.isArray(s.result)) throw Error('无法核对 Cloudflare 套餐。');
    if (s.result.some(x => {
      const label = [x.rate_plan?.id,x.rate_plan?.public_name,x.product?.name].filter(Boolean).join(' ');
      return /workers?/i.test(label) && !/free/i.test(label) && !['expired','cancelled','canceled'].includes(x.state);
    })) throw Error('发现非免费 Workers 订阅，已停止部署。');
  } // A scoped key often cannot see billing. Both explicit billing attestations precede this step.
  const res = await get('/workers/scripts/'+name+'/settings');
  const response = await res.json();
  // Wrangler recognizes both codes as the script/service not existing on this account.
  if ([400,404].includes(res.status) && !response.success && response.errors?.some(e => [10007,10090].includes(e.code))) return;
  if (!res.ok || !response.success || !Array.isArray(response.result?.bindings))
    throw Error('无法确认目标 Worker 的身份，请核对同一 Cloudflare 账户与 Workers Scripts 权限。');
  if (!response.result.bindings.some(b => b.name === 'STUDENT_INSTANCE' && b.type === 'plain_text' && b.text === lock))
    throw Error('此名称已被另一套规划器使用或绑定清单已改变，部署已停止。');
}

export async function deploy(env=process.env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
      env.GITHUB_REF !== 'refs/heads/'+env.STUDENT_DEFAULT_BRANCH || env.STUDENT_PRIVATE !== 'true' ||
      env.WORKERS_FREE_CONFIRMED !== 'true' || env.ACTIONS_HARD_CAP_CONFIRMED !== 'true')
    throw Error('请从自己的私有仓库默认分支启动，并先核对两项零额外收费条件。');
  const profile = JSON.parse(env.STUDENT_PROFILE);
  const identity = workerIdentity(env.GITHUB_REPOSITORY_ID,profile.ticktickAnchorId);
  await checkCloudflare({accountId:env.CLOUDFLARE_ACCOUNT_ID,token:env.CLOUDFLARE_API_TOKEN,...identity});
  const resolved = await resolveStudentProfile(env.TICKTICK_TOKEN,profile,{create:true,repositoryId:env.GITHUB_REPOSITORY_ID});
  const dir = await mkdtemp(join(tmpdir(),'student-planner-'));
  try {
    const secretPath = join(dir,'bindings.json');
    await writeFile(secretPath,JSON.stringify({STUDENT_PROFILE:JSON.stringify(resolved),TICKTICK_TOKEN:env.TICKTICK_TOKEN}),{mode:0o600});
    const config = fileURLToPath(new URL('../planner/wrangler.jsonc',import.meta.url));
    const exe = resolve(env.RUNNER_TEMP,'student-tools','node_modules','.bin','wrangler');
    // One Wrangler deployment publishes a complete version with both secrets, not a half-bound Worker.
    execFileSync(exe,['deploy','--config',config,'--name',identity.name,'--secrets-file',secretPath,
      '--var','STUDENT_INSTANCE:'+identity.lock,'--var','PLANNER_ENABLED:true'],{
      env:{PATH:env.PATH,HOME:env.HOME,CI:'true',WRANGLER_SEND_METRICS:'false',
        CLOUDFLARE_API_TOKEN:env.CLOUDFLARE_API_TOKEN,CLOUDFLARE_ACCOUNT_ID:env.CLOUDFLARE_ACCOUNT_ID},
      stdio:'inherit'
    });
    console.log('已发布 '+identity.name+'。到本人的滴答「学习安排」专用清单查看排程。');
  } finally { await rm(dir,{recursive:true,force:true}); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  deploy().catch(error => {
    // Never print upstream request bodies, file contents, or process environments.
    console.error(/^[\u3400-\u9fff]/.test(error.message) ? error.message : '部署未完成，请检查本次工作流中失败的步骤与授权配置。');
    process.exitCode=1;
  });
}
