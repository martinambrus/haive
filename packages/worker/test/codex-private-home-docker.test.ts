import { randomBytes } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { resolveTaskAuthMounts } from '../src/sandbox/task-auth-volume.js';
import { expandPrivateCopies } from '../src/sandbox/sandbox-runner.js';
import { buildMountArgs } from '../src/sandbox/docker-runner.js';
import { codexCredentialScript } from '../src/sandbox/codex-credentials.js';

const enabled = process.env.CODEX_PRIVATE_HOME_DOCKER_TEST === '1';
const image = 'haive-cli-sandbox:codex-0.180.0-2c739d0895d90977';
const label = 'haive.test=t907b';
const key = (part: string) => `${part}_token`;
function jwt(exp: number) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode({ exp, iat: exp - 3600, email: randomBytes(6).toString('hex') + '@example.invalid', iss: 'https://auth.openai.com', sub: randomBytes(12).toString('hex'), 'https://api.openai.com/auth': { chatgpt_account_id: randomBytes(12).toString('hex'), chatgpt_plan_type: 'plus', chatgpt_user_id: randomBytes(12).toString('hex') } })}.${randomBytes(32).toString('base64url')}`;
}
function dk(args: string[]) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    timeout: 60_000,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

// Real Docker and CLI refresh/persist semantics cannot be faked. Opt-in, exceeds the unit budget.
describe.skipIf(!enabled)('Codex private login contract (0.180.0)', () => {
  it.each(['concurrent', 'root-home mcp add'] as const)(
    'checks %s with an expiring token',
    async (scenario) => {
      const id = `t907b-${randomBytes(6).toString('hex')}`;
      const network = `${id}-net`,
        volume = `${id}-home`,
        server = `${id}-mock`;
      const now = Math.floor(Date.now() / 1000);
      const old = randomBytes(32).toString('hex'),
        fresh = randomBytes(32).toString('hex');
      const access = jwt(now + 3600),
        identity = jwt(now + 3600);
      const credentials = {
        auth_mode: 'chatgpt',
        tokens: {
          [key('access')]: jwt(now - 60),
          [key('refresh')]: old,
          [key('id')]: identity,
          account_id: randomBytes(12).toString('hex'),
        },
        last_refresh: new Date(0).toISOString(),
      };
      const mock = `const http=require('http'); let refreshes=0,reused=0,models=0,newAccessRequests=0,oldRefreshRequests=0; const arrivals=[]; const old=${JSON.stringify(old)},fresh=${JSON.stringify(fresh)},access=${JSON.stringify(access)};
