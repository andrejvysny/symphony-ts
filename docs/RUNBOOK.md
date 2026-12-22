# Symphony-TS — First Live Run Runbook (commit-only mode)

A step-by-step guide to running Symphony-TS end-to-end against the **local file-store tracker** and a
**local Claude Code** agent, in **commit-only mode**: the agent implements a ticket in an isolated git
worktree, **commits locally** (no push / no PR), then moves the ticket to a parked state for a human.
Nothing leaves your machine — there is no database and no external service. This is the safest first
validation; pushing + PRs come later.

## What happens

```
poll the file store → pick a Todo/active ticket → create git worktree off your local repo
  → run Claude Code (claude-sdk) in that worktree until it commits + moves the ticket
  → ticket lands in "Human Review" (non-active) → orchestrator releases it, KEEPS the worktree
```

## The tracker is just files on disk

There is no tracker server. State lives under a single root, `~/.symphony` by default (override with
`tracker.data_root` in `WORKFLOW.md`). Each project is a directory under `projects/<projectKey>/`:

```
~/.symphony/
├── tracker.sock                     # internal bridge socket (CLI backends connect here)
└── projects/
    └── default/                     # <projectKey> = tracker.project_id (a slug)
        ├── meta.json                # { identifier, next_seq } — source of truth for issue ids
        ├── states.json              # workflow states (seeded from config on first use)
        ├── labels.json
        ├── issues/
        │   ├── DEF-1.json           # one StoredIssue per ticket
        │   └── DEF-1/
        │       ├── comments.jsonl   # one comment per line
        │       └── activity.jsonl   # one activity entry per line
        └── uploads/<uuid>/<file>    # attachment bytes
```

Workflow states come from config (`active_states` / `review_state` / `terminal_states`) and are
**seeded into `states.json` on first use** — there is no external board to set up. Seeding is
idempotent and never clobbers edits you make to `states.json` afterward.

## Prerequisites

- **Node ≥ 22** and **pnpm**. No external services — the tracker is plain files.
- **Claude logged in on this host** (`~/.claude`) — the `claude-sdk` backend reuses your host login;
  no API key is injected. Verify with the `claude` CLI working interactively.
- **Git identity set globally**: `git config --global user.name` / `...user.email` must return values
  (the worktree is a fresh clone and does not inherit a repo-local identity), or set them in the
  `after_create` hook below.
- A **disposable local git repo** for `workspace.repo` (worktrees branch off it; commits stay local):
  ```bash
  mkdir -p ~/tmp/symphony-playground && cd ~/tmp/symphony-playground
  git init -b main && echo "# playground" > README.md && git add . && git commit -m init
  ```

## 1. Build

```bash
cd symphony-ts
pnpm install && pnpm build
```

## 2. Configure `WORKFLOW.md`

Scaffold a starter config (or copy the annotated example):

```bash
symphony init            # writes WORKFLOW.md  (or: cp WORKFLOW.md.example WORKFLOW.md)
```

`WORKFLOW.md` is **optional**: `symphony --port 4500` runs zero-config with defaults and the
dashboard prompts you to create a project (it writes the file back). Editing keys:

- `tracker.kind` → `file` (the only supported tracker).
- `tracker.data_root` → leave as `~/.symphony` (or point elsewhere; the store is created on demand).
- `tracker.active_states` / `review_state` / `terminal_states` → state **names** (case-sensitive). The
  agent may set `active_states` + `review_state`, never a terminal state. These names are seeded into
  the project's `states.json`, so a typo just creates a state nothing dispatches into. Defaults:
  active `[Todo, In Progress, Rework, Merging]`, review `Human Review`, terminal `[Done, Cancelled]`.
