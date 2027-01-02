# Global knowledge base

The global KB is the instance's house standards: articles that hold across projects (a framework
rule, a datastore practice, an anti-pattern), each scoped to the stacks it applies to. It lives in
a SEPARATE database (`haive_kb_global` on the main host, or an external Postgres), whose tables are
created by raw idempotent SQL in `ensureGlobalKbSchema` (`@haive/shared/global-kb`), never by the
main database's migrations. `namespace` is a corpus key, not a user key. Entries are written by the
kb-author enrich task (Settings → Global KB), promoted as drafts by `08-knowledge-acquisition` and
`11-phase-8-learning`, and activated by a person.

**Agents reach it two ways, and neither is enforcement.** The global half of `rag_search` returns
article chunks, filtered by the project's facets; and `_global-kb-digest.ts` lists up to 40
matching TITLES on every dispatch that has `rag_search` wired, so an agent knows what exists. A
body is read only if the agent chooses to search for it. MEASURED since the title list shipped
(2026-08-16): claude-code called `rag_search` at all in 24.5% of its rag-wired runs, ollama in 0
of 125.

The list says what it left out. It keeps the 40 newest matches from a 400-row scan, ties broken by
id so the same rows give the same list, and past that it ends with one line that is not a bullet,
counting the rest ("at least N", or "possibly" when the scan filled before it read them all) and
saying `rag_search` still searches every one, because a capped list that reads as complete is worse
than none. Every title and category is collapsed onto one line (`collapseToLine`), as step 11's
article headers and title list are, so an agent-authored title cannot open a line of its own; the
isolation scan still reads the raw values, and its verdict is the same for either.

