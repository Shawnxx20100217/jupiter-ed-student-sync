// Local first-install helper. Only the student's browser, TickTick, and gh secret set see credentials.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const origin = 'http://127.0.0.1:8765';
const callback = origin + '/callback';
const scope = 'tasks:read tasks:write';
const securityHeaders = { 'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
  'Content-Security-Policy':"default-src 'none'; form-action 'self' https://ticktick.com; frame-ancestors 'none'; base-uri 'none'",
  'Referrer-Policy':'no-referrer' };

export function authorizationURL(clientId, state) {
  const url = new URL('https://ticktick.com/oauth/authorize');
  url.search = new URLSearchParams({client_id:clientId,scope,state,redirect_uri:callback,response_type:'code'});
  return url.href;
}

export async function exchangeCode({id,secret},code,fetchImpl=fetch) {
  const response=await fetchImpl('https://ticktick.com/oauth/token',{
    method:'POST', redirect:'error',signal:AbortSignal.timeout(20000),
    headers:{Authorization:'Basic '+Buffer.from(id+':'+secret).toString('base64'),
      'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({code,grant_type:'authorization_code',scope,redirect_uri:callback})
  });
  if (!response.ok) throw Error('oauth');
  const payload=await response.json();
  if (typeof payload.access_token!=='string' || !payload.access_token || /\s/.test(payload.access_token))
    throw Error('oauth');
  if (typeof payload.scope==='string' &&
    !scope.split(' ').every(wanted=>payload.scope.split(/[,\s]+/).includes(wanted))) throw Error('scope');
  return payload.access_token;
}

export async function run(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '')) throw Error('用法：node setup/authorize-ticktick.mjs GitHub用户名/本人私有仓库');
  const result = JSON.parse(execFileSync('gh',['repo','view',repo,'--json','nameWithOwner,isPrivate,viewerPermission'],{encoding:'utf8'}));
  if (result.isPrivate !== true || result.viewerPermission !== 'ADMIN' ||
    result.nameWithOwner.toLowerCase() !== repo.toLowerCase()) throw Error('需要选择自己管理的私有仓库。');
  const state=randomBytes(32).toString('hex'), entry=randomBytes(32).toString('hex');
  let credentials, used=false;
  const html = (res,status,body) => {
    res.writeHead(status,{...securityHeaders,'Content-Type':'text/html; charset=utf-8'});
    res.end('<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><title>连接自己的滴答</title>'+body+'</html>');
  };
  const stop = () => { server.close(); server.closeIdleConnections?.(); };
  const server = createServer(async (req,res) => {
    try {
      if (req.headers.host !== '127.0.0.1:8765') return html(res,403,'地址不正确。');
      const url = new URL(req.url,origin);
      if (req.method==='GET' && url.pathname==='/start' && url.searchParams.get('key')===entry) {
        return html(res,200,'<h1>连接自己的 TickTick</h1><p>在 TickTick 开发者页面为自己的应用填写回调地址 <code>'+callback+'</code>，然后将两个值填在此处。本页运行在自己的电脑上。</p><form method="post" action="/connect"><input type="hidden" name="key" value="'+entry+'"><label>Client ID <input required name="id" autocomplete="off"></label><br><label>Client Secret <input required type="password" name="secret" autocomplete="off"></label><br><button>去 TickTick 授权</button></form>');
      }
      if (req.method==='POST' && url.pathname==='/connect' && req.headers.origin===origin && !credentials && !used) {
        let body='';
        for await (const chunk of req) { body+=chunk; if (body.length>4096) return html(res,413,'表单过大。'); }
        const form=new URLSearchParams(body);
        const id=form.get('id'),secret=form.get('secret');
        if (form.get('key')!==entry || !id || !secret || /[\s:]/.test(id) || /\s/.test(secret)) return html(res,400,'表单无效。');
        credentials={id,secret};
        res.writeHead(303,{...securityHeaders,Location:authorizationURL(id,state)}); return res.end();
      }
      if (req.method==='GET' && url.pathname==='/callback' && credentials && !used && url.searchParams.get('state')===state) {
        used=true;
        const code=url.searchParams.get('code');
        if (!code) { html(res,400,'授权已取消，仓库密钥未写入。'); return stop(); }
        const token=await exchangeCode(credentials,code);
        credentials=null;
        execFileSync('gh',['secret','set','TICKTICK_TOKEN','--repo',repo],{input:token,stdio:['pipe','ignore','ignore']});
        html(res,200,'<h1>已将滴答授权保存到你的私有仓库</h1><p>可以关闭本页，返回安装说明。</p>'); return stop();
      }
      html(res,404,'请使用终端刚显示的安装链接。');
    } catch {
      html(res,502,'授权或保存未成功。请回到终端检查 GitHub 登录、回调地址，再重新运行。');
      process.exitCode=1; stop();
    }
  });
  server.on('error',()=>{console.error('本地 8765 端口无法使用。关闭其他安装窗口后重试。');process.exitCode=1;});
  server.setTimeout(30000);
  const timer=setTimeout(()=>{ console.error('本次授权已超时，请重新运行。');process.exitCode=1;stop(); },600000);
  timer.unref();server.on('close',()=>clearTimeout(timer));
  server.listen(8765,'127.0.0.1',()=>console.log('在本机浏览器打开 '+origin+'/start?key='+entry+'（此链接仅供本机本次使用）。'));
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  run(process.argv[2]).catch(()=>{console.error('请先登录 GitHub CLI，再提供自己管理的私有仓库地址（用户名/仓库名）。');process.exitCode=1;});
}