- `projects:` → the registry the multi-project host reads at startup. Add ONE entry for your
  playground repo (or skip this and use the dashboard's **+ New project** once running, step 4):
  ```yaml
  projects:
    - name: Playground
      project_id: playground
      repo: ~/tmp/symphony-playground # absolute path to your disposable local repo, ≥1 commit
      identifier: PG # issue id prefix → PG-1, PG-2, …
      open: true # host opens (and keeps running) this project at startup
  ```
  (`tracker.project_id` still exists but is legacy — read only by the one-time migration from an older
  single-project WORKFLOW.md; new configs use `projects[].open` instead.)

First-run-safe agent knobs are already set in the example: `backend: claude-sdk`,
`permission_mode: bypassPermissions`, `max_concurrent_agents` low, `max_turns` low,
`max_continuations` low, plus an optional `max_budget_usd`. `claude-sdk` emits only at message
boundaries, so a long tool call (like `npm ci`) can look idle; `turn_timeout_ms` is **not** honored by
`claude-sdk`, so the budget cap and `stall_timeout_ms` are your real bounds. Keep `max_concurrent_agents: 1`
for the first run.

If your global git identity is unset, add it to the `after_create` hook:

```yaml
hooks:
  after_create: |
    git config user.email "you@example.com"
    git config user.name  "You"
    if [ -f package.json ]; then npm ci || npm install; fi
```

## 3. Seed a test ticket

Use the dashboard's **+ New ticket** button (once running, step 5), or the CLI — which just writes a
JSON file under the store:

```bash
node apps/cli/dist/main.js ticket create "Add a HELLO.md file" --state Todo \
  --desc "Create HELLO.md containing the word hello. Keep it trivial."
# or, if `symphony` is on PATH:
symphony ticket create "Add a HELLO.md file" --state Todo --desc "..."
```

Flags: `--desc <text>`, `--state <name>`, `--priority <n>`. The command prints the new identifier
(e.g. `created DEF-1 (DEF-1)`). Keep the first task trivial — you are validating the loop, not the
agent's skill.

## 4. Run + watch

```bash
node apps/cli/dist/main.js ./WORKFLOW.md --port 4500
# or: symphony ./WORKFLOW.md --port 4500
```

- Symphony dashboard: <http://127.0.0.1:4500/> (refined-Kanban board + Agents view, ticket modal,
  per-agent detail drawer with live agent-event log via SSE, header **project switcher**, and a
  **Settings** panel).
- Logs stream to the terminal (pretty by default; `--json-logs` for structured).
- JSON API (read, project-scoped under `/api/v1/projects/<projectId>/…`): `.../state`, `.../meta` (run
  constants: capacity, caps, backend), `.../capabilities`, `.../board`, `.../states`, `.../labels`,
  `.../sessions` (enriched: backend, last_action, continuation_count),
  `.../issues/by-identifier/:identifier`, plus `.../issues/:id/detail` and
  `.../sessions/:issueId/logs` (SSE).
- Issue edits (ticket modal, same project scope): `PATCH .../issues/:id/state` (move) and
  `PATCH .../issues/:id` (title/description/priority/labels), `POST .../tickets` (create),
  `POST .../issues/:id/comments`.
- Projects (registry, unscoped): `GET /api/v1/projects`, `POST /api/v1/projects` (register + scaffold
  a new project dir), `PATCH /api/v1/projects/:id`, `DELETE /api/v1/projects/:id` (refuses while open),
  `POST /api/v1/projects/:id/open`, `POST /api/v1/projects/:id/close`. There is no "switch" any more —
  see **Multi-project operations** below. Registry lives in the global `WORKFLOW.md` `projects:` (each
  entry `{name, project_id, repo, identifier, open, …}`).
- Settings (panel, global defaults): `GET /api/v1/settings`, `PATCH /api/v1/settings`
  (agent/polling/branch_prefix; persisted to the global `WORKFLOW.md` front matter and applied live to
  every open project).
- Host status: `GET /api/v1/system`, `GET /api/v1/activity` (per-project status + the shared slot
  budget usage).
- Sessions control: project-scoped `POST .../sessions/:issueId/terminate`,
  `POST .../sessions/:issueId/unblock`, `POST .../sessions/terminate-all`, `POST .../refresh`; the
  unscoped `POST /api/v1/sessions/terminate-all` kills every session in every open project.
- Stop with Ctrl-C (graceful shutdown — every open project drains).

## 5. Expected behavior

1. Within `polling.interval_ms`, the Todo ticket is dispatched (dashboard shows it **running**).
2. A worktree appears at `<workspace.root>/<IDENTIFIER>` (shared clone at `<root>/.repo`).
3. Claude Code works in the worktree, commits to branch `symphony/<IDENTIFIER>`, and uses the
   semantic tracker tools (`tracker_get_task` / `tracker_update_status` / `tracker_add_comment`) to
   move the ticket to **Human Review** + post an evidence comment. (The agent never writes raw files;
   for CLI backends those tool calls are proxied to the orchestrator over the internal Unix-socket
   bridge at `~/.symphony/tracker.sock`, so the orchestrator is the single writer — this is automatic.)
4. The worker's post-turn state check sees a non-active state → **releases** the issue, **preserves**
   the worktree (orchestrator logs `stopped: non-active state`).

## 6. Verify results

