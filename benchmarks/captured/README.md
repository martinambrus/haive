# Captured benchmark packs

The packs here are the runnable form of the authored packs in `benchmarks/packs/`. Each was produced with zero
spend (no model, provider or paid call) on local images, by the `bench` CLI of the commit named below, and is
the pack a benchmark run (G3) points at. The authored packs, their tests and their identity fixtures stay as
they are; nothing here edits them.

Every byte in this directory is tool output or a capture input, checked byte for byte by `bench capture --check`.
Never format or hand-edit it (it is in `.prettierignore`; pack objects are `-text` in `.gitattributes`). A
change is made by re-running the tools and committing their output, and a key change only through
`bench key-verification` or another sealed correction that appends to the key's correction log.

| Pack                       | From                                       | Verification plan                                     |
| -------------------------- | ------------------------------------------ | ----------------------------------------------------- |
| `php-reference-gemini-v1/` | `benchmarks/packs/php-reference-gemini-v1` | yes, authored by `gemini-4-neon-high` through agy     |
| `php-reference-claude-v1/` | `benchmarks/packs/php-reference-claude-v1` | yes, authored by `claude-opus-5-5` through `claude -p` |

`php-reference-v1` is not captured yet: its plan waits for an OpenAI author.

## How they were made

1. `bench runtime-pins` replaced each authored pack's runtime object with strict pins measured from the local
   `php:8.3-cli` image and a vendor tree built by `scripts/benchmark/build-vendor-tree.mjs` from the pack's own
   `composer.lock` (vendor tree hashes: gemini-v1 `48ad3d42…`, claude-v1 `649b3a16…`; vendor bytes are never
   tracked).
2. `bench capture` captured each pinned pack, with `--upstream upstream/<packId>/authoring.json`,
   `--runtime-evidence runtime-evidence.json` and producer build `commit:204d2c73bce17a3a363dab40a7fef42ded4dc710`
   (the command is under "Checking them" below, with `--out <dir>` in place of `--check`). The capture inputs in `upstream/<packId>/` were written by an author of the pack's own family
   (gemini-v1 by `gemini-4-neon-high` through agy, claude-v1 by a Claude agent), from contestant-visible inputs
   only. `runtime-evidence.json` records `toolchain: null`, so every family sees the same prompts.
3. gemini-v1 only: `bench key-verification --author agy-gemini-4-neon-high` added the verification plan (one
   correction-log entry; new `keyHash`, same `inputHash`), and `bench verify-canary` passed for both
   `isolated-once` units (`implement-a`, `implement-b`): the reference passes every expected test and lint path,
   and the untouched base fails at least one expected test. One Claude judge reviewed the plan and the reference
   (verdict codes only); its J1 finding (incomplete reference documentation) was fixed by the author, rechecked
   and passed.
4. Both packs: `bench key-plan-refs --author mechanical-root-binding` rebound the `plan-expand-c` rubric's root ref
   from the authored placeholder to the node id the captured prompt shows (one correction-log entry; new `keyHash`,
   same `inputHash`), so a plan citing the shown id instead of `self` grades like one citing `self`. The map is
   forced: the root is the unit's only plan ref and the tool requires it to equal the captured target id, so no
   author chooses anything (owner decision 2026-12-19). Grader readiness, the gemini-v1 verification plan and
   `bench capture --check` are unchanged.
5. claude-v1 only: `bench key-verification --author claude-p-opus-5-5` added the verification plan (one
   correction-log entry; new `keyHash`, same `inputHash`). The author was a fresh `claude -p` run (`claude-opus-5-5`,
   no session context, no subagents, no web tools, no MCP servers) in a workspace holding only the pack, the
   restored bases, the vendor tree and the section guide. `bench verify-canary` passed for both `isolated-once`
   units: the reference passes every expected test and lint path, and the untouched base fails at least one expected
   test. No Claude judge reviewed it, since a judge of the pack's own family is excluded; the owner reviews it.

## Checking them

From a checkout of the producer commit, with both local images present (`docker image inspect` by the ids in
`runtime-evidence.json`; nothing is pulled):

```sh
pnpm -s bench capture --pack "$PWD/benchmarks/captured/<packId>" \
  --upstream "$PWD/benchmarks/captured/upstream/<packId>/authoring.json" \
  --producer-build commit:204d2c73bce17a3a363dab40a7fef42ded4dc710 \
  --runtime-evidence "$PWD/benchmarks/captured/runtime-evidence.json" --check
```

It prints `{"result":"fresh"}`. The preparation image is a local build id, so the check reproduces only on a
host holding that image (T871). The canary needs the vendor tree: `bench verify-canary --pack <abs pack dir>
--unit <unitId> --vendor-dir <abs vendor dir>`.

Grading follows the authored packs' rule: a pack is left out of the report of any model whose family generated
it.