**Each entry may carry a one-line description** — what the rule says and when it applies, like a
skill's frontmatter description — shown beside its title as `- title — description`, so a model
can judge relevance without fetching the body. `normalizeGlobalKbDescription` (`schema.ts`) is the
one rule for every writer and for the render: collapsed to one line, capped at 300 characters at a
word with an ellipsis, empty is null, and idempotent, so the isolation scan reads exactly the value
the render shows. A person's text over the cap is refused, never cut; a model's is cut. It is
written by the enrich task (a description the author stated wins over the model's), by the global
promotions in `08-knowledge-acquisition` and `11-phase-8-learning` (the project name scrubbed, and
08's repo-own backstop scanning it like the body). A promotion's title, body and description lose the
project's name to `example-app` as a whole token (letters and digits bound it; `_`, `-` and `/` do not),
and only when the name is the repository's own: a generic name, a public technology (`laravel`,
`drupal`, `redis`) or a value of the promotion's scope is left alone, since a repository named
laravel still writes articles about Laravel. A promoted investigation has no scope to tell its
subject from the project's name, so it is not scrubbed; the person scopes it before activating.
Step 11 promotes an investigation only when its box is ticked (`promoteInvestigationGlobal`),
whatever scope the model proposed and whether or not the local write is kept; a form older than
the box, with no value, falls back to the model's scope. A new promoted draft may carry
`motivation`, the optional incident ids of [Learning reconcile](learning-reconcile.md), in a
nullable column `ensureGlobalKbSchema` adds last. It is never part of article content,
embeddings or approval tokens, and every api reply strips it (`withSourceTaskStatus`).
Activating a draft that supersedes an entry
archives that entry, so a draft that states no description of its own takes the entry's when it is
written, by the enrich task or a promotion, and `09_6_4` gives it again whether or not its merge
succeeded, never over one written since and never to a draft activated meanwhile. A promotion whose
body is identical to a same-topic entry's that lacks a description links to that entry directly,
with no embedding check, and `09_6_4` spends no merge agent on a pair whose bodies already match.
Its merged body replaces a draft only while the draft still holds the body detect read: a person's
edit made while the merge agents ran (up to an hour) is kept, and the loss note says so; a pair a
failed knowledge-base write never reached is noted as not written, not as an unusable reply.
It is never embedded, so a description-only edit queues no re-embed. A person sees it wherever an
entry can be activated: on its card and in its dialog in Settings → Global KB, where Edit
description sets it, beside the existing entry's in a superseding draft's "Updates existing" view,
and in 09_6_5's draft list. The page renders it as markdown like every prose body; its editor and
the prompt carry the stored text.

Authoring and description editing show and enforce the 300-character limit before submission;
the description counter and validation measure the collapsed line through the browser-safe
`@haive/shared/collapse-line` export, exactly as the API does. Over-limit input stays available
to correct, with an inline error and disabled submit/save, rather than being cut by `maxLength`.
the title has the same limit, and the connection namespace allows 120 characters. The API refuses
over-limit person-authored text without cutting it. Notes, article bodies, scope values, allowed
domains, connection strings and embedding model/URL fields have no application character cap
(the entry table uses `TEXT`/`jsonb`, not length-limited columns). Connection settings validate
whole-number dimensions from 1 to 8192 and archive retention from 0 to 3650 days before saving.
The Connection card shows no settings and offers no Save until the stored configuration has been read,
and a failed read shows its error with a Retry, so a default never replaces a stored value.

Existing articles, including AI-written drafts and promoted replacements, offer **Edit body** in
the Settings detail dialog through the shared `MarkdownEditor` WYSIWYG editor. Save PATCHes the
markdown body and shows the returned stored entry; Cancel leaves it untouched, and a failed save
keeps the draft for retry. Body edits use the existing pending-embedding/sync path. An open scope,
description or body edit blocks activation, archiving and deletion until saved or cancelled.
The replacement diff is shown again after a body save, using the corrected text.

## House rules: admin-enforced entries

**Only an admin makes an entry an enforced house rule**, because enforcing will put its full text
into agent prompts as an instruction (PR6 of `docs/plans/abstract-splashing-owl.md`). The approval
binds exactly the text the admin saw: `PUT /global-kb/entries/:id/enforcement` takes the entry's
content token (`houseRuleContentToken`, `house-rules.ts`) and stores an approval hash over the same
canonical content plus the mode (`always`, or `files` with globs). Both are computed from STORED
values, so jsonb key order and the boot backfill's array order never change them. A PATCH that
changes the content clears the approval for good: a byte-for-byte revert does not revive it, which
would also let a rule return past the always cap it was no longer counted against. Leaving `active`
clears it through a trigger, which covers every writer, an older build sharing an external store
included; a content change by any writer other than PATCH shows as Lapsed · edited. The mode,
globs and approver stay as the last approval so a cleared or superseded entry can offer
Re-enforce.

Rule globs keep to a small grammar: literal characters, `*`, `**`, `?`, `[…]`, `/` and comma
alternatives in braces. picomatch reads `(`, `)` and `|` as alternation, `..` in any brace group as
a range and drops a `"`, each a way to match every file while seeming to name something, so all are
refused (`?app?` still names a directory such as Next.js's `(app)`). Every brace expansion, at most
64, must name something and keep the path rules a glob written out keeps: relative to the repository
root, with no empty, `.` or `..` segment (`{,src}/README.md` expands to `/README.md`). No brace
alternative may start or end with whitespace, which picomatch keeps: `{src, lib}` names ` lib` and
never matches `lib/`. MEASURED: before the grammar, 535 such wide globs of length 4 passed. The
check catches mistakes and is not a boundary: only an admin enforces, a deliberately broad glob
(`**/*.*`) is theirs to write, and what reaches a prompt is bounded by the per-prompt budget
(PR6), not by this check.
`enforcementState` reads none, superseded, cleared, not active, edited, other namespace, switched
off or enforced, first match winning, and the api attaches it to every entry it returns. Validity
comes first: "other namespace" and "switched off" are pauses that promise the rule resumes, so they
apply only to an approval that is otherwise valid. The enforce panel shows the whole rule as agents
receive it, `renderHouseRuleEntry` for the mode and globs being drafted, as plain text (highlighted
as markdown, a glob's `**` turned the rest bold), since that is what is approved; Enforce is offered
only in the namespace in use, Un-enforce on any live approval.
Enforce and Un-enforce are audited as `global_kb.house_rule.enforce` and
`global_kb.house_rule.unenforce` (target the entry; metadata the namespace, the mode and, for
`files`, the glob count, never the rule's text). The row goes first, in a main-database transaction
that wraps the store's (`auditedChange`): every refusal under the lock (404, 409, the `always` cap,
503 on a busy lock) and a failed store write roll it back, and the pino line is logged after the
commit. A main commit that fails after the store committed leaves the change without its row and
answers 500, the settings' one-round-trip window below; a retry repairs the trail, since Un-enforce
of an approval that has already lapsed answers 200 and writes its row too. Un-enforce of an entry
that was never enforced answers 404 before any row, and one whose approval changed between its read
and the lock answers 409 `enforcement_changed`, so a row never names settings it did not remove.
Each request holds one main-database connection while it waits for the namespace lock (up to 30 s).

An API lapse writes `global_kb.house_rule.lapse` (target the entry; metadata the namespace, the
mode, `cause` `edit`, `status` or `delete`, and for `status` the new status; never the rule's text,
title or globs): a content PATCH that clears the approval, a PATCH that moves an approved entry out
of `active` (the store trigger clears `enforced_hash`), the activation of a draft that archives an
approved predecessor (the row targets the predecessor), and a DELETE of an approved entry. The row
is written only when the lock-held read shows an approval the change clears, in the same
main-then-store transaction as Enforce, so the same commit window applies. Only an admin can lapse
an approval (`canManageEntry`), so only an admin's PATCH or DELETE opens the main transaction; an
owner's holds no main connection while it waits for the lock. A lapse by any other writer (the
worker, another install sharing the store, direct SQL) writes no row.

An enforced entry needs a description and may not carry invisible or control characters or Haive
prompt delimiters. `always` rules share an 8,000-byte cap per namespace, counted in UTF-8 bytes of
the rendered entry (`houseRuleBytes`). Every API writer of an entry takes the namespace's advisory
lock before the row's, with a 30 s wait limit answering 503: MEASURED, a DELETE racing the
activation of a draft that supersedes it deadlocked in 23 of 23 rounds before. Changing or deleting an entry
needs an admin when it carries an approval (`enforcedHash` set, so a lapsed or paused rule counts)
or has no owner, and otherwise its owner or an admin. `user_id` is opaque and comes from whichever
install wrote the row, so another install's entry is admin-only here. `canManageEntry` decides from
the row `lockEntry` returned, so an approval that lands while the request waits is seen, and the
same function sets `canManage` on every entry the API returns; the page shows its change and delete
controls from it and never re-derives the rule. An activation archives the entry `supersedesEntryId`
names, so that entry must pass the same rule, read `FOR UPDATE` in the same transaction; one already
archived or missing needs nothing. The link is written without regard to owner or approval, so a
non-admin's draft that replaces someone else's entry needs an admin to activate, and the page says
so before asking. The store settings
that could switch every rule off at once (Enabled, namespace, mode, connection string) are
admin-only, and so are the settings every user's embeds and the archive purge read (Ollama URL,
embed model, dimensions, archive retention): the URL receives every entry's and query's text, a
model or width change strands every stored vector, and a short retention hard-deletes the archive.
A non-admin's save never writes them: a re-sent value is accepted and skipped (a blank URL keeps
the stored URL, and a blank model compares as its default, as the resolver reads it), so a save that read the page before an admin's
change cannot revert it, and the page shows those fields disabled to a non-admin. Only "List
matching entry titles" stays open. The stored URL may still predate this rule, so every dial to it (sync,
`release-embed-model`, the embed helpers) goes through the egress guard: a host that resolves to a
private, loopback or link-local address is refused unless it is built in or the administrator's
private-endpoint allowlist lists it (`api-auth.md`). The old exemption for the configured Global KB
Ollama host is gone. The shipped default `http://host.docker.internal:11434` stays built in by its exact
origin; any other private host (another port, `https`) needs an allowlist entry, and the upgrade seed
lists the Ollama host an install already stores. An admin's save that sets the
connection string writes an audit row (`global_kb.connection_string.update`,
`{connectionStringSet: true}`), never any part of the string. A stored string the key cannot decrypt
reads as `connectionStringUnreadable`, so the settings page and the built-in store keep working: an
external store refuses to open until an admin types the string again (the settings header and the
onboarding status panel say so to every role, since only an admin may test the database), and a save
that switches to
the external store or changes the embedding width without it is refused with 400
`connection_string_unreadable`. A blank string on a save means
"keep"; removing the stored one takes an explicit `clearConnectionString: true`, refused with 409
`connection_string_in_use` while the store the save leaves in place is the external one, refused
with 400 alongside a new string, and audited as `{connectionStringSet: false}`. A save that sets the
string writes its audit row and then the string, after the embedding-width check and before the
mode, so no process finds the external store without its string, and a refused save writes nothing.
A new string in a save that leaves the store built-in is refused with 400 `connection_string_unused`
(the page sends the string only while the external store is selected), and a re-sent stored string
is skipped, so a save that leaves the external store never writes a string; a removal it asks for
comes after the mode. A save that writes any of the eight other settings also records one
`config.global_kb` row: `from` (read past the cache) and `to` for all eight, and a
`connectionStringChanged` flag (true only when this save stored a new string: the removal runs after
this row and has its own), with `partial: true` when a later write failed. It takes no advisory
lock: the one api process runs the saves one after another (`serializeConfigSave`) and is the only
writer of those keys. Each of the three changes (the string, the settings, the removal) runs in its
own transaction that inserts its row first and then makes the change. The string and its removal
are written in that transaction (`secretsService.set` and `delete` take its executor), so they
commit or roll back with their row; such a write drops the key from the secrets cache instead of
caching a value its transaction may still undo. The settings go to Redis, which no rollback reaches:
a row that cannot be inserted fails the save with 500 before its change, and a change that fails
rolls its row back, so no row claims a change that did not happen. The settings row goes in a
savepoint before the first key; a write that fails after some keys rolls the full row back, commits
the `partial: true` row for the keys written, and then fails the save. The pino line is logged after
the commit. A commit that fails after the settings were written leaves them without their row,
and the save answers 500: an omission in a window of one round trip, never a false claim
(`global-kb-config-audit-db.test.ts` pins it with a trigger that fails at commit, and that the same
failing commit takes a string write back with its row). Writing the
change first and its row second has the same window plus one at the row insert, and a refused row
could not leave the change untouched, so the row goes first. The transactions are separate, so a
later failure never takes an earlier change's row with it: a save that stored the string and then
failed on the settings keeps both. Every process reads the mode and the string fresh, past the 30 s
caches (`resolveGlobalKbSettings`), so a switch or a removal reaches the worker at once; a reader
that finds the external store reads the mode once more after the string, since leaving the external
store writes the mode before it removes the string. The house-rules switch lives in
the admin console, and an admin who points the KB at an external store trusts every writer of that
database: a row it marks enforced is honoured. The
enrich task refuses to re-enrich an enforced entry, since a retry would demote it, and reads the
`kb_author` type again inside its task transaction, so a type disabled after the first check is
still refused and the skeleton entry it wrote is removed.

