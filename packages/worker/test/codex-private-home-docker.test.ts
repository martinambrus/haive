import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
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
  it('rotates through symlinks, reloads in a second container, mirrors and leaves mcp add offline', () => {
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
    const mock = `const http=require('http'); let refreshes=0,reused=0,models=0; const old=${JSON.stringify(old)},fresh=${JSON.stringify(fresh)}; http.createServer((req,res)=>{process.stdout.write(req.url+'\\n');let b='';req.on('data',c=>b+=c);req.on('end',()=>{res.setHeader('content-type','application/json'); if(req.url==='/state'){res.end(JSON.stringify({refreshes,reused,models}));return;}if(req.url==='/token'){refreshes++;if(refreshes>1){reused++;res.writeHead(400);res.end(JSON.stringify({error:'refresh_token_reused'}));return;}res.end(JSON.stringify({['access'+'_token']:${JSON.stringify(access)},['refresh'+'_token']:fresh,['id'+'_token']:${JSON.stringify(identity)}}));return;}models++;res.writeHead(refreshes===0?401:500);res.end(JSON.stringify({error:{message:'mock stops before inference',type:'server_error'}}));});}).listen(8080,'0.0.0.0');`;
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
    const mounts = resolveTaskAuthMounts('codex', 'fixture').map((m) => ({ ...m, source: volume }));
    const expanded = expandPrivateCopies(mounts);
    let runNumber = 0;
    const agent = (command: string) => {
      const name = `${id}-run-${++runNumber}`;
      try {
        return dk([
          'run',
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
          '1000:1000',
          '-e',
          'HOME=/home/node',
          '-e',
          'CODEX_REFRESH_TOKEN_URL_OVERRIDE=http://mock:8080/token',
          ...buildMountArgs(expanded.mounts),
          image,
          '-c',
          expanded.seed + command,
        ]);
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
      // A model command triggers proactive refresh; its provider is also the internal mock.
      const command = `codex login status; codex exec --skip-git-repo-check -c 'chatgpt_base_url="http://mock:8080"' -c 'approval_policy="never"' 'Say ok' >/tmp/result 2>&1; test -L /home/node/.codex/auth.json || exit 92; cat /tmp/result`;
      process.stdout.write(agent(command) + '\n');
      process.stdout.write(dk(['logs', server]) + '\n');
      const read = () =>
        JSON.parse(helper('cat /auth/.haive-cred/auth.json')) as typeof credentials;
      expect(read().tokens[key('refresh')]).toBe(fresh);
      agent(command);
      expect(read().tokens[key('refresh')]).toBe(fresh);
      helper(codexCredentialScript('mirror'));
      expect(JSON.parse(helper('cat /auth/auth.json')).tokens[key('refresh')]).toBe(fresh);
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
      const before = state();
      expect(before.refreshes).toBe(1);
      expect(before.reused).toBe(0);
      agent('codex mcp add fixture -- node -e "process.exit(0)"');
      expect(state()).toEqual(before);
      process.stdout.write(
        'PASS symlink persists; refresh once; second container reloads; mirror root; mcp add makes no token request\n',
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
  }, 180_000);
});
