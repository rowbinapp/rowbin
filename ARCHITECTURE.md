# Rowbin workspace architecture

The desktop app, CLI and MCP server talk to one Rust service per local
profile. A file opened in the app can have a draft or an active local
version. An agent should see that same working copy and identify exactly
which revision it intends to change.

## Built-in modules

The modules compile into Rowbin. The service owns authorization and writes.
UI presets affect presentation. A hidden button leaves the underlying CLI
and MCP permissions unchanged.

| Responsibility | Entry points in [crates/rowbin/src](crates/rowbin/src/) | Boundary |
| --- | --- | --- |
| Workspace | [workspace](crates/rowbin/src/workspace/), [store.rs](crates/rowbin/src/store.rs), [links.rs](crates/rowbin/src/links.rs) | Session, stable identity, snapshots, transactions and local events |
| Files | [files](crates/rowbin/src/files/), [formats](crates/rowbin/src/formats/) | Operation catalog, file capabilities, local filesystem and recovery |
| Change sets | [changesets](crates/rowbin/src/files/changesets/), [CLI](crates/rowbin/src/changes_cli.rs), [review](desktop/src/files/ChangeReview.tsx) | Versioned proposals, validation, local decisions, progress receipts, continuation and undo |
| Agents | [main.rs](crates/rowbin/src/main.rs), [mcp.rs](crates/rowbin/src/mcp.rs), [sharing](crates/rowbin/src/sharing/) | Translate inputs, resolve grants, prepare references and return scoped results |
| MCP setup | [CLI](crates/rowbin/src/mcp_setup.rs), [Desktop](desktop/src/AgentSetup.tsx), [client registration](crates/rowbin/src/sharing/clients.rs) | Review access, register a revocable connection and check the server and client separately |
| Review | [review.rs](crates/rowbin/src/review.rs), [versions.rs](crates/rowbin/src/versions.rs), [jobs.rs](crates/rowbin/src/jobs.rs) | Review pending actions, compare versions and accept or reject proposed edits |
| Intelligence | [agent](crates/rowbin/src/agent/), [providers](crates/rowbin/src/providers/), [pdf](crates/rowbin/src/pdf/), [projects/index.rs](crates/rowbin/src/projects/index.rs) | Provider calls, OCR and indexing |
| Analysis | [analytics](crates/rowbin/src/analytics/), [query.rs](crates/rowbin/src/query.rs), [charts](crates/rowbin/src/charts/) | SQL, dataset workers, charts and evidence |
| Projects | [projects](crates/rowbin/src/projects/) | Roots, local references, registers, pages, search and project grants |
| Saved workflows | [workflows](crates/rowbin/src/projects/workflows/), [CLI](crates/rowbin/src/project_cli.rs), [review](desktop/src/projects/WorkflowReview.tsx) | Changed inputs, evidence, grouped decisions and projected register totals |

The [desktop file components](desktop/src/files/) render the service's
results. The [transport](crates/transport/) locates the profile and checks
the wire protocol. Keep format parsing and access decisions out of both.

The [sharing service](crates/rowbin/src/sharing/mod.rs) resolves the folder
and checks its identity again after interactive confirmation. Reinstalling
the same client and folder reuses the grant version and its permissions.
Registration uses `mcp serve --share`. Revocation invalidates the grant
before attempting to remove a matching client entry. The
[setup tests](desktop/tests/mcp-setup.integration.ts) exercise this lifecycle
in temporary profiles, including a real stdio connection to the sample file.

## File operations

The [registry](crates/rowbin/src/files/mod.rs) is the common entry point for
file management. An operation declares the broker name, target, tool name,
arguments and required permissions. The CLI uses the operation enum, MCP
uses the generated schemas and the desktop calls the same broker handlers.
Existing domain tools such as SQL, enrichment and chart review retain their
own typed requests and permission checks.

| CLI | Broker | MCP | Required grant permissions |
| --- | --- | --- | --- |
| `list` | `list` | `rowbin_list` | read |
| `status` | `stat` | `rowbin_status` | read |
| `new` | `create` | `rowbin_create` | create |
| `mkdir` | `mkdir` | `rowbin_mkdir` | create |
| `move` or `rename` | `move` | `rowbin_move` | read, move |
| `duplicate` | `duplicate` | `rowbin_duplicate` | read, create, export |
| `trash --confirm` | `trash` | `rowbin_trash` | read, trash |
| `changes plan` | `proposeChangeset` | `rowbin_propose_changeset` | read, propose, plus move or create per operation |
| `changes show` | `getChangeset` | `rowbin_get_changeset` | read, propose, same grant and version |