## Ollama settings and interactive checks

The Global KB Ollama URL is private transport input. Config GET and PUT replies show only scheme, host and port for every role, including administrators. Userinfo becomes
`***@`; a non-root path, query and fragment become `/***`, `?***` and `#***` markers.
An unparseable or non-HTTP(S) stored URL is shown as `(invalid URL)`; a new one is refused on save
with fixed 400 guidance. The shared `@haive/shared/ollama-url` helper governs API and worker copy,
including the reconcile sweep's unreachable-embedder warning. Config audit rows and their post-commit
log lines use the same redaction for both `from` and `to`, including partial saves. The admin audit viewer redacts
these same fields in historical rows at read time; the append-only stored rows are unchanged.
The administrator's replacement field starts blank, masks typed input and clears after a
successful save. Leading and trailing whitespace is trimmed before recognizing a redaction or
storing a replacement URL. Blank input keeps the currently stored URL. An echoed redaction keeps it only when its
visible scheme, host and port match the stored destination, even after another save changes hidden parts.
An ordinary origin returned by GET is accepted as unchanged for non-admin saves after URL case,
default-port and root-slash normalization too.
A PUT or admin Test with a redaction naming another destination is refused with fixed 400 guidance:
“Type the whole URL to change the server.” Selecting the internal service or restoring the bundled
server explicitly sends its concrete URL. An admin Test receiving a matching displayed redaction
resolves the current stored URL; non-admin Test continues to ignore request-typed targets.
The config audit row adds `ollamaUrlHiddenChanged`, true when the URL was written with changed
hidden parts while its displayed form stayed the same; partial rows consider only keys written.

The unreachable Test result displays only the redacted URL. Embedding failures return fixed
repair guidance, never transport messages or Ollama error bodies, which may echo credentials.
The probe makes no audit row and logs no endpoint or raw error. `probeGlobalKbEmbedding` bounds
the embedding request and body to `OLLAMA_EMBED_PROBE_TIMEOUT_MS` (60 seconds, injectable),
after the existing five-second reachability check. `/tooling/test-ollama` uses the same helper and
budget after its ten-second tags check. Its timeout reply keeps `ok: true`, `reachable: true`
and the tags/model results; `dimsError` names the embedding timeout, with
`code: 'ollama_probe_timeout'` and `retryable: true`. The web button shows the reachable server
and an "Embedding check failed" line. The budget allows for the measured 4.6–42.8 s cold embed.
The shared helper defaults to this budget instead of inheriting the 240-second ingest budget;
neither route overrides it. It aborts the transport at expiry and settles even if a transport
ignores cancellation. Global KB Test expiry returns `{ok: false, code:
'ollama_probe_timeout', retryable: true, message}`. Request cancellation and normal completion
clear the deadline. A timeout reports an incomplete check and allows retry; it makes no claim that
model loading continues after cancellation.

Rollback reverts the shared helper, API, worker and controls together; no schema or stored URL
changes are required. Reverting this follow-up restores incomplete URL redaction and raw worker
URL copy, the eight-second Global KB probe and the ingest-sized tooling probe wait. Previously
stored audit flags remain readable. Credentials already disclosed cannot be recalled by reverting.

## House rules in prompts

**Haive, never the model, decides which enforced rules a dispatch is shown.** A dispatch is opted in
only when its (step, role) is in `HOUSE_RULE_ROLES` (`shared/src/step-engine/types.ts`), as `write`
(04, the 05 corrector, 05a, 06b, the 06c coder, 07, 07a, the 07b fixer, the 08a fixer, 08b, 08e) or
`review` (the 07b validator, and 08c's peer reviewer, which re-checks after 08b and the 08a fixer
have written). An admin's prompt step (`custom.<type>.<slug>`) is outside both tables because it
is not a registered step: `houseRulesFor` gives it `write` when its entry asks for `file_write`
and nothing when it only reads. A module step that a task's execution contract pins as its fix target gets `write` on every round when its `llm` declares `file_write` (otherwise none, as for a custom step without it), since it is that task's implementation writer; a module dispatch under role `coder` (its DAG coder) also gets `write` when its dispatch capabilities include `file_write`, using its issue's `estimated_files`, while its reviewer, merge fixers, advisor and replanner stay exempt. No other module step is opted in. Every other file-writing role is in `HOUSE_RULE_EXEMPT` with its
reason: merge fixers, the 06c reviewer (a recorded risk: it does not see the rules, 07b checks the
merged change), the 08a tester, skill writers, the KB author. A ratchet test keeps every
`file_write` role in one table or the other, and a source guard makes every `resolveTaskDispatch`
call pass `houseRules: houseRulesFor(...)` or a named `houseRulesOptOut(reason)`: the ratchet
cannot see hard-coded capability arrays. retry_ai takes the mode of the pass it repairs. A fan-out
(mining) seat is opted in only where the table names it, so 08c's security reviewer, its lenses,
its refuters and every other fan-out step get nothing.