http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{
if(req.url==='/start'){arrivals.push(res);if(arrivals.length===2)arrivals.forEach(r=>r.end('go'));return;}
res.setHeader('content-type','application/json');
if(req.url==='/state'){res.end(JSON.stringify({refreshes,reused,models,newAccessRequests,oldRefreshRequests}));return;}
if(req.url==='/token'){refreshes++;const body=JSON.parse(b);if(body['refresh'+'_token']===old)oldRefreshRequests++;if(refreshes>1){reused++;res.writeHead(400);res.end(JSON.stringify({error:'refresh_token_reused'}));return;}
setTimeout(()=>res.end(JSON.stringify({['access'+'_token']:access,['refresh'+'_token']:fresh,['id'+'_token']:${JSON.stringify(identity)}})),1000);return;}
models++;if(req.headers.authorization==='Bearer '+access)newAccessRequests++;
res.setHeader('content-type','text/event-stream');
const response={id:'resp_fixture',object:'response',created_at:Math.floor(Date.now()/1000),status:'completed',model:'gpt-5.4',output:[{id:'msg_fixture',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'ok',annotations:[]}]}],usage:{input_tokens:1,output_tokens:1,total_tokens:2}};
for(const event of [{type:'response.created',response:{...response,status:'in_progress',output:[]}},{type:'response.output_item.done',output_index:0,item:response.output[0]},{type:'response.completed',response}])res.write('data: '+JSON.stringify(event)+'\\n\\n');res.end();
});}).listen(8080,'0.0.0.0');`;
      const helper = (script: string) =>
        dk([
          'run',
          '--rm',
          '--label',
          label,
          '--network',
          network,
          '--entrypoint',
          'sh',
          '--user',
          '0:0',
          '-v',
          `${volume}:/auth`,
          image,
          '-c',
          script,
        ]);
      const mounts = resolveTaskAuthMounts('codex', 'fixture').map((m) => ({
        ...m,
        source: volume,
      }));
      const expanded = expandPrivateCopies(mounts);
      let runNumber = 0;
      const agent = async (command: string, rootHome = false) => {
        const name = `${id}-run-${++runNumber}`;
        try {
          const result = await promisify(execFile)(
            'docker',
            [
              'run',
              '--pull',
              'never',
              '--rm',
              '--name',
              name,
              '--label',
              label,
              '--network',
              network,
              '--entrypoint',
              'sh',
              '--user',
              rootHome ? '0:0' : '1000:1000',
              '-e',
              'HOME=/home/node',
              '-e',
              'CODEX_REFRESH_TOKEN_URL_OVERRIDE=http://mock:8080/token',
              ...buildMountArgs(
                rootHome
                  ? [{ source: volume, target: '/home/node/.codex', readOnly: false }]
                  : expanded.mounts,
              ),
              image,
              '-c',
              (rootHome ? '' : expanded.seed) + command,
            ],
            { encoding: 'utf8', timeout: 90_000 },
          );
          return result.stdout;
        } finally {
          try {
            dk(['rm', '-f', name]);
          } catch {}
        }
      };
      try {
        dk(['network', 'create', '--internal', '--label', label, network]);
        dk(['volume', 'create', '--label', label, volume]);
        dk([
          'run',
          '-d',
          '--name',
          server,
          '--label',
          label,
          '--network',
          network,
          '--network-alias',
          'mock',
          '--entrypoint',
          'node',
          image,
          '-e',
          mock,
        ]);
        helper(
          `printf '%s' '${JSON.stringify(credentials)}' > /auth/auth.json; ${codexCredentialScript('ensure')}`,
        );
        const command = `codex exec --skip-git-repo-check -c 'chatgpt_base_url="http://mock:8080"' -c 'approval_policy="never"' 'Say ok'`;
        const state = () =>
          JSON.parse(
            dk([
              'run',
              '--rm',
              '--label',
              label,
              '--network',
              network,
              '--entrypoint',
              'node',
              image,
              '-e',
              "fetch('http://mock:8080/state').then(r=>r.text()).then(s=>process.stdout.write(s))",
            ]),
          );
        if (scenario === 'root-home mcp add') {
          const beforeMcp = state();
          await agent('codex mcp add fixture -- node -e "process.exit(0)"', true);
          const afterMcp = state();
          process.stdout.write(JSON.stringify({ beforeMcp, afterMcp }) + '\n');
          expect(afterMcp).toEqual(beforeMcp);
          return;
        }
        const barrier = `node -e "fetch('http://mock:8080/start').then(r=>r.text())" && `;
        const concurrent = await Promise.allSettled([
          agent(barrier + command),
          agent(barrier + command),
        ]);
        const afterConcurrent = state();
        process.stdout.write(
          JSON.stringify({
            afterConcurrent,
            exits: concurrent.map((r) =>
              r.status === 'fulfilled' ? 0 : (r.reason.code ?? 'error'),
            ),
          }) + '\n',
        );
        expect(afterConcurrent.oldRefreshRequests).toBe(1);
        expect(afterConcurrent.refreshes).toBe(1);
        expect(afterConcurrent.reused).toBe(0);
        for (const result of concurrent) expect(result.status).toBe('fulfilled');
        const read = () =>
          JSON.parse(helper('cat /auth/.haive-cred/auth.json')) as typeof credentials;
        expect(read().tokens[key('refresh')]).toBe(fresh);
        const beforeSecond = state();
        await agent(command);
        expect(state().newAccessRequests).toBeGreaterThan(beforeSecond.newAccessRequests);
        helper(codexCredentialScript('mirror'));
        expect(JSON.parse(helper('cat /auth/auth.json')).tokens[key('refresh')]).toBe(fresh);
        process.stdout.write(
          'PASS concurrent refresh serialized; second container exit 0 uses new access; root-home mcp add offline\n',
        );
      } finally {
        try {
          dk(['rm', '-f', server]);
        } catch {}
        try {
          dk(['volume', 'rm', volume]);
        } catch {}
        try {
          dk(['network', 'rm', network]);
        } catch {}
      }
    },
    180_000,
  );
});