The service omits denied tools, queues a review if any required permission
is **Ask**, and executes immediately only when every required permission
is **Allow**. The first two operations also work with a fixed MCP root.
The remaining rows require a revocable connection when called through MCP.
The user's own CLI and desktop use the local profile's authority. For
change sets, executing the MCP tool prepares or reads a proposal. Publishing
is a separate local decision.

1. The stdio server selects a folder or connection. The broker derives the
   grant version, root and identity from its own records. An MCP caller can
   supply only the tool's public arguments and relative paths.
2. Resolve and check both paths, the target type and permitted format. A
   connection's `otherFiles` flag defaults to false. With it enabled, ordinary
   files such as archives can be listed and organized. Their revision uses
   filesystem identity and timestamps. Copying streams the bytes. Content
   tools still require a recognized format.
3. If a change needs approval, bind the review to the grant and the source
   identity. Validate again at execution. The source revision, file identity,
   current grant, folder identity and unused destination all matter. The user
   may have moved the file or disconnected the agent while the job waited.
4. Publish through the service. Invalidate affected views through the local
   event cursor. Agent edits create recoverable versions. Replacing an
   original is a separate decision.

### Change sets

The desktop and CLI use the local `changes` request. MCP exposes two
different operations, each scoped to a revocable grant. The
[access module](crates/rowbin/src/files/changesets/access.rs) checks the
grant version and root identity, validates relative paths and returns only
the owning connection's results. It removes local roots, private warnings
and filesystem diagnostics. A scoped link requires the same live grant.
The connection can never select operations or confirm the batch through
these tools. Its direct single-file permissions are independent.

| Phase | Service behavior |
| --- | --- |
| Plan | Bind each source to its document ID, revision, filesystem stamp, parent, draft and active version. Bind the nearest existing destination parent. Expand explicit nested folder creations. Limit each set to 100 moves and 100 folder creations. |
| Review | A preview runs the same checks without saving the changes. A revision preserves operation order, sources, grant and undo targets. It increments the version. Reading a pending review refreshes conflicts and warnings without advancing the version. |
| Decide | Require a pending ID, matching version and an explicit confirmation to publish. A conditional SQLite update claims the exact review once. Rejection and connection changes close pending sets. |
| Apply | Validate every selected row before the first write. Create parents before children, then move files in order through the existing file adapter. Verify each step under the database lock. Record successful operations and stop on the first failure. |
| Recover | On startup, reconcile published renames from the journal and save their receipts with the document metadata. Mark an active set complete if every selected step has a receipt. Otherwise mark it interrupted. Never replay a filesystem operation. A crash between folder creation and its receipt may leave an unrecorded directory. |
| Continue or undo | Build a new proposal for selected unfinished steps, or reverse recorded moves in reverse order. Verify source and target identities again. Leave created folders intact. Undo is local and remains available after disconnecting an agent. |

Schema 10 stores change sets separately from temporary approval jobs.
`change_sets` contains the versioned body and a small summary for the inbox
and history. `pending_moves.step` associates a journal entry with the set ID
and row. Protocol 10 clients can distinguish a rejected review from a
partially applied batch. Each completed move updates project records and
the local move and event logs. An older in-flight index scan must retry
after a move so a reused path cannot inherit the original record.

### Identity and recovery

- Each profile has a stable workspace ID. A `FileKey` pairs it with the
  document ID already used by local links. A path is a local locator. A
  revision identifies the working content or metadata. Two identical copies
  have different file IDs. Moves made through Rowbin retain the ID.
- A move records its intent before the exclusive, same-volume rename.
  Drafts, active versions, history, proposals, recents and the document
  location change together in a SQLite transaction. Startup checks the
  destination fingerprint before reconciling interrupted moves. It never
  replays a rename or overwrites a file on recovery. Renames performed by
  other applications cannot generally be followed by ID.
- A duplicate publishes a temporary file at a free name and keeps the
  source working copy intact. Trash refuses a draft, an active local version
  or a conflict and delegates to the OS. There is no permanent-delete
  fallback. The OS and SQLite do not share a transaction. The recovery
  journal covers moves, so an interrupted copy or Trash may still require
  checking the folder and system Trash.
- A project root is indexed according to project rules. An external
  reference belongs to the local user and points to a document ID. Adding
  one never adds an index root or a grant. Removing one leaves the source
  untouched. Copying into a project checks its active roots and exclusions
  when the copy is published. Folder permissions on that destination apply.

### Local version storage

[versions.rs](crates/rowbin/src/versions.rs) binds a version ID to its
document path and whole-file SHA-256 digest. The service checks that binding
before loading bytes and verifies the digest before returning them. A restore
adds a new local version. Recovery drafts remain separate.

