# Symphony-TS

Agent-agnostic coding-agent orchestrator — a TypeScript reimplementation of [Symphony](../SPEC.md).
A **single-user local app** for delegating tasks to coding agents: create tickets in a **local
file-based task store**, and Symphony-TS auto-delegates each to a **local Claude Code** agent running
in an isolated git worktree, keeping it working until the ticket reaches a terminal state. No SaaS, no
Docker, no database, no authentication — everything runs on your machine and state is plain JSON under
`~/.symphony`.

v1 targets Claude Code but is **agent-agnostic**: Codex CLI, opencode, and others plug in behind one
`CodingAgentBackend` interface (hybrid — Claude Agent SDK for Claude, CLI stream-json for the rest).

## Install

```bash
npm i -g @andrejvysny/symphony      # or: pnpm add -g @andrejvysny/symphony
symphony --help
```

Prerequisites: **Node ≥ 22** and a local **`claude` login** (`~/.claude`; the default backend reuses
it). Then:

```bash
symphony init                                    # write a starter WORKFLOW.md (optional)
symphony --port 4500                             # dashboard at http://127.0.0.1:4500/
symphony ticket create "Add dark mode" --state Todo
```

No `WORKFLOW.md` is required to start: `symphony --port 4500` runs with defaults and the dashboard
prompts you to **create a project** (it writes the config back for you). `symphony init` just
scaffolds a file to customize — see the annotated [`WORKFLOW.md.example`](./WORKFLOW.md.example).
Every registered project can run concurrently — a project you add by hand-editing `~/.symphony/WORKFLOW.md`
needs a restart (or the dashboard's **+ New project** / **Open**) to actually start; hot-reload only
applies config changes to ALREADY-open projects.

To hack on Symphony itself instead, build from source — see [Develop](#develop) below.

## The pipeline: every ticket is checked by agents that did not write it

![The board with the live pipeline](./docs/images/board.png)

```
backlog ─► you assign ─► implementer ─► check command ─► reviewers, in parallel ─► merge ─► release steps
                             ▲               │ fails          │ reject                         │ fail
                             └── findings ───┴────────────────┘              incident agent ◄──┘
                                 (at most 3 times, then it waits for you)       files a backlog ticket
```

Press **Assign to agent** on a backlog card (or drop it on Todo). The diagram above the board shows
where every ticket is and who is at work; click an agent to watch it think, use tools and decide.

Switch each agent on or off in the diagram or the **Agents** tab, per project, while tickets are
moving:

| When         | Agent             | Default | What it does                                                          |
| ------------ | ----------------- | ------- | --------------------------------------------------------------------- |
| Build        | Implementer       | always  | Writes the code and tests, fixes what the others find                 |
| Build        | Merge conflicts   | on      | Resolves conflicts with work merged meanwhile                         |
| Before merge | Acceptance        | on      | Runs the software, checks every acceptance criterion against evidence |
| Before merge | Code review       | on      | Bugs, weakened tests, code that will be hard to maintain              |
| Before merge | Security          | off     | Vulnerabilities, leaked secrets, risky dependencies                   |
| Before merge | QA                | off     | Uses the running application (needs a preview command)                |
| Before merge | Compliance        | off     | The repository's own rules                                            |
| Before merge | Accessibility     | off     | WCAG 2.2 AA for changed interfaces                                    |
| Before merge | _your own_        |         | A name and instructions are enough: **Add a reviewer**                |
| After merge  | Post-merge review | off     | Whether the merged changes still work together                        |
| After merge  | Incident          | on      | Diagnoses a failed check, deploy or smoke test, files a ticket        |
| After merge  | Release notes     | off     | A short user-facing note per change                                   |

- Set a **check command** (for example `pnpm build && pnpm test`). Symphony runs it itself; no agent
  can skip it or misreport it.
- A ticket that passes waits for your **Accept**, unless you turn on **Merge automatically**.
- Every reviewer costs tokens on every attempt. The Agents tab shows the cost per merged ticket and
  which reviewer sends work back. **Budget per ticket** stops one that runs away.
- Nothing is pushed or deployed unless you give a deploy command.

It needs the `claude-sdk` backend. Settings: `pipeline:` in
[`WORKFLOW.md.example`](./WORKFLOW.md.example); operation: [`docs/RUNBOOK.md`](./docs/RUNBOOK.md).

## Factory: a specification in, verified code out

```bash
cd my-repo                              # a repo registered as a project
symphony factory run spec.md            # plan → your approval → build → verify → audit
symphony factory run spec.md --auto-approve   # unattended; exit code 0 = complete and verified
```

```
spec.md ─► planner ─► plan (you approve) ─► tickets with dependencies
                                               │
                 ┌─────────────────────────────┘
                 ▼
          implementer ─► the pipeline: check command, reviewers ─► merge ─► next tickets
                 ▲             │ fails            │ rejects
                 └── findings ─┴──────────────────┘
                                               all merged
                                                  ▼
                   auditor checks every requirement ─► gaps become new tickets ─► done
```

- Tickets with no dependency between them are built in parallel in `workspace.mode: worktree`, and
  one at a time in `single_dir`.
- Each ticket goes through the pipeline above, with the agents you switched on. Keep **Acceptance**
  on and set a check command: together they are what "verified" means.
- In worktree mode the result arrives in your repository as a new branch. Your checkout is not
  touched and nothing is pushed.
- A run survives restarts and waits out Claude usage limits. When it cannot continue on its own, it
  says what it needs.

Also in the dashboard's **Factory** tab. Settings: `factory:` in
[`WORKFLOW.md.example`](./WORKFLOW.md.example); operation: [`docs/RUNBOOK.md`](./docs/RUNBOOK.md).

## Layout

```
packages/
  shared/         # cross-package types (NormalizedIssue, Result, errors)
  tracker/        # Tracker interface + local file-store adapter (FileTracker) + in-memory mock
  agent-backends/ # CodingAgentBackend interface + Claude SDK / CLI stream-json backends
  core/           # orchestrator, host (multi-project supervisor), config, workflow, prompt, workspace,
                  # tracker bridge, observability
apps/
  cli/            # `symphony` binary (run orchestrator + `ticket create`)
  dashboard/      # fastify JSON API + Preact/Vite kanban dashboard
```

## Develop

Requires Node ≥ 22 and pnpm. Uses the host's existing `claude` login (`~/.claude`).

```bash
pnpm install
pnpm build         # tsup, all packages (+ vite for the dashboard client)
pnpm test          # vitest, all packages
pnpm typecheck     # tsc --noEmit, all packages
pnpm lint          # eslint
pnpm format        # prettier --write
```

## Run

No services to start — the task store is just local files (default `~/.symphony`).

1. Copy `WORKFLOW.md.example` to `WORKFLOW.md` and add ONE entry under `projects:` (name, `project_id`,
   `repo` — a local git repo with at least one commit, or a git URL — `identifier`, `open: true`). The
   defaults give you a `file` tracker at `~/.symphony` and the Symphony workflow states.
2. Build and run:

```bash
pnpm install && pnpm build
node apps/cli/dist/main.js ./WORKFLOW.md --port 4500   # dashboard at http://127.0.0.1:4500/
```

3. Create a ticket from the terminal (or use the dashboard's "+ New ticket"):

```bash
node apps/cli/dist/main.js ticket create "Add dark mode" --desc "..." --state Todo
```

### Dev mode (watch)

```bash
pnpm dev   # rebuilds packages on change; runs the orchestrator + Vite dev server
```

Two URLs are served: **http://127.0.0.1:4500** is the orchestrator API plus the built SPA
(production-style, no client hot-reload), and **http://localhost:5173** is the Vite HMR dev server
for frontend work (it proxies `/api` — including the SSE streams — to :4500). Open **:5173** while
editing `apps/dashboard/client`.

Install the `symphony` command globally for convenience:

```bash
pnpm --filter @symphony/cli build
pnpm --filter @symphony/cli link --global   # or: npm i -g ./apps/cli
symphony --help
symphony ./WORKFLOW.md --port 4500
symphony ticket create "Add dark mode" --state Todo
```

Agent auth uses your existing local `claude` login (`~/.claude`). The agent drives the ticket itself
via purpose-built tracker tools — `tracker_get_task`, `tracker_update_status`, `tracker_add_comment` —
moving it to **Human Review** with an evidence comment when done; the orchestrator only reads ticket
state.

The dashboard header has a **project switcher**: every registered project can be **open** (its own
live orchestrator/tracker/workspace, sharing one global concurrency budget) or **closed**, and there is
no single "active" project — the switcher just changes which one you're _looking at_ (cached, no server
round-trip); Open/Close are the explicit actions that actually start or stop a project's runtime. Each
project is a git repo plus its own task store under `~/.symphony/projects/<key>/`. A **Settings** panel
edits GLOBAL runtime defaults (backend, concurrency, timeouts, poll interval, branch prefix), persisted
to `WORKFLOW.md` and applied live to every open project. Registered projects live in `WORKFLOW.md`
`projects:`.

> The dashboard has **no authentication** — keep `server.host` on loopback (`127.0.0.1`). Binding to
> a public host logs a warning and exposes the API to the network.

### Where state lives

Everything is plain JSON under `tracker.data_root` (default `~/.symphony`):

```
~/.symphony/
  sockets/<projectKey>.sock          # internal bridge socket, ONE per open project (CLI-backend agents → host)
  projects/<projectKey>/
    meta.json                        # { identifier, next_seq }  ← issue ids: <IDENTIFIER>-<n>
    states.json                      # board lanes (seeded from your active/terminal/review states)
    labels.json
    issues/<ID>.json                 # the issue
    issues/<ID>/comments.jsonl       # comments
    issues/<ID>/activity.jsonl       # change history
    uploads/<uuid>/<file>            # ticket attachments (saved as local files)
```

Inspect a ticket with `cat ~/.symphony/projects/<projectKey>/issues/SYM-1.json`; reset a project by
deleting its directory. Worktrees and the shared clone live under `workspace.root` (separate from the
task store), and are preserved after success and cleaned only when an issue goes terminal.

### Agent prompting

The agent runs with two Claude-optimized layers:

- a **system prompt** = Claude Code's built-in preset + Symphony's operating contract (identity, the
  gather → act → verify loop, workspace/scope containment, the tracker protocol, verification/"done",
  and safety). It lives in `packages/core/src/prompt/system-prompt.ts`; override it wholesale with
  `agent.system_prompt`.
- a lean **per-issue prompt** rendered from the `WORKFLOW.md` body (Liquid, `issue.*` vars).

The agent never writes raw REST: it uses the semantic tools `tracker_get_task`, `tracker_update_status`
(it may only set active + `review_state`, never terminal), and `tracker_add_comment`. For CLI backends
those calls are proxied over an internal Unix-socket bridge — one per open project — so the process
stays the single writer of each project's file store even with several projects open at once. Tune
reasoning with `agent.effort` (`low…max`) / `agent.thinking` (`adaptive`/`disabled`).

**One delegation per task.** Symphony delegates a task to Claude Code in a single run and lets the
agent's own loop do everything — plan (with its task list), implement, verify, commit, and park
for review. It does not impose its own multi-step re-prompting: `agent.max_turns` defaults to `2` (one
delegation + at most one finish-up nudge if the agent stops early) and `agent.max_continuations` to `1`
(a still-unfinished task is surfaced to you as **blocked** rather than looping). The agent's internal
step budget is uncapped unless you set `agent.max_agent_steps`. The dashboard's agent drawer renders the
agent's live task list as a checklist. (The multi-turn/continuation machinery stays configurable —
raise the caps — for future staged execution with blockers/ordering.)

**Claude runs on the in-process Agent SDK** (`backend: claude-sdk`, the default): one `query()` runs the
full agentic loop and the tracker tools run in-process (no bridge needed). The `cli-stream-json` adapter
exists for the non-Claude agents (codex/opencode).

### tmux supervision (CLI backends)

Set `agent.tmux: true` to run each turn of a **CLI backend** (`claude-cli`/`codex-cli`/`opencode-cli`)
inside a detached tmux session, named `symphony-<projectKey>-<issue-id>` so concurrently open projects
never collide. You can then `tmux attach -t symphony-<projectKey>-<issue-id>` to watch the agent live,
and the raw stdout stream is `tee`'d to `<logs_root>/<issue-id>/<turn>/run.jsonl` for post-mortem
(`logs_root` here is that project's OWN log root, itself namespaced as `<global logs_root>/<projectKey>`
unless pinned). Terminating a session (dashboard or the project-scoped
`POST /api/v1/projects/:id/sessions/:issueId/terminate`) runs `tmux kill-session`. Logs default to
`<tmpdir>/symphony_logs`; there is no CLI flag — set `logs_root:` in `WORKFLOW.md` (globally, or per
project) to relocate them. tmux has **no effect** on the in-process `claude-sdk` backend.

```bash
symphony --port 4500
tmux ls                                    # symphony-playground-SYM-12
tmux attach -t symphony-playground-SYM-12  # watch it work
```

### Failure recovery & reliability

Symphony drives the local Claude Code defensively (all knobs live under `agent.*` in `WORKFLOW.md`):

- **Category-aware retry** — failures are classified (auth, rate-limit, upstream, prompt-too-large,
  timeout, idle, process-crash, …) with a derived `retryable` bit. Permanent failures go straight to
  **blocked** for operator input; transient ones retry on a **jittered** backoff up to
  `max_failure_retries` (default 5; `0` = unlimited), then block — no more infinite retry loops.
- **Usage limits** — when the Claude plan's limit is exhausted, dispatch waits for the reset instead of
  blocking every ticket; the dashboard shows when work continues.
- **Idle watchdog** — `idle_timeout_ms` (default 5m, `0` disables) kills a turn whose stream goes silent
  (hung tool / upstream stall), far faster than the 1h hard `turn_timeout_ms`. It resets on every event,
  so long-but-active tool runs survive.
- **Resume-on-failure** — a transient failure (or a continuation) resumes the agent's CLI session on the
  next attempt **when work was already done** (a tool ran), instead of restarting cold.
- **Fail-fast detection** — the configured agent binary is PATH-probed once at startup (with a `--help`
  capability probe); a missing binary skips dispatch with a clear reason. The Claude backend runs this installed `claude`,
  not the copy bundled with the Agent SDK. `agent.command` overrides the
  binary (e.g. a wrapper or non-PATH `claude`).
- **Hermetic by default, configurable** — `setting_sources` (default `['project','local']`) and
  `strict_mcp_config` (default true) keep per-issue runs reproducible and prevent inherited host MCP
  servers from stalling a turn. Add `user` to `setting_sources` to inherit your host-global `~/.claude`.
- **Durable audit log** — `persist_run_log` (default true) writes every run's events to
  `<logs_root>/<issue-id>/<turn>/events.jsonl` (secrets redacted) for **all** backends, not just tmux.
- **Live streaming** — opt in with `stream_partial_messages: true` (CLI flag auto-gated on the build's
  capability) for token-level dashboard updates.

## Conventions

- TS strict (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), ESM (`NodeNext`).
- Internal imports use the package name (`@symphony/shared`) and `.js` extensions on relative imports.
- Each package builds with tsup (emits its own `.d.ts`); no project references / `tsc -b`.
- Keep the orchestrator agent-neutral — agent specifics live only in `agent-backends`.

## License

Apache-2.0 (inherits the parent project).
