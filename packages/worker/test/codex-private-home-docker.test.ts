import { randomBytes } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  mergeCliMcpIntoTaskVolume,
  resolveTaskAuthMounts,
} from '../src/sandbox/task-auth-volume.js';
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
  async function runContract(sharedNewer?: boolean | 'prestart') {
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
    const mock = `const http=require('http'); let refreshes=0,reused=0,models=0,newAccessRequests=0,oldRefreshRequests=0; const old=${JSON.stringify(old)},fresh=${JSON.stringify(fresh)},access=${JSON.stringify(access)};
http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{
res.setHeader('content-type','application/json');
if(req.url==='/state'){res.end(JSON.stringify({refreshes,reused,models,newAccessRequests,oldRefreshRequests}));return;}
if(req.url==='/token'){refreshes++;const body=JSON.parse(b);if(body['refresh'+'_token']===old)oldRefreshRequests++;if(refreshes>1){reused++;res.writeHead(400);res.end(JSON.stringify({error:'refresh_token_reused'}));return;}
setTimeout(()=>res.end(JSON.stringify({['access'+'_token']:access,['refresh'+'_token']:fresh,['id'+'_token']:${JSON.stringify(identity)}})),1000);return;}
models++;if(req.headers.authorization==='Bearer '+access)newAccessRequests++;
res.writeHead(400);res.end(JSON.stringify({error:{message:'fixture model reply unavailable',type:'invalid_request_error'}}));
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
      } catch (err) {
        // The stub model response may error; authentication is asserted at the HTTP seam.
        if (rootHome) throw err;
        return String((err as { code?: unknown }).code);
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
      const command = `timeout 20s codex exec --skip-git-repo-check -c 'chatgpt_base_url="http://mock:8080"' -c 'approval_policy="never"' 'Say ok'`;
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
      if (sharedNewer === 'prestart') {
        const refresh = codexCredentialScript('refresh', '/home/node/.codex');
        await Promise.all([agent(refresh, true), agent(refresh, true)]);
        expect(state()).toMatchObject({
          refreshes: 1,
          oldRefreshRequests: 1,
          reused: 0,
          models: 0,
        });
        expect(JSON.parse(helper('cat /auth/auth.json')).tokens[key('refresh')] === fresh).toBe(
          true,
        );
        await agent(command);
        expect(state().newAccessRequests).toBeGreaterThan(0);
        expect(state().refreshes).toBe(1);
        return;
      }
      if (sharedNewer === undefined) {
        // No root-home MCP command: the first private agent must rotate the login itself.
        expect(state().refreshes).toBe(0);
        const first = await agent(
          `${command}; test -L /home/node/.codex/auth.json || exit 92; printf '\nPRIVATE_AUTH_LINK_PRESERVED\n'`,
        );
        const afterFirst = state();
        process.stdout.write(JSON.stringify({ afterFirst }) + '\n');
        expect(afterFirst.refreshes).toBe(1);
        expect(afterFirst.oldRefreshRequests).toBe(1);
        expect(afterFirst.reused).toBe(0);
        expect(afterFirst.newAccessRequests).toBeGreaterThan(0);
        // agent() tolerates the stub model error; this marker also makes a failed link check fail.
        expect(first).toContain('PRIVATE_AUTH_LINK_PRESERVED');
        expect(JSON.parse(helper('cat /auth/.haive-cred/auth.json')).tokens[key('refresh')]).toBe(
          fresh,
        );
        await agent(command);
        const afterSecond = state();
        process.stdout.write(JSON.stringify({ afterSecond }) + '\n');
        expect(afterSecond.newAccessRequests).toBeGreaterThan(afterFirst.newAccessRequests);
        expect(afterSecond.refreshes).toBe(1);
        expect(afterSecond.oldRefreshRequests).toBe(1);
        expect(afterSecond.reused).toBe(0);
        helper(codexCredentialScript('mirror'));
        expect(JSON.parse(helper('cat /auth/auth.json')).tokens[key('refresh')]).toBe(fresh);
        process.stdout.write(
          'PASS private refresh preserves link; second agent reuses fresh access; mirror root\n',
        );
        return;
      }
      if (sharedNewer)
        helper(
          `node -e 'const fs=require("fs"); const p="/auth/.haive-cred/auth.json"; const c=JSON.parse(fs.readFileSync(p)); c.tokens["refresh"+"_token"]=${JSON.stringify(fresh)}; c.tokens["access"+"_token"]=${JSON.stringify(access)}; c.last_refresh=new Date().toISOString(); fs.writeFileSync(p,JSON.stringify(c)); fs.utimesSync("/auth/auth.json",100,100);'`,
        );
      const beforeMcp = state();
      let mcpCalls = 0;
      await mergeCliMcpIntoTaskVolume(
        id,
        'codex',
        image,
        [{ name: 'fixture', command: 'node', args: ['-e', 'process.exit(0)'] }],
        {
          volumeExists: async () => true,
          run: async (opts: import('../src/sandbox/docker-runner.js').DockerRunOpts) => {
            if (opts.cmd[2]!.includes("'mcp' 'add'")) mcpCalls++;
            await agent(opts.cmd[2]!.replace("root='/auth'", "root='/home/node/.codex'"), true);
            return { exitCode: 0, stdout: '', stderr: '', durationMs: 0, timedOut: false };
          },
        } as unknown as import('../src/sandbox/docker-runner.js').DockerRunner,
      );
      expect(mcpCalls).toBe(1);
      const afterMcp = state();
      process.stdout.write(JSON.stringify({ beforeMcp, afterMcp }) + '\n');
      expect(afterMcp.refreshes).toBe(sharedNewer ? 0 : 1);
      expect(afterMcp.oldRefreshRequests).toBe(sharedNewer ? 0 : 1);
      const read = () =>
        JSON.parse(helper('cat /auth/.haive-cred/auth.json')) as typeof credentials;
      expect(read().tokens[key('refresh')]).toBe(fresh);
      for (let turn = 0; turn < 2; turn++) {
        const before = state();
        await agent(command);
        const after = state();
        process.stdout.write(JSON.stringify({ turn, before, after }) + '\n');
        expect(after.newAccessRequests).toBeGreaterThan(before.newAccessRequests);
        expect(after.oldRefreshRequests).toBe(sharedNewer ? 0 : 1);
        expect(after.reused).toBe(0);
      }
      helper(codexCredentialScript('mirror'));
      expect(JSON.parse(helper('cat /auth/auth.json')).tokens[key('refresh')]).toBe(fresh);
      process.stdout.write(
        'PASS MCP credential carry; both agents sent new access token; no spent refresh\n',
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
  }

  it('refreshes just once before concurrent starts', () => runContract('prestart'), 180_000);
  it.each([false, true])(
    'carries credentials around root-home MCP commands (shared newer: %s)',
    runContract,
    180_000,
  );
  it(
    'persists a private-agent refresh through the auth link for the next agent and root mirror',
    () => runContract(),
    180_000,
  );
});