[content.rs](crates/rowbin/src/versions/content.rs) reads legacy snapshots
in place. For new content, FastCDC splits the original bytes at content-defined
boundaries (4 KiB minimum, 16 KiB target, 64 KiB maximum). A single block
stays inline. Larger files reference an ordered list of chunks, shared by
digest within this profile. Each block uses zlib only if the result is smaller.
Reconstructing the bytes requires no earlier versions or original file.

The local history depth defaults to 10 and applies per document on save.
The 2,000,000,000-byte budget counts unique stored payloads and 32 bytes per
chunk reference. SQLite triggers update the total and release unreferenced
content in the same transaction as the version change. Before replacing a
file, the service commits a recoverable backup and checks the byte budget.
The per-file trim runs with the save so a failed write cannot apply a
reduced depth. The service protects pins, active local versions, the
revisions that drafts and local versions depend on, and the input and
output of the current save.

## Saved register workflows

Each workflow belongs to one project. `project_workflows` holds its versioned
definition and last reviewed totals. `workflow_inputs` tracks a document
revision, its relevant spreadsheet matches and any explicit skip for that
workflow. The initial baseline comes from current reviewed records. A
filename and type filter select inputs. The saved view determines the
destination and the totals, so a missing classification cannot hide a new
document before review.

The Rust service binds a preview to the definition, project scope, source
revisions, affected cells and current totals. Manual runs need no provider.
Local extraction jobs use the existing approval and checkpoint machinery.
A resumed job requests approval only for the remaining excerpts. Connected
agents need an explicit workflow opt-in and a current project grant. They
can submit values with indexed evidence through a proposal grant. Changing
that grant discards any pending workflow from the connection.

One `project_plans` entry holds the suggestions and decisions for a run.
This leaves independent register suggestions in `project_cells` intact.
Local changes increment the run version and close the review to further
agent submissions. The service computes projected totals with the register's
filter and currency rules, including matches for newly proposed keys.
Apply rechecks the input snapshot, grant and review version. A single
transaction records the accepted values, manual corrections, history,
skipped inputs and new baseline. A failed check rolls back the full batch.
Export remains a separate user action.

## Workspace interfaces

[workspace/mod.rs](crates/rowbin/src/workspace/mod.rs) defines the internal
interfaces. The local adapter handles shared edits and saves by stable file
key, rechecking the expected revision under the database lock. The project
search adapter checks project access. Provider calls check the session
before generation and again before returning the result. A revoked request
can lose access to the result even if the provider has received the prompt.

The local desktop consumes ordered, path-free `file_events` through
`inbox`. It uses the separate local move log to update tab paths. Events
identify the file and operation. An add or reference change can have an
empty revision and requires a fresh status check. Draft keystrokes do not
produce saved-version events. The unfiltered feed is private to the local
profile. It is not a network protocol.

### Future shared workspaces

Version 0.10.0 has no hosted storage, account, subscription or sync worker.
The [two-client tests](crates/rowbin/src/workspace/tests.rs) exercise a
test-only shared store, index and model. They cover discovery, stale writes,
isolated personal and organization workspaces, revocation during generation
and a new session after rejoining. They do not simulate network delivery.

A future hosted adapter should authenticate each user and agent for a
specific workspace and check membership on reads, writes, search, events
and model requests. The server would own file versions, retention limits
and the index. Local history preferences apply only to the local profile.
Clients could discover changes by cursor, fetch content on demand and keep
a local cache. An explicit add or save in a shared workspace would publish
the new revision. Local references, ordinary local folders and unsaved
drafts must never become upload candidates merely because they appear in
the desktop. A disconnected save needs a durable retry record, an idempotent
operation ID and its base revision. A stale base must preserve both versions
for review. A revoked session must stop reading data and publishing retries.

## Extending and verifying the modules

For a new file action, add an operation and spec, implement the handler in
the file module, and expose its CLI and desktop controls. Define how it
handles drafts, conflicts, interrupted writes and permission changes. Add
parity tests for direct broker use, CLI and real stdio MCP. Cover a denied
or revoked grant and a path outside the allowed root. A new editor format
also needs explicit decoding, writing and content-tool tests.

Run `bun run quality`, `bun run test` and `bun run test:e2e`. The focused
file tests are [service and CLI tests](desktop/tests/files.integration.ts)
and [browser tests](e2e/tests/desktop/file-management.spec.ts). Change sets
have [broker, CLI and stdio tests](desktop/tests/changesets.integration.ts),
[recovery tests](crates/rowbin/src/files/changesets/publish.rs) and
[desktop workflows](e2e/tests/desktop/change-sets.spec.ts). Use the
[upgrade check](README.md#upgrade-notes) when changing workspace persistence
or the transport version.