```bash
cd <workspace.root>/<IDENTIFIER>
git log --oneline -3 && git status
# inspect the ticket's on-disk state directly:
cat ~/.symphony/projects/default/issues/<IDENTIFIER>.json
cat ~/.symphony/projects/default/issues/<IDENTIFIER>/comments.jsonl
```

- The ticket JSON should show state **Human Review**, and `comments.jsonl` should hold the agent's
  summary comment.
- The branch `symphony/<IDENTIFIER>` holds the commit (local only — not pushed).

## 7. Review the result (dashboard)

A ticket that needs you has a card outlined in blue; **needs you** in the bar above the board shows
only those. Open it: **Progress** has the report of every check and reviewer, per attempt.

- **Accept**: the branch is merged into the base branch (worktree mode) and the ticket is Done.
- **Send back**: posts your notes as a comment and returns the ticket to the implementer.
- **Discard**: moves it to Cancelled; nothing is merged.
- **Start preview** (with `pipeline.preview`): runs this ticket's version of the application.
- **Open in VS Code**: opens the ticket's worktree while it exists on disk.

Agents never take work from the **Backlog**. **Assign to agent** moves a ticket to **Todo**, where one
starts on it as soon as a slot is free. Keys: `N` new ticket, `/` search, `1` to `4` views, `P`
diagram, `Esc` close.

## The pipeline

When an implementer moves its ticket to Human Review, Symphony checks it: mergeable and
`check_command`, then every reviewer that is on, in parallel, then one verdict. Any rejection sends
the ticket back with all findings. What passed is reviewed again after a change, because the code is
no longer the same.

| Message on the ticket                     | What happened                               | What to do                                                   |
| ----------------------------------------- | ------------------------------------------- | ------------------------------------------------------------ |
| `All checks passed, accept to merge`      | `auto_accept` is off                        | **Accept**                                                   |
| `still rejected after … rework rounds`    | `max_rework_rounds` was reached             | Read the last report, comment on the ticket, then release it |
| `spent $… of …`                           | `max_ticket_cost_usd` was reached           | Raise it, or split the ticket; then release it               |
| `… could not run: …`                      | A reviewer or command could not run at all  | Fix the cause, or switch that reviewer off; then release it  |
| `Checks and reviewers are off: …` (board) | The reason follows, such as another backend | Finished tickets wait for your own review instead            |

- A switch takes effect at once, also for tickets in review. To pass over one reviewer once, open it
  while it works and press **Skip this agent**.
- Reviewers share `agent.max_concurrent_plans` slots with planners.
- Tickets that were already in Human Review before the pipeline existed are left to you.
- After a merge, one release at a time: check again, post-merge review, deploy, smoke test. A failure
  stops there, runs `rollback_command` if a smoke test failed, and the incident agent files a Backlog
  ticket with its diagnosis. It never assigns that ticket itself.
- `check_command`, `preview`, `deploy_command` and the rest run on this machine with your rights. So
  does code that an agent wrote, whenever a command runs it.

## Plan mode (read-only planning before implementation)

A **Backlog** ticket card has a **📋 Plan** button (claude-sdk backend only). It runs a **read-only**
planning agent (`permissionMode:'plan'`) that investigates the repo and produces a markdown plan — the
ticket **never leaves Backlog** during this. A status badge tracks it: `planning…` → `needs input` →
`plan ready` → `approved`.

In the plan panel you can:

- **Answer questions** — when the agent needs a decision it asks via the `symphony_ask` tool, surfaced
  as a question card (options + a free-text "Other"). The Q&A mode is set in **Settings → Plan mode**:
  `live` (the agent waits in-session; your answer continues it instantly — it holds an agent slot while
  you think) or `pause` (the ticket parks as "needs input" and the agent's session resumes on answer).
- **Comment** — select any text in the rendered plan to anchor a comment to it; resolve/reopen from the
  sidebar.
- **Edit** — toggle to edit the plan markdown directly and save.
- **Request revision** — re-runs the agent to revise the plan, addressing your unresolved comments. A
  revision that rewrites the text a comment was anchored to drops that orphaned comment.
- **Approve & move to Todo** — moves the ticket into the entry lane; the approved plan markdown is then
  injected into the implementation agent's prompt so it follows the agreed approach. (Approve is allowed
  once a plan is `ready`; unresolved comments only warn, they don't block.)

Plan runs share the `max_concurrent_agents` budget, fold their tokens into the ticket's usage, and
write a durable `events.jsonl` under `logs_root/<identifier>/plan/`. **Restart caveat:** a `live`-mode
question that's open when the orchestrator restarts loses its in-memory wait — the ticket stays at
`needs input`; click **Cancel plan** then **Plan** again to restart, or use **pause** mode (which
resumes from the agent's session).

## Factory (a specification to verified code)

Two ways to run it; both need the claude-sdk backend and a registered project.

| Command                                                        | Use                                                        |
| -------------------------------------------------------------- | ---------------------------------------------------------- |
| `symphony factory run <spec.md> [--auto-approve]`              | One-shot: hosts this project, exits when done (0 = passed) |
| `symphony factory start <spec.md>`                             | Hands the spec to a running `symphony --port 4500`         |
| `symphony factory status\|approve\|pause\|resume\|cancel [id]` | Steers a run in that process (default: the newest)         |

One run at a time per project. `factory run` also works on this project's other active tickets while
it is up.

**What you decide.** The plan lists tickets, acceptance criteria, the assumptions the planner made
where the spec was silent, and anything it left out. Check the assumptions: a wrong one is cheapest
to fix here. To change the plan, discard the run, edit the spec and start again.

Its tickets go through [the pipeline](#the-pipeline) like any other.

**When it stops for you.**

| Status / message          | Meaning                                                   | What to do                                            |
| ------------------------- | --------------------------------------------------------- | ----------------------------------------------------- |
| `… is blocked: …`         | A ticket asked a question or kept being rejected          | Comment on the ticket, then release it from the board |
| `… is not merged: …`      | An accepted ticket conflicts with the base branch         | Merge its (preserved) branch by hand                  |
| `… waits for your accept` | `factory.auto_accept: false`                              | Accept it on the board                                |
| `paused`                  | You paused it, or `max_total_cost_usd` was reached        | Raise the limit if needed, then **Resume**            |
| `needs attention`         | The audit still found gaps after `max_audit_rounds`       | Read the audit; **Resume** allows more rounds         |
| `failed`                  | An agent failed repeatedly (login, network, invalid plan) | Fix the cause shown, then **Resume**                  |

**Where things are.** The run and a copy of the spec: `<data_root>/projects/<key>/factory/<run-id>/`.
Agent logs: `<logs_root>/factory/<run-id>/`. The result: branch `<branch_prefix>factory-<id>` in your
repository (worktree mode, local repo), or your current branch (`single_dir`).

**Trust.** The spec steers agents that run commands on this machine with your permissions; use specs
you trust. `agent.sandbox` passes Claude Code's own sandbox settings through.

As root (containers), Claude Code refuses `bypassPermissions` unless `IS_SANDBOX=1` is set.

## Troubleshooting / known gotchas

| Symptom                            | Likely cause                                           | Fix                                                                                                                                                                                   |
| ---------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Nothing dispatches                 | `active_states` names don't match the ticket's state   | Match state names exactly (case-sensitive); inspect the ticket with `cat ~/.symphony/projects/<projectKey>/issues/<ID>.json` and confirm its `state` is one of `active_states`        |
| Agent binary not found / skipped   | the configured `agent.backend` CLI isn't on `PATH`     | Install/login the CLI (`claude`, `codex`, or `opencode`); detection runs once at startup and a missing binary skips dispatch with a reason rather than an opaque exit-127             |
| Worktree clone error               | `workspace.repo` path wrong or not a git repo          | Point at a real local repo with ≥1 commit                                                                                                                                             |
| Stale shared clone                 | a previous run left a corrupt `<workspace.root>/.repo` | Remove `<workspace.root>/.repo`; it is re-cloned on the next run                                                                                                                      |
| Agent can't move the ticket        | tracker tools not reached                              | Tracker tools wire for `claude-sdk` (in-process) and the CLI backends (stdio MCP, proxied over `~/.symphony/tracker.sock`). Confirm the socket exists and the backend started cleanly |
| Ticket never leaves active         | status name not settable                               | `tracker_update_status` resolves the name → state and only accepts `active_states` + `review_state` names (never terminal); ensure those config names match the seeded states         |
| `git commit` fails ("who are you") | worktree has no git identity                           | Set global `git config user.*` or use the `after_create` snippet                                                                                                                      |
| Runaway turns / cost               | agent never reaches a terminal/parked state            | `max_continuations` (→ blocked) and `max_budget_usd` cap it; a retryable failure backs off up to `agent.max_failure_retries`, then blocks                                             |
| Turn looks stuck / silent          | a long tool call with no events                        | The in-backend idle watchdog (`agent.idle_timeout_ms`) kills a truly silent turn; the coarser `stall_timeout_ms` is the orchestrator-side bound                                       |

## Limitations (file tracker)

- **`blockedBy` is always empty.** The file store does not model issue relations, so the
  orchestrator's "skip a Todo blocked by a non-terminal issue" auto-skip is **disabled**. Manage
  blocking by keeping blocked issues out of `active_states`.
- **Priority is an int Symphony only sorts by** (`urgent→1 … none→null`); it does not gate dispatch.
- **`branchName` is synthesized.** The worker derives branches from the identifier
  (`symphony/<IDENTIFIER>`).

## Safety notes

- `permission_mode: bypassPermissions` grants the agent **full autonomy** in the worktree. Use a
  **disposable** repo for the first runs.
- Commits stay **local**; nothing is pushed. The whole pipeline (tracker + agent) runs on your machine.
- `max_budget_usd` is the hard spend cap per turn for `claude-sdk`.

## tmux supervision (CLI backends only)

With `agent.tmux: true`, each turn of a CLI backend (`claude-cli` / `codex-cli` / `opencode-cli`) runs
inside a tmux session you can attach to live:

```bash
tmux attach -t symphony-<IDENTIFIER>
```

Raw stdout is `tee`'d to `logs_root` (`run.jsonl` / `err.log` per turn; default `<tmpdir>/symphony_logs`,
namespaced per project as `<logs_root>/<project_id>`). No CLI flag — set `logs_root:` in WORKFLOW.md
(globally, or per project) to relocate it. This has **no effect** on the in-process `claude-sdk` backend.

## Multi-project operations

Every registered project can run CONCURRENTLY — there is no single "active" project any more. The
registry lives in the global `~/.symphony/WORKFLOW.md` `projects:` (each entry `{name, project_id,
repo, identifier, open, …}`); a `<repo>/WORKFLOW.md` is that project's OPTIONAL overrides+prompt layer,
merged over the global one.

- **Open / close** — dashboard: the project switcher's Open/Close control. API:
  `POST /api/v1/projects/:id/open`, `POST /api/v1/projects/:id/close` with an optional body
  `{ "mode": "graceful" | "abort" }`. `graceful` (the default) drains and waits ≤30s for in-flight
  runs before releasing resources; `abort` stops immediately and writes a warm-resume checkpoint for
  each running task instead. The dashboard itself only ever **selects a view** between already-open
  projects — it never calls the server to do that. `open: true` in the registry makes a project
  auto-open (and stay open) on every `symphony` startup; sessions never carry across projects.
- **Activity** — `GET /api/v1/activity` reports every open project's status plus running/blocked
  counts and the shared `SlotPool` usage (one concurrency budget across ALL open projects);
  `GET /api/v1/system` is the lighter host-identity probe.
- **Per-project resources** — namespaced under `<root>/<sanitized-project-key>`: worktrees
  (`<workspace.root>/<key>/…`), raw tmux logs (`<logs_root>/<key>/…`), and the tracker bridge socket
  (`<data_root>/sockets/<key>.sock`). A registry entry's `workspace_root`/`logs_root` pin a project to
  a path from BEFORE multi-project instead (set automatically by the hoist migration below) — leave
  them unset for a fresh project.
- **Legacy WORKFLOW.md hoist** — the first time `symphony` runs against a directory that still holds an
  old single-project `./WORKFLOW.md` (`workspace.repo` set directly, no `projects:`), that project is
  hoisted into the global registry once; the cwd file is never modified and becomes that project's
  overrides layer from then on. Expect a recurring boot-time log line —
  `per-project WORKFLOW.md set host-owned keys; they were ignored` — whenever that now-overrides layer
  still has denylisted keys (`projects`, `tracker.data_root`, `tracker.project_id`, `polling`,
  `agent.max_concurrent_agents`/`max_concurrent_plans`, `project_workflow_filename`) left over from
  before the hoist. This is expected; prune those keys from the file to silence it.

## Reset between runs

Workspaces are preserved on purpose. For a clean re-run of the **same** ticket:

```bash
git -C <workspace.root>/.repo worktree remove --force <workspace.root>/<IDENTIFIER>
git -C <workspace.root>/.repo branch -D symphony/<IDENTIFIER>   # optional
```

Then move the ticket back to **Todo** (dashboard, or edit its `issues/<ID>.json` state). Simplest of
all: just create a fresh ticket each run. To wipe a project's tracker state entirely, delete its
directory under the store: `rm -rf ~/.symphony/projects/<projectKey>` (it is re-seeded on next use).
