# Benchmark observation composition (T867)

> **Re-verified 2026-12-20: Shipped.** Composition and the production command wiring (#1524 `e97ab9e7b`, production judge launcher #1542 `c38ccfd47`, `bench run` integration #1547 `15ff704f8`). Real contestant and judge runs wait for the owner's approval.

Status: approved 2026-12-18 (owner Q&A, all recommended options; design synthesized from two read-only analyses on main 93eea28bc). Progress: T868 shipped as #1514; PR 1 (replay half) shipped as #1513; PR 2 (seams) in review. Board T867 tracks the rest.

## Goal
`bench run` and the judge port can run a real contestant observation and a real judge call in an isolated, proven scope, zero-spend until G3's approval gate. Today `bench run` refuses `runtime_not_wired` (bench-commands.ts:388), `productionBenchDeps` wires no port (bench-runtime.ts:31-37), an implementation unit refuses `apply_unavailable`, and the judge port is unwired.

## Verified facts (session re-checked)
- `classifyExisting` (run.ts:311-319): finalized -> `already_finalized` forever; `dispatchedAt === null` -> resume. `cancelUnsent` at run.ts:386-389 finalizes. `STOPPING` (run.ts:557-561) has three codes.
- An internal Docker network still reaches its gateway IP; haive-api (:3001) and haive-web (:3000) publish on all interfaces, Postgres on 127.0.0.1 only (docker inspect, Docker 29.10.1, Docker Desktop).
- Production gateway (`sandbox/egress-gateway.ts`): image `ubuntu/squid:latest` (:10), upstream default `bridge` (:18, :99), unlabelled internal network (:79), swallowed cleanup (:49-71); 14 empty `haive-egress-*` networks leaked on this host. Squid `dstdomain` without `-n` (squid-config.ts:91-93). Filed as T868.
- `judge-evidence.ts:56` accepts only network `none`; `sandbox-runner.ts:252-255` refuses owned runs with egress (`network_unowned`).

## Architecture
- Host controller (`bench` on the host; the compose worker sets DOCKER_HOST so the guard refuses there) owns every docker object and secret. A host-process child runs the kernel inside a scope the controller already built and proved.
- Per slot: `preflight` (read-only, never writes) -> reserve -> `prove(req)` -> stamp (`markRunDispatched`) -> `execute`. `prove` builds the scope, measures it by exact-id `docker inspect`, runs the isolation probe and acquires the credential lease; every fallible step is before the stamp.
- `prove` refusal: `proof_refused`, run stays reserved and unstamped (resumable by `classifyExisting`; `bench cancel` settles it), `proof_refused` joins `STOPPING`. Never `cancelUnsent` (one docker flake would permanently hole the approved matrix). `prove` returns a handle run.ts releases on every early exit.
- Scope per observation (one gateway per observation; 1:1 with the journal and ownership labels):
  - N: `--internal` + `com.docker.network.bridge.inhibit_ipv4=true`, labelled; members sandbox, gateway, retrieval.
  - U: owned non-internal upstream for the gateway only (never the default bridge).
  - S: retrieval and the observation's own Postgres only.
  - Gateway: repo-built squid image pinned by id, `--pull never`, read-only root, tmpfs over its VOLUMEs, no ports, config by env plus entrypoint; proxy URL = gateway address on N from inspect.
  - Postgres: disposable per-observation container (never the dev DB), loopback-published port plus a leg on S.
  - Retrieval: a container on N reached by alias (alias in `noProxyHosts`), not a host process (benchmarks.md:1083-1085 changes).
- Allowlist: `egressProfile(transport)` pure, adapter defaults only (claude-code: api.anthropic.com; ollama-claude: ollama.com, *.ollama.com); `allowlistHash` = hash(profile, squid.conf sha256, gateway image id). Contestants: `cohort.transport.egressHash` (cohort.ts:82, first producer); judge: new `JudgeProfile.egressHash`. Mismatch refuses `egress_mismatch` before spend.
- Proof (hashed evidence record): config conformance; exact-id inspect facts; a probe container through the same owned path. Positives: gateway :3128 answers; `CONNECT` to the pinned host gets 200 (handshake only, no provider call). Negatives: N's gateway IP, host.docker.internal, dev-stack names, live DB/Redis endpoints, public IPs unreachable; proxy `CONNECT` to other hosts and private IPs 403. Access-log summary after the call.
- Typed network fact replaces the string (judge and contestant): `none | {mode:'gateway', network, internal:true, hostAddress:'inhibited', gatewayContainerId, allowlistHash, proxyEnv}`; the gateway is not in `created.containers`. Sandbox env measured through an awaited `beforeStart` inspect hook (owned-container.ts:267 today fires `created` unawaited).
- Child frames carry metadata and digests; bytes travel as files (1 MiB child output cap). The lease env travels only in the single stdin `run` frame.
- Apply restore: pack-only `restoreBase` from key-free `inputs.state`; split the overloaded `apply_unavailable`.
- Zero spend until G3: empty credential registry (only writer: owner command `bench credential register`, secret on stdin, file 0600, refuses an existing ref); plan-hash and account gates; admission ledger; `gateway_unwired` / `retrieval_unwired` refusals; the judge port is built only by the G3 command.

## PR order (each reverts alone, none migrates)
0. T868 production egress hardening (squid `-n` and private-range deny for every run, labelled networks plus reaper, pinned image digest, owned upstream, port-probe readiness), owner-approved first.
1. Replay half: pack-only `restoreBase`, `apply_unavailable` split (~500).
2. Seams: production `DockerPort` (T866 fields, `assertDockerSelection`, DOCKER_CONFIG contradiction resolved), `prove` + `proof_refused`, awaited `beforeStart`, typed network fact, additive evidence fields, `CredentialBroker.check` (~1,100).
3. Child `run`/`result` frames and in-child executor (~900).
4. Gateway scope builder, `egressProfile`, proof probe, image target, gated docker row with decoy listener and open control network (`control_inconclusive` when the control cannot reach the decoy).
5. Contestant composition: resources, per-observation Postgres, lease, recovery wiring (`recoverObservationScope`, `broker.recover`), `bench credential register` (~1,400; split if over).
6. Retrieval container and image target (~1,200).
7. Judge port (~900).

## Unmeasured on Docker Desktop (gated docker rows measure them, PR 4)
`inhibit_ipv4` with `--internal`; layer-2 reach between squid and sandbox on such a network; embedded DNS forwarding on N; alias DNS on internal networks; published ports and loopback publish on a two-leg container; squid under `--cap-drop ALL` with read-only root; plain WSL bind of the scope directory; `volume create --opt device=`.

## Rollback
Revert PRs in reverse order. No migration. Plans built with `egressHash` need re-approval. Leftover docker objects are removed by exact journal id.

## Owner decisions (2026-12-18 Q&A, all recommended options)
1. Network: benchmark containers may join a private gateway network; the `none`-only check becomes the typed gateway fact; isolation proven per observation before the stamp; a failed proof leaves the slot resumable and stops the experiment.
2. Credentials: new owner-only `bench credential register` (stdin secret, 0600 file, refuses an existing ref); the only registry writer.
3. Retrieval: the first G3 matrix includes retrieval-on cells; retrieval is a container on the observation's network.
4. T868: fix production egress first (small PR before the T867 gateway PR); the 14 leaked empty `haive-egress-*` networks were removed by exact id 2026-12-18 (log `removed-networks.txt`).
Session decisions: one gateway per observation; adapter-default allowlist only; repo-built id-pinned images (gateway and retrieval targets); disposable per-observation Postgres; `proof_refused` keeps the run reserved (B over A); PR order as above (several small PRs, owner rule).
