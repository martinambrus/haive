# Native exec JSONL: measured echo only

Pinned payload: 1.5.5-R11585.1, SHA256 cd34211ca3e22a1847108c0ea2631a54f5e682b5c4ccda2312443685cde409af (562870904 bytes). No schema-derived events. Stdout bytes retained unchanged.

Each command ran as uid 1000 in `node:24-bookworm-slim`, `--network none`, with only an owned scratch mount at `/scratch`, an empty per-probe HOME and a fresh work directory. `muse` is the verified native payload, not the launcher. No sign-in, credentials or model calls.

- `echo-plain.jsonl`: `"/scratch/muse" "exec" "--json" "--provider" "echo" "--contributor-mode" "off" "T1055 local echo only"` (exit 0).
- `echo-prompt-file.jsonl`: `"/scratch/muse" "exec" "--json" "--provider" "echo" "--contributor-mode" "off" "--prompt-file" "/scratch/prompt.txt"` (exit 0).
- `echo-unicode.jsonl`: `"/scratch/muse" "exec" "--json" "--provider" "echo" "--contributor-mode" "off" "Line one\nÉté 日本語 🐈"` (exit 0).

For prompt-file, `/scratch/prompt.txt` contained `Prompt file local echo` (no trailing newline).

Observed payload types: run.lifecycle.started, run.output.delta, run.usage, run.terminal.completed, task.stream.linked, task.lifecycle.*, runtime.command.accepted, session.run.linked and turn.input.user. Usage models contain null model and zero counters; these prove neither a served model nor cache/reasoning conventions. Usage is a whole-run snapshot, never a per-request channel. Unknown payload types are ignored.

Local-stub attempt: `muse exec --json --provider local --base-url http://127.0.0.1:18888 --model local-stub --contributor-mode off --disable-web-tools --disable-reminders --disable-request-user-input --disable-write --disable-shell "Read /scratch/prompt.txt then answer."` exited 1 before HTTP: local models experiment disabled. No protocol or tool event was observed; no local-stub fixture is invented. With `MUSE_EXPERIMENTAL_LOCAL_MODELS=1` set (2027-01-01) the same command exits 1 with `Local models are not available on this platform or CPU.`: the local provider is an on-device runtime, unavailable on Linux x86_64.

Cancellation: `muse --echo-delay-ms 10000 exec --json --provider echo --contributor-mode off "local cancel"` was rejected by the TUI parser (exit 2) before the scheduled 1500ms SIGTERM/SIGINT. Cancellation not staged. run.terminal.failed/cancelled remain unobserved; tests mutate measured terminal envelopes as synthetic controls, not vendor evidence.

The MSP schema export does not describe this exec envelope. Schema-only fields remain unknown. Tool/MCP and served-model records remain UNOBSERVED; tool/read coverage is none.
