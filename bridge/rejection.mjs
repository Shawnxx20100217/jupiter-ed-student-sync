import {randomUUID} from 'node:crypto';

// A timed-out create is ambiguous; a server rejection is not. Store only random
// operation nonces and a hash of the installation identity, never academic data.
export function rejectionJournal(env, fetchImpl = fetch) {
  const repo = env.GITHUB_REPOSITORY;
  if (!/^[A-Za-z0-9-]+\/[\w.-]+$/.test(repo || '')) throw Error('rejection_journal_repo_invalid');
  const base = 'https://api.github.com/repos/'+repo+'/contents/';
  const headers = {Authorization:'Bearer '+env.GITHUB_TOKEN,Accept:'application/vnd.github+json',
    'X-GitHub-Api-Version':'2022-11-28','User-Agent':'student-source-publisher','Cache-Control':'no-cache'};
  const rejectedFile='planner-mirror-rejection.json', firstFile='planner-mirror-initialization.json';
  async function get(file) {
    const res=await fetchImpl(base+file+'?ref=sync-state',{headers,redirect:'error',signal:AbortSignal.timeout(18000)});
    if (res.status===404) return null;
    if (!res.ok) throw Error('rejection_journal_read_failed');
    const data=await res.json();
    return {sha:data.sha,body:JSON.parse(Buffer.from(data.content,'base64').toString('utf8'))};
  }
  async function save(file,old,value) {
    const res=await fetchImpl(base+file,{method:'PUT',headers:{...headers,'Content-Type':'application/json'},
      redirect:'error',signal:AbortSignal.timeout(18000),body:JSON.stringify({branch:'sync-state',
        content:Buffer.from(JSON.stringify(value)).toString('base64'),message:'Record mirror request status',
        ...(old?{sha:old.sha}:{})})});
    if (!res.ok && ![409,422].includes(res.status)) throw Error('rejection_journal_write_failed');
    return res.ok;
  }
  async function rejected(nonce) {return !!nonce && (await get(rejectedFile))?.body?.nonce===nonce;}
  return {
    rejected,
    async claimBootstrap(binding) {
      const nonce=randomUUID();
      const old=await get(firstFile);
      if (old && (old.body.binding!==binding || !(await rejected(old.body.nonce))))
        throw Error('initial_catalog_creation_unconfirmed');
      if (!(await save(firstFile,old,{schema:'initial-mirror-create.v1',binding,nonce})))
        throw Error('initial_catalog_creation_conflict');
      return nonce;
    },
    async store(nonce) {
      if (!/^[a-f0-9-]{36}$/.test(nonce)) throw Error('rejection_nonce_invalid');
      for(let attempt=0;attempt<3;attempt++) {
        const old=await get(rejectedFile);
        if (old?.body?.nonce===nonce) return;
        if (await save(rejectedFile,old,{schema:'rejected-mirror-create.v1',nonce})) return;
      }
      throw Error('rejection_journal_write_failed');
    }
  };
}