The block, `<haive_house_rules>…</haive_house_rules>`, sits directly under the agent-rules block,
so the operator's rules stay outermost; neither is fenced, since a person approved both. It holds a
framing paragraph and the entries, each rendered by `renderHouseRuleEntry`: a `### Rule <id>:
<title>` heading (the id is the first 8 hex digits of the entry, widened where two injected ids
share them), a `Category:` line (a category is never fused into the title: "Anti-pattern — avoid:
no inline svgs" read as its opposite), the description, the scope line (`Applies to every change.`
or `Applies to files matching: …`) and the body exactly as approved. The closing marker is escaped
in every field. The write framing tells a writer to follow every rule on the lines it writes, to
report untouched code that breaks one as a similar site, that a review finding or a check's
diagnosis never licenses a breach, and that only the approved spec or a person's directive can
require one, which it then follows and reports. The review framing tells the 07b validator to check
every written line and every deleted file, to apply a `files` rule only to the files its globs
match, to report a
violation as a `high` issue with `file` as `path:line` and `rule` as the id, that debt and a check's
diagnosis or honored constraint never waive a rule (a person's counts as a directive), and to list
a spec- or person-required violation under `rule_conflicts`, never as an issue; it also says those
two fields extend the shape 07b's own output contract calls exact. 08c's peer gets the same framing
in a findings wording: a violation is a finding with severity "high", `path`, `lines` and `rule`,
and one outside the written lines goes to its `## INSIGHTS`.

**Selection** (`selectHouseRules`, `orchestrator/house-rules.ts`): `always` rules always go in. A
`files` rule goes in when a glob matches a file of the dispatch's change, read as gate 3 reads it
(`git status --porcelain -z`, never `_impl-changes`' quoted status) plus the branch against its fork
point, since a DAG task's tree is clean at 07b, with deleted paths and a rename's source: a rule can
cover what a task removes or moves out. A DAG coder also matches its issue's `estimated_files`. A
glob with no `/` matches a file name at any depth, as in a gitignore (picomatch `basename`), and
`dot: true` as secret masking uses it. A change that cannot be read (a git read unanswered after 30
s counts) puts every `files` rule in unscoped (`why.glob` null): never narrow on a measurement
nobody made. A writer's first dispatch has an empty change, so a write-mode dispatch that is not a
DAG coder also matches the paths the task NAMES (`named-files.ts`): its title, description and
freshest spec (the highest round, then 05a, 05, 04; never `resolveApprovedSpec`, which takes each
step's latest round apart), each read to its first 262,144 characters (none has a length limit; the
install's longest spec is 80,811), split at white space, backticks and a markdown link's `](`, and
keeping the tokens with a `/` or an extension (letters of any script; a `#anchor` after a file name
dropped), glob characters refused, and parentheses only as a whole segment such as a route group `(app)` (a call like
`require(a/b.inc` is no name: 46 such tokens in the install's specs), each resolved to the one
tracked file it ends on a `/` boundary (one `git ls-files -z`, under the same 30 s bound), else kept
as written when it has a `/`, since a named file may not exist yet; a bare word that no tracked file
carries is prose (`Node.js`), not a path. A path with white space in it is never read: 20 of the
82,527 tracked paths across the install's three repositories have one, all fonts, text and data
files, none code, and 07b still checks such a file through the change. MEASURED on a live quick_bugfix: 07 round 0 stamped
`filesRulesUnmatched: 1`, wrote the inline `<svg>` the rule forbids, and its description named both
files it then wrote. A DAG coder keeps its issue's own estimate: task-wide names gave 65 selections
over 29 coders, 4 of them relevant. Each prompt spends at most 16,384 bytes on the block, markers,
framing and notice included. Rules are kept first-fit: `always` rules first, oldest approval first
(a set within the api's 8,000-byte cap always fits, so only an external store's writers can push one
out), then `files` rules, written-file matches before estimate-only and named-path ones and smaller
before larger. What is left out is named inside the block (up to 8 titles and a count) and in the
stamp; when everything is left out the block is the framing and that notice alone. Off, not opted
in, or nothing in scope, the prompt is byte-identical to one without house rules: MEASURED on 23
dispatches against main's prompts (`t6/harness`, H1, H4, H5).

**One bounded read per dispatch** (`resolveGlobalKbContext`) replaces the title digest's own read:
the digest and the enforced rows come from one connection with a 3 s connect timeout, a 3 s
`statement_timeout` set with `SET LOCAL` in each query's own transaction (a pooler would refuse a
startup parameter) and a 6 s deadline that destroys the pool. MEASURED before: a store that accepts
the connection and never answers stalled each dispatch 30,239 ms. The global half of `rag_search`
takes the same three bounds and falls back to local-only results even when the global DSN
is refused. The optional `/rag/search` `note` discloses global-store unavailability; a refused
DSN names only the parameter and asks an admin to replace the string in Settings > Global KB.
The RAG playground, the RAG MCP proxy and custom-MCP `rag-query` display the note alongside retained hits
(or an empty result), so a global refusal never becomes a whole-search 400 or custom-tool 500.
Save paths still refuse the DSN. The query embed runs BEFORE the
connection opens, since a cold embed model takes 4.6-42.8 s and would spend the deadline. A bounded
connection runs with `fetch_types: false`, so a query binds an array as a `'{…}'` literal with an
explicit cast: a JS array fails there with 22P02 (it silently zeroed `rag_search`'s identifier
ranker until the binds were changed). What a task's users can read, the
stamp and the one `house_rules.unavailable` event per task (written under an advisory lock), names a
failure by error class only (`timeout`, `refused`, `auth`, `other`), never its message, which names
the admin-only host; the worker's own log keeps the error for the operator. With the house-rules
switch read as off, a store that then fails the digest read leaves the rules `disabled`, not
`unavailable`. Enforced rows have their own reads, with no cap: the `id` and `facets` of the
namespace's enforced rows (the partial index), the project's facets applied, then the full rows of
the matches in approval order, so a store too large to read in time is `unavailable`, never short.
Each row is re-vetted, since an external store's approvals are trusted unsigned:
`enforcementState` re-derives the hash from the stored content, and a missing description, refused
text or a glob the grammar refuses moves the row to the stamp's
`omitted` as `refused`. A call with a deadline never starts the shared schema ensure, whose failure
every other caller awaiting it would inherit. It runs its own, with `SET LOCAL lock_timeout` and
`statement_timeout` at the deadline ahead of the schema lock in every step: without them a waiter on
that lock stayed on the server after the deadline had answered (MEASURED: 1 waiter 1.5 s later; 0
with them). On a large store the first ensure's backfill can outlast a short deadline, so a longer-budget
sync or repair must finish it before short reads can succeed.

## Store call deadlines outside boot

Every production `withGlobalKb` caller passes bounded options. `globalKbCallOptions` defaults to
`GLOBAL_KB_CALL_DEADLINE_MS` (60 s) and the prior 30 s connect allowance; its options and default budget are
injectable. Dispatch, similarity, RAG search and the width check keep their explicit 3 s
connect bounds (as does the short task-end settlement below). The overall deadline still wins
when shorter than the connect allowance, including the 8 s Test DB probe. The API CRUD budget
leaves room for the 30 s namespace lock. Promotion, article loading
and author enrichment use `GLOBAL_KB_STEP_DEADLINE_MS` (300 s), which includes the 240 s ingest
embedding budget and leaves room in the author's 30-minute CLI budget (the merge CLI has an hour).
The merge/review store operations use 60 s. These are per store call limits, not a new whole-step
timeout; deterministic steps have no separate whole-step timeout. Enrichment and promotion can
perform other repository work outside the store call.

Steps forward `ctx.signal`, HTTP CRUD forwards the request signal, and the sync Worker aborts
its calls before waiting for `close()`. Enrich compensation owns a fresh bounded signal, so a
request disconnect cannot suppress removal of a skeleton whose task insert failed. Standalone helpers accept an optional owner signal; the
helper supplies an idle signal when no owner exists. A timeout aborts the callback's context signal,
destroys its private pool and rejects with `GlobalKbDeadlineError` (`GLOBAL_KB_DEADLINE`). Optional
step lookups/promotions still skip ordinary outages, but rethrow timeouts as a coded step failure
with Retry guidance. The API answers that deadline with 503 and the code, warning with its error class only.
GET and idempotent mutations include `retryable: true` and `Retry-After: 1`. Non-idempotent
POSTs (entry creation and enrich) instead return `retryable: false`, no retry header, and
unknown-write guidance; they must be inspected before another submission. An interrupted write
may already have committed; Retry must reconcile stored state.
Cancellation cannot retract an external operation already issued by a callback.

The sync entry budget is separately injectable (`GLOBAL_KB_SYNC_DEADLINE_MS`, 60 minutes) because
one entry can require many CPU embedding batches. Store-only purge/reconcile calls, including
unfinished-author scans, re-embed candidate/width reads and identifier-backfill retries, use 60 s.
An interrupted identifier backfill remains owed. Classification and heading cleanup propagate
owner aborts and coded deadlines, while ordinary
SQL/permission errors retain their log-and-continue contract even when a signal is supplied. A
classify failure of that kind cannot starve identifier retry or lost-sync requeue.
The five-minute reconcile scheduler and daily
purge scheduler survive a failed tick; they have no per-job exponential retries. Pending/failed
entries remain the durable recovery record for later reconcile ticks. The boot repair loop retains
its 1 s to 60 s exponential backoff; alias recompute now checks Enabled like classification, and
heading-only cleanup remains destructive and runs only after upgrade commit, propagating typed
configuration outages to its caller.

`withGlobalKbConnection` is the bare sibling for the API Test DB probe (8 s), including connection
resolution and the query without ensuring or publishing schema readiness. The width check keeps
its own 6 s store-wait deadline, now also covering connection resolution and request cancellation.
Once it starts config/audit writes, it keeps the schema lock until they settle, as before: dropping
that lock on expiry could let an ensure create the old width while an issued Redis write later
publishes the new one. This exception bounds the store wait, not the subsequent main-database audit
or config write; their existing failure and partial-write contract still applies. After those writes
settle, the store COMMIT or ROLLBACK gets a fresh 6 s deadline and any deferred request cancellation is honored.
If confirmation fails after publication, the API returns 503 `global_kb_config_outcome_unknown`,
`retryable: false` and no retry header, asking the client to reload settings before saving again.
A failed `apply` retains its original error even when ROLLBACK subsequently stalls.

Internal resolution never runs `SELECT pg_database` or `CREATE DATABASE` on the shared API/worker
pool. It uses a disposable one-connection admin client, `fetch_types: false`, an injectable client
deadline capped at `GLOBAL_KB_ADMIN_DEADLINE_MS` (10 s), the caller's signal and a matching startup
`statement_timeout`. Startup settings are supported on Haive's own server and cover `CREATE DATABASE`,
which PostgreSQL refuses inside the transaction required by `SET LOCAL`. Expiry destroys this
client alone; abort checks prevent a late SELECT reply from creating a database. No abandoned
query occupies the application's pool. A successful existence/create probe is remembered per
process and main-server DSN (hashed), as schema readiness is; failures and aborts are never cached,
and concurrent first callers retain independently cancellable admin clients. A store operation
that reports SQLSTATE `3D000` (including through a cause) clears both the internal database
existence memo and schema readiness: that call fails, and the next call probes/recreates the
dropped database and ensures its schema again. Bare probes and width checks clear the same
existence memo. Error message text never triggers invalidation. A timed-out CREATE
may have completed; the next attempt's
existence check reconciles it. External connections keep transaction-local schema/lock limits and
never receive these internal-only startup parameters.

`global-kb-main-deadlines.test.ts` and `global-kb-call-deadlines.test.ts` use authenticated throwaway
TCP peers that hold SQL replies, with injected deadlines and fake clocks. The controls cover both
internal existence/create stalls, sweep expiry, step failure, shutdown and socket release. Baseline
controls observed a still-pending sweep and open main-pool sockets after the caller's deadline.

**Boot reads under a Redis outage are bounded, and a stalled store no longer holds boot.** At worker boot the
config reads in `resolveGlobalKbSettings` reject typed after about 2 s; `runOne`
(`data-migrations.ts`) rethrows the typed outage and the boot retry runs the migrations again once
the store answers. The two global-store repairs do not block boot: `recomputeAliasedTopicKeys` and
`classifyGlobalKbVectorProvenance` are `background: true` migrations that
`startBackgroundDataMigrations` starts after `haive-worker ready`, one loop per process. Each attempt
passes `deadlineMs` (60 s) and a `signal` to `withGlobalKb`, so a store that accepts the connection and
then stalls, or a held schema advisory lock, fails the attempt rather than hanging; the attempt runs the
private bounded ensure above and marks nothing ready when it is cut off. The loop warns once per failed
attempt, backs off from 1 s to 60 s, stops after the first success and is cancelled on shutdown. The
alias update is guarded on the row's stored key, category and facets, so an edit made after the scan
wins. The trade-off: while an alias repair is still pending, a promotion that computes the canonical key
misses the legacy-spelled entry and writes a second, independent draft, which a reviewer merges or
deletes. A repair has work only on the first boot after an alias fix or on a restored older store, and
its first attempt starts right after ready.

**Each opted run records what it got** in `cli_invocations.house_rules` (migration 0176), written
with `agent_rules` by the UPDATE that sets `started_at`: `{mode, entries: [{id, hash, title, why}],
omitted: [{id, hash, title, why: 'budget' | 'refused'}], reason?, errorClass?,
filesRulesUnmatched?}`, where `why` is
`{scope: 'always'}` or `{scope: 'files', glob, via?}`, `via: 'named'` when only a named path
selected the rule. `reason` is `switched_off`, `unavailable` or `too_large`; `filesRulesUnmatched`
counts the project's `files` rules that matched no written, estimated or named path (absent when 0). NULL means the run was not opted in or predates the column.
A write-mode stamp with unmatched rules also carries `similarity`, RECORDED and never injected (PR7b;
PR8 sets per-rule floors from these records): at dispatch `{status: 'pending', scores}` with one
`{id, hash, title, score: null}` per unmatched rule; after the CLI starts, a detached scorer embeds the
task text (title, description, spec opening; `queryHash` is its sha256), takes each rule's best cosine
over its vectors in the global store, and amends the row by compare-and-set on `pending` to `ok` (with
`model`, `queryHash`, `ms`) or `failed` with an error class only. It runs off the dispatch path because a
cold embed measured 4.6-42.8 s, with the ingest budget (`RAG_EMBED_TIMEOUT_MS`, 240 s, admin-tunable), not
a query's. It reads `vector` or, on a store without pgvector, `embedding_json`, and scores a rule only
while its enforced hash still equals the stamped one; a rule edited since gets `score: null, stale: true`.
Every global vector row records its provenance: `embed_kind` (`model` or `hashed`) and, for a model row,
`embed_model`, written by the sync from `embedBatch`'s kind (ensure DDL, nullable, NULL = unknown). The
scorer and the global dense half of `ragHybridSearch` read only `embed_kind = 'model'` rows, so a
hash-fallback vector written with `RAG_EMBED_STRICT_ENABLED` off is never ranked as a model one; it is
still found by words. Rows written before the column existed are classified by the background repair started after boot (above) and on every 5-minute reconcile sweep, so a KB enabled or reachable only after boot is covered
(`classifyGlobalKbVectorProvenance`, convergent): a hash vector is a pure function of its chunk text, so
a stored vector matching `hashEmbed(content, dims)` (cosine ≥ 0.9999) is `hashed` and anything else
`model`, with no re-embed. The global HNSW index is partial (`WHERE embed_kind = 'model'`, replacing the full one): pgvector filters after its candidate scan, so hash rows in the index would crowd model candidates out of the dense half (MEASURED with EXPLAIN: the filtered query scans the partial index). `unknown_provenance` stays in the enum only so stored records parse.

**Vectors heal toward the configured model.** The dense reads (global `dense_c`, `fetchKnowledgeCandidates`, the house-rules scorer) also require `embed_model` = the configured model, so after a same-width model change old vectors are not ranked in the new space; until healed those entries are found by words only. pgvector filters `embed_model` after the HNSW scan, which ends after `hnsw.ef_search` candidates, so old-model rows could exhaust it during a migration: the two global dense reads (`denseRead` in `search.ts`) run with `SET LOCAL hnsw.iterative_scan = relaxed_order` in a savepoint (pgvector 0.8+; a refusal only costs the setting). MEASURED on pgvector 0.8.6 with the HNSW path forced: 0 current-model hits without it, all 5 with it, at 300 and 20,000 old rows; left to itself the planner chose the namespace btree and an exact sort at both sizes. The scorer is an aggregate, not a ranked scan, so the index never serves it. The 5-minute reconcile sweep re-queues, at most 20 per sweep in random order, every active entry owning a row that is not a current-model vector (hashed, NULL model, another model) and every `failed` entry, but only when the configured Ollama answers and a probe embed has the store column's width; otherwise it warns and queues none, so a down embedder causes no churn. It writes no status: the rows are the record, so a crash mid re-embed is picked up by the next sweep. Identity is the model NAME; the URL alone is not a model change. The vector column's width is fixed when the table is created, so PUT `/global-kb/config` refuses an `embedDimensions` that differs from the width of an existing `vector` column with 409 (`embed_dimensions_locked`), rows or not; a jsonb store or one with no table yet accepts it, and a dims change combined with a mode or connection change is refused (`embed_dimensions_with_store_change`). The check and the config write run in one transaction holding the schema advisory lock (`haive:global-kb-schema`), on a bare connection with no ensure; the ensure's `CREATE TABLE` takes the same lock and reads the configured width there (`resolveDims`, through `configService.getFresh`, past the 30 s config cache), then indexes at the column's actual width. So a first use racing a dims save creates the column at the width that save committed, and an unreachable store fails the save with nothing written. Resizing (clear vectors, retype the column, rebuild the index, re-embed) is not built. The
cli-exec job waits for its scorer before it completes (the CLI itself is never delayed), so a worker
restart cannot strand a `pending` record; one still pending past the embed budget plus 15 s is
`failed`/`abandoned`. `config:globalKb:houseRulesSimilarity`: `off` scores nothing; anything
else is record (seeded record); a read that throws is off. `stripHaivePreamble`
removes a stored agent-rules block, then a stored house block, only at position 0, for replays, the
agent-isolation scan and the persona bookkeeping; a marker quoted anywhere else never suppresses
or duplicates the injection. An injected block counts as external text for agent isolation. When an
argv-only CLI cannot take the prompt, the dispatch drops the sandbox advisory first, then the house block (stamp reason
`too_large`), then the agent rules; no shipped adapter is argv-only since gemini reads stdin, so the
ladder is a guard.

**07b blocks on a violation, and a person sees the rules at the gate.** The validator's JSON may
carry `rule` on an issue and a top-level `rule_conflicts: [{rule, file, reason}]`, both parsed
tolerantly: a malformed one drops only itself and never makes a pass unparseable. A validator pass
stores its conflicts, its own `cli_invocations` id (`validatorInvocationId`) and how many changed
files its list held of how many changed (`changedFilesCoverage`, capped at 100; a re-validation
counts the list its fixer re-collected, files the fixer created included, and `scanFailed` when that
re-collection failed, which the gates read as partial); a fixer pass carries all three from the
validator it follows. A conflict is never an issue, so no fixer, fix loop or churn count acts on it:
it waits for a person. Haive backs the block: an issue whose `rule` names an entry of the pass's own
stamp is raised to `high` when the model said less, and a VALID pass with such an issue becomes
ISSUES_FOUND so the fixer and the fix loop run. The fixer's issue lines and the fix-loop diagnosis
name the rule. Gate 2 shows a "House rules" row right after "Implementation validation", read only
from that invocation's stamp and the output's issues and conflicts, never from message copy
(`_gate-house-rules.ts`): CONFLICT, VIOLATED, NOT CHECKED (store unreadable or prompt too large),
OFF, PARTIAL (a rule left out, or rules given while the validator's file list was capped: selection
matches the whole change, so a rule may match a file it never got) or ENFORCED, the first match
winning; every state but OFF and ENFORCED keeps Approve from being the default. `quick_bugfix` runs
no gate 2, so gate 3 shows the same row first when no gate-2 output exists, under the rule that
already governs similar sites and insights. An unparseable validator reply records no invocation id
and shows no row: the validation row already says UNPARSEABLE. A violation in a file the dependency
policy calls third-party (a Drupal 7 theme outside `custom/`, unless
`.haive-data/dependency-ownership.json` claims it) is an upstream issue: no fixer runs, and the row
still shows it as VIOLATED.

**08c re-checks what 08b and the 08a fixer wrote.** They run after 07b, and 08c runs after both
(08e runs after 08c, and quick_bugfix runs no 08c). 08c parses its peer's `rule` and
`rule_conflicts` the way 07b does, raises a finding that names a rule of the peer's own stamp to
`high` so it blocks through the fix loop, and never sends such a finding to a refuter: Haive decides
a violation blocks, and a refuter cannot see the rule. It stores `ruleConflicts` and
`peerInvocationId`. Gate 2's row merges the two checks: with an 08c peer stamp, its state (reason,
entries, omitted, coverage) comes from 08c, the later check, and its violations and conflicts are
both checks'; without one it is 07b's row. Gate 3 reads 07b alone.

**The row says when the change moved after the last check.** Each check stores `changeFingerprint`,
a sha256 over the change set (submodule HEAD moves included, `--ignore-submodules=none`) and what
each changed path is: a file's bytes (read whole through fs-safe, 1 MiB at a time) and owner execute
bit, a link's target (never followed), a nested checkout's HEAD. The 07b validator (a fixer pass
carries it) and 08c's peer, taken when 08c completes, store it. A change of more than 20,000 files or 512 MiB has no fingerprint (`FINGERPRINT_LIMITS`), and a task cancel
stops the read. A check whose worktree gives none stores `changeFingerprintUnread`, and its row is
PARTIAL: "the check's change fingerprint could not be verified". A task with no worktree has nothing
to read and stores neither. Gate 2, and gate 3 when no gate 2
ran, recompute it from the task worktree. When it differs from the last check's and rules were in
play (entries, or `filesRulesUnmatched`, since a later write may be the first to match a rule), the
row is PARTIAL and holds Approve: "the change was modified after the last house-rules check". That
covers 08e's writes and quick_bugfix's 08b; a leftover untracked file trips it too. MEASURED: 112-170
ms per fingerprint on a 90-file change. A capped file list is attributed to the check it was given to
("the validator" or "the code review").

**Every verify and review result is stamped with the tree it read.** 07b (validator passes only),
08, 08a (tester passes only), 08b, 08c, 08c2 and 08d each write hidden `verification.tree` task events
(`_verification-stamps.ts`): a read stamp before the check's own work and, only when the check ran, a
completed stamp with `changeFingerprint` at completion. Events, not step output, since a reset clears
output. A stamp counts when its own step row matches it, so a newly wrapped check needs no second list. Gates 2 and 3 read the current tree once per detect and compare it with each check's latest
completed stamp for the current round and the step's current rerun generation, so a Retry hides the
old stamp until the re-run completes. A row is **stale** when the tree moved after completion (naming
any later step flagged `editsCodeOrTests` that finished after the read), **changed during the check**
when the read and completion trees differ but the tree still matches the completion (a check's own
artifacts land here; no writer is guessed), and **unknown** when the completion or the current
fingerprint is null, or when the tree still matches a completion that has no pre-work read (the read
failed, or a re-run reused earlier agents' results): no check reads fresh without both. A tree that
moved after completion reads stale either way. An unchanged result adds no row, nor does a check that
finished before the deploy (it has no stamp). Gate 3 also compares with the tree
recorded at gate 2's decision (`recordGate2Tree`), and gate 3's submit records its own tree, with what
the submit did, as data only (`recordGate3Tree`). Nothing blocks or changes a decision unless an admin sets the stale-check signal to `enforce`
([Gate signal modes](workflow-commits.md#gate-signal-modes)); no check is re-run, and D1 and D5 of
`docs/plans/verification-lessons.md` stay open. The rows are `statusSummary` entries built in
`form()`, so a gate parked before the deploy renders and submits unchanged. Each write is its own
short transaction (`VERIFICATION_STAMP_WRITE_TIMEOUT_MS`) fenced like `guardClaimWrite` (step row
`FOR NO KEY UPDATE`, task owner, current step, round, epoch, not dead); a refused or failed write
only warns. The House rules fingerprints above never depend on these stamps. Limits: the rows are
computed at detect and frozen in the parked form, so an edit made while a gate waits shows only
after a re-detect (T817); a change past the fingerprint's limits reads unknown.

Both gates also show sensitive-path attention independently of the House rules verdict and
of any gate-2 decision. Its path inventory, categories and display bounds are documented in
[Workflow commits](workflow-commits.md#sensitive-path-attention-at-the-gates).

## Onboarding re-route recovery

Step 08 uses restore-before-purge on Retry. Before issuing a promotion of an existing local
file it atomically writes and fsyncs its original body and validated relative path into
`.haive/kb-reroute-recovery/<sha256(taskId)>.json`, anchored at the repository through fs-safe.
This keeps the exact pre-scrub bytes, including after an unknown-outcome promote, a later
apply failure or process death. Before clearing prior promoted drafts it restores absent local
sources by writing and fsyncing a temporary sibling, publishing it exclusively without
replacing an existing name, then syncing its parent. A death during writing cannot leave a
truncated final file mistaken for a newer local copy; an existing regular local file still wins.
Any journal read, parse, validation or restore failure skips the draft purge for that run and
warns with the error class only (no journal body or path text). Journal reads have an injectable
16 MiB bound and refuse truncated data. The journal is rewritten for the current run through
fs-safe, preserving validated entries even when restoration failed. A planted leaf link is
replaced as a link, never followed. If the recovery directory slot is a file or link, or a journal
cannot be safely written/synced, the step continues without deleting any local source that run;
promotion may still add a draft. Healthy Retry replaces prior drafts without duplicates. Re-route deadlines remain coded step failures; the uncertain file stays local.

A restore whose target already holds exactly the journal body counts as restored; only a
different file there blocks the draft purge. While the journal still holds a different, unrestored
body for a path, a ticked move of the page now at that path is skipped before any promotion, with a
note naming the page and the way out (move or rename it, then Retry), since moving it would replace
the only pending copy of the earlier page.

Step 08 writes every move, placement and gap page exclusively (`create-exclusive`) into a slot it
has reserved, and never replaces a page the person did not tick; a destination already holding the
same bytes completes a half-done move. Only a ticked source keeps its original bytes against an
agent update. Step 08 clears staging only if all selected topics and updates were saved. Any failure
(an occupied or reserved destination, a second update with different content, a refused or unknown
path, a second suggestion for one slot, a failed write) is listed as not saved, with its own
reason. Step 08 copies unsaved drafts and failed bodies for selected
topics or automatic updates to the directory named in the note under `.haive/kb-kept/`. If a
failed body has no resolvable path, 08 considers every regular file in staging. Staged bodies
over 1 MiB are refused on read and copy. Each keep copies up to 8 MiB in total and the note
names files skipped for size.
Staging stays available for replay until the next 08 or 09_2 dispatch. A failed copy warns
about that deadline. Each keep retains the newest three attempts for the task and removes
tasks whose newest attempt is over 30 days old. Onboarding reset removes all kept drafts.

A Retry (step 08 or 11) purges only the promoted drafts nobody edited. `clearTaskPromotedDrafts`
deletes those whose `updated_at` still equals `created_at`: a person's edit bumps it (the API's
PATCH) and the merge step `09_6_4` writes without bumping it. An edited draft is kept, so the new
promotion is linked to it as a proposed update, or written beside it, and a person chooses. A Retry
resets the later steps too, so `09_6_4` skips an edited draft: it would replace the person's text
with a union, and a draft edited before the first merge likewise stays linked for review.

A re-routed file whose body equals one of this task's own drafts (a kept one, with only its
description or title edited, or the one an identical file wrote earlier in the same run) is the same
article, so it still moves (`ownDraft` from `promoteToGlobalKbDraft`). A category or scope edit
re-keys the topic, so the new promotion is written beside that draft. A draft merged before this rule
has a bumped stamp and is kept too, at worst one extra draft.

A journal whose complete bytes are unusable content (over the bound, not JSON, not the schema, or
naming an invalid path) is deterministic, not an IO fault. It is renamed without replacing to
`<journal>.unusable`, its bytes untouched, a fresh journal starts, and the run may delete local
sources under the normal rule: a confirmed promotion plus a durable journal write. The draft
purge stays off while the `.unusable` file exists, since it may hold the only original bodies; a
person removes it after inspecting it to re-enable draft replacement on Retry. A read fault (a
link, directory or file in the journal or directory slot, EIO), a taken aside name or a refused
rename keeps the earlier behavior: no local deletion and the journal bytes untouched, because a
transient fault must never publish empty state. A confirmed promotion whose journal write was
refused keeps the file local and logs a warning naming its KB path.

The recovery directory carries its own `*` ignore file (itself ignored), written before a body,
so an onboarding that initializes Git and stages the full tree cannot commit recovery copies.
The directory entry in `.haive` is fsynced before publishing a journal; the journal file and its
containing directory are synced before permitting a local delete.
The journal stays outside the KB/RAG tree. Each entry also records `entryId`, the promotion's
global entry id, written once the local deletion is committed. Before restoring,
`findConsumedTaskPromotions` names the entries whose knowledge a live entry holds: a
`source = 'promoted'` row of the task that is `active`, or `archived` with a chain of replacements
that reaches an `active` entry (each row's `supersedes_entry_id` names the row it replaced). The
archive stamp `superseded_at` is not the proof: it shows a replacement was activated once, and a
person can archive or delete that replacement later. The walk is the api detail view's recursive
query, bounded the same way: 20 replacements at most and a visited list against a cycle, so a
longer chain restores as before. Such an entry is not restored, and its path joins `removedPaths`
when the file is absent, since step 12 stages deletions from that list. It stays in the journal
until an apply finishes: step 12 reads only the latest run's output, so a run that fails after the
lookup must report the path again at the next Retry. A PENDING draft is still restored first,
because the Retry's purge would otherwise delete the only copy of the original, and so are a draft
archived by hand and an archived entry whose replacement was archived or deleted (nothing live
holds them). Only
uuid-shaped ids reach the lookup, since the journal is untrusted text. An entry without a usable
id (a journal from before this lookup), a disabled KB and an ordinary lookup failure restore as
before; a lookup timeout or owner cancellation fails the step before anything is restored or
purged.

A body is never pruned merely because the promotion and the local deletion succeeded: a Retry
purges a pending draft, and the body is then the only copy. It is pruned when provably unneeded,
at the end of a successful apply: for a consumed entry, and for an entry whose file holds the very
same article again (a deduped or failed promotion kept it, or a Retry restored it and nothing
re-routed it; a link or directory at the path keeps its entry). The journal file is removed once
no entry is left. Onboarding reset does not prune it: inside `.haive/` reset owns
only `.haive/install.json` and `.haive/kb-kept/`. The cost is one original-body copy per re-routed file whose draft is
still pending, agent-readable under writable `.haive`; it is never staged as an agent body.
Existing failures that predate the journal cannot be reconstructed from it. Rollback must retain
this recovery path and journals until affected onboarding tasks no longer need Retry; reverting
code alone cannot restore already-moved uncommitted sources. The older reader strips the unknown
`entryId` key, ignores a `.unusable` file and reads an absent or emptied journal as empty, so a code
rollback is safe. No
database migration is added.

## Author task failure and cancellation

The kb-author citation scrub aborts on unknown repository lookup failures before saving
a draft body or description. Confirmed absence, invalid candidate names (including
ENAMETOOLONG) and candidates proved to be outside the readable repository remain
non-citations; a failed containment verification aborts too. This prevents repository-specific
citations from entering the shared draft while avoiding deletion of possibly generic prose
on a guessed presence verdict. A failed citation check stops enrichment and keeps onboarding candidates local.
This includes symbol and basename scan failures. Ignored directories and scan limits still allow a draft.

`reconcileKbAuthorEntryOnTaskEnd` is shared by ordinary worker failure, Stop settlement and
Cancel teardown. Failure (including Stop alone) marks a skeleton or enriching entry failed and
keeps it for retry. Cancel removes skeleton, enriching and failed entries, so a later Cancel also
removes an entry that Stop or a worker failure already marked failed. The write matches both the
source task and its user, refuses an entry carrying an enforcement approval, and leaves draft,
active and archived articles alone. A disabled store or another task type does nothing; store
failures keep the existing best-effort teardown behaviour.

Both callers use the same settlement fence as resource teardown. After reading settings,
the helper takes the task row FOR NO KEY UPDATE through `withTaskSettlementTransaction`,
with the 60 s LOCAL transaction timeout, and rechecks its type, user and exact ending status
(`failed` or `cancelled`). A Retry that committed first leaves the entry alone; a Retry arriving
during the store write waits before publishing revival. The store call receives the section's
abort signal, so expiry destroys its pool, and the callback checks the signal immediately before
the mutation. The store call allows 3 s for connect and 10 s total for connect, schema ensure and
mutation (`KB_TASK_END_STORE_DEADLINE_MS`): no embedding runs here, so a dead external store
should release the task row for Retry well before the 60 s transaction backstop. Cancel's fence
is protective; cancelled tasks cannot be retried. No step/run row, repository lock or CLI auth
lock is taken while the task is held.
The global store is a separate database: a mutation already committed there cannot be rolled
back if the main transaction subsequently fails or expires. As with external resource removal,
the fence cannot retract an operation already issued. The existing catch still warns and lets
teardown finish. `global-kb-task-end-db.test.ts`, registered in the CI GATED list and run locally
with `pnpm test:gated worker/test/global-kb-task-end-db.test.ts`, exercises both Retry orders on
Postgres and a short injected transaction expiry: the task lock is released, Retry commits,
and a late store callback cannot mutate the entry. Entry ownership/status filters, best-effort
failures and sweep recovery remain unit controls.

An interrupted reconcile (store error, deadline or transaction abort) can leave a skeleton or
enriching entry behind after the teardown's finish marker. The existing five-minute global-KB
reconcile sweep now scans those entries, closes that store connection, then selects their
`kb_author` tasks still failed or cancelled and calls the same fenced reconcile. It runs before
vector classification/backfill, so an unrelated repair failure cannot starve it. The entry is
the durable record of owed work, independent of finish events or message text; a failed attempt
leaves it for the next tick. A Retry between selection and repair is rechecked under the task
lock and keeps its entry. Missing, live or completed tasks and another install's task IDs are
left alone. A disabled/unreachable store delays repair until it is enabled/reachable again.

Rollback reverts the helper, sweep addition and their controls; keep the pre-existing reconcile
scheduler for vector repairs. No schema or data rollback is needed. An entry
already marked failed or deleted in the separate store is not restored by reverting code.

## Facets

An entry's facets RESTRICT: each dimension it names must overlap the project's values, and a
dimension it leaves empty applies to every project. Both comparers — `facetsMatchProject` in JS
for the title list, and `buildFacetClause`'s jsonb `?|` for retrieval — read the project's set from
ONE function, `extractProjectFacets` (`facets.ts`), so the list never advertises a title the search
then filters out.

**The write side and the match side are kept apart on purpose.** `FACET_VALUE_ALIASES` and
`normalizeFacets` (`schema.ts`) canonicalise what is STORED, and the schema ensure's backfill
rewrites stored rows through the same rule, so an alias there changes every existing entry's
scope. A framework FAMILY widens only what a project MATCHES: `PROJECT_FRAMEWORK_FAMILIES`
(`facets.ts`) adds `drupal` beside a project's `drupal7`, and the major `7` the token implies, so a
project a person corrected to Drupal 7 at the confirmation form matches a `drupal` + `7` entry too
(the detected major is kept only while the confirmed framework is the detected one). `01-env-detect` reports a Drupal 7 site
as `drupal7` (and 8+ as `drupal`), so before the family a D7 project matched no `framework: drupal`
entry at all — MEASURED, the user's own "no inline svgs" rule reached none of the 8 Drupal repos on
the dev install, all of them D7. The family never joins the alias table, which would rewrite stored
`drupal7` scopes and widen D7-only entries to 8+.

So `drupal` with no major covers every Drupal major, 7 included, and a rule that does not hold on 7
lists the majors it does hold on. A major needs its parent dimension beside it
(`FACET_MAJOR_PARENTS`): `frameworkMajor` alone would match every framework's major of that number,
so `normalizeFacets` drops an orphan major and the api refuses one.

Facet lookups go through `Object.hasOwn`: `databaseType` is free text on the detection
confirmation form, and a plain index once returned the `Object` function for `constructor`.
