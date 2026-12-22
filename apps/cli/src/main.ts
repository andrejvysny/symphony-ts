import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquireInstanceLock,
  buildDashboardHost,
  buildTracker,
  composeProjectConfig,
  createLogger,
  type InstanceLock,
  type Logger,
  migrateLegacyWorkflow,
  ProjectHost,
  WORKFLOW_TEMPLATE,
  WorkflowStore,
} from '@symphony/core';
import { startDashboard } from '@symphony/dashboard';
import { supportsIssueCreation } from '@symphony/tracker';
import {
  askOnTerminal,
  FACTORY_USAGE,
  readSpec,
  REMOTE_VERBS,
  remoteFactory,
  runFactory,
} from './factory.js';
import { openBrowser } from './open-browser.js';
import {
  findProjectForCwd,
  gitToplevel,
  resolveTicketProject,
  resolveWorkflowSource,
  type TicketProject,
  type WorkflowSource,
} from './startup.js';
import { runUpdate } from './update.js';

// Single source of truth for the printed name+version: the published package.json shipped next to
// this bundle (dist/main.js → ../package.json). Reading it at runtime avoids hand-maintained
// constants that silently drift every release.
function resolvePackage(): { name: string; version: string } {
  try {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string; version?: string };
    if (typeof pkg.name === 'string' && typeof pkg.version === 'string' && pkg.version.length > 0)
      return { name: pkg.name, version: pkg.version };
  } catch {
    // fall through to sentinels below
  }
  return { name: '@andrejvysny/symphony', version: '0.0.0-unknown' };
}

const PKG = resolvePackage();
const VERSION = PKG.version;

interface Args {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

/** Flags that never take a value, so `--auto-approve spec.md` leaves the file a positional. */
const BOOLEAN_FLAGS = new Set(['auto-approve']);

function parseArgs(argv: string[]): Args {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--') && !BOOLEAN_FLAGS.has(key)) {
        flags.set(key, next);
        i++;
      } else {
        flags.set(key, true);
      }
    } else if (/^-[a-zA-Z]$/.test(a)) {
      // Short boolean flags (e.g. -h, -v). Values for `--flag <value>` are consumed above, so a
      // single-dash token only reaches here when it is a standalone short flag.
      flags.set(a.slice(1), true);
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

/**
 * Plain stderr logger for the one-shot subcommands: their stdout is the RESULT (parseable), so
 * diagnostics must not land there. The orchestrator keeps the real pino logger.
 */
const stderrLogger: Logger = {
  info: (_f, msg) => process.stderr.write(`symphony: ${msg}\n`),
  warn: (_f, msg) => process.stderr.write(`symphony: ${msg}\n`),
  error: (_f, msg) => process.stderr.write(`symphony: ${msg}\n`),
  child: () => stderrLogger,
};

/**
 * The config file this invocation loads (see `startup.ts`), with the one-time legacy hoist already
 * applied when a `./WORKFLOW.md` in the cwd triggered it. Shared by `runOrchestrator` and
 * `ticket create` so both always agree on which registry they are talking about.
 *
 * `quiet` drops the routine "using <file>" line (a one-shot subcommand shouldn't narrate); a real
 * migration is always reported, because it rewrote the operator's config.
 */
function workflowSource(
  args: Args,
  logger: Logger,
  opts: { quiet?: boolean } = {},
): WorkflowSource {
  const explicit = args.flags.get('workflow');
  const positional = args.positionals[0];
  const source = resolveWorkflowSource({
    ...(typeof explicit === 'string' ? { explicit } : {}),
    ...(typeof positional === 'string' ? { positional } : {}),
  });
  if (source.mode === 'legacy' && source.legacyPath !== undefined) {
    const result = migrateLegacyWorkflow({
      legacyPath: source.legacyPath,
      globalPath: source.path,
      logger,
    });
    if (result.migrated) {
      logger.warn(
        { legacy: source.legacyPath, global: source.path },
        "one-time migration: this repo's ./WORKFLOW.md was hoisted into the global registry",
      );
      for (const note of result.notes) logger.warn({}, `  · ${note}`);
      logger.warn(
        {},
        `  · ${source.legacyPath} was NOT modified — it now serves as this project's per-project overrides + prompt`,
      );
    } else if (result.reason !== undefined && !opts.quiet) {
      logger.info({ legacy: source.legacyPath }, `no legacy hoist needed: ${result.reason}`);
    }
  }
  if (!opts.quiet)
    logger.info(
      { file: source.path, mode: source.mode },
      `using ${source.path} (${source.reason})`,
    );
  return source;
}

async function runInit(args: Args): Promise<void> {
  // `symphony init [path]` / `symphony init --workflow <path>` — scaffold a starter WORKFLOW.md.
  const explicit = args.flags.get('workflow');
  const positional = args.positionals[1];
  const target = path.resolve(
    typeof explicit === 'string' ? explicit : (positional ?? 'WORKFLOW.md'),
  );
  if (existsSync(target) && !args.flags.has('force')) {
    process.stderr.write(`symphony: ${target} already exists (use --force to overwrite)\n`);
    process.exitCode = 1;
    return;
  }
  await writeFile(target, WORKFLOW_TEMPLATE, 'utf8');
  process.stdout.write(
    `created ${target}\n\nNext: edit it if you like, then run:\n  symphony --port 4500\n` +
      `Open http://127.0.0.1:4500/ and use "+ New project" to point Symphony at a git repo.\n`,
  );
}

/** Load the registry and pick the project a one-shot subcommand is about; null = error printed. */
async function pickProject(args: Args): Promise<{
  store: WorkflowStore;
  picked: Extract<TicketProject, { ok: true }>;
} | null> {
  const source = workflowSource(args, stderrLogger, { quiet: true });
  if (!existsSync(source.path)) {
    process.stderr.write(
      `symphony: no WORKFLOW.md at ${source.path}\n` +
        `Run \`symphony --port 4500\` and use "+ New project" to register a project first ` +
        `(or \`symphony init\` to scaffold a config).\n`,
    );
    return null;
  }
  const store = new WorkflowStore(source.path);
  const { config } = await store.load();
  const cwd = process.cwd();
  const requested = args.flags.get('project');
  const toplevel = gitToplevel(cwd);
  const picked = resolveTicketProject({
    projects: config.projects,
    global: store.rawLayer(),
    ...(typeof requested === 'string' ? { requested } : {}),
    cwd,
    ...(toplevel !== undefined ? { toplevel } : {}),
  });
  if (!picked.ok) {
    process.stderr.write(`symphony: ${picked.error}\n`);
    return null;
  }
  return { store, picked };
}

async function runTicketCreate(args: Args): Promise<void> {
  const title = args.positionals[2]; // ticket create <title>
  if (!title) {
    process.stderr.write(
      'usage: symphony ticket create "<title>" [--project <id>] [--desc ..] [--state ..] [--priority N]\n',
    );
    process.exitCode = 1;
    return;
  }
  const target = await pickProject(args);
  if (!target) {
    process.exitCode = 1;
    return;
  }
  const { store, picked } = target;
  // The project's OWN effective config (registry entry over the global layer) — so the ticket lands
  // in the right `<data_root>/projects/<id>` with the right identifier + state names.
  const { config: projectConfig } = composeProjectConfig({
    projectId: picked.entry.project_id,
    entry: picked.entry,
    global: store.rawLayer(),
  });
  const tracker = buildTracker(projectConfig);
  if (!supportsIssueCreation(tracker)) {
    process.stderr.write(`tracker "${tracker.kind}" does not support issue creation\n`);
    process.exitCode = 1;
    return;
  }
  const desc = args.flags.get('desc');
  const state = args.flags.get('state');
  const priority = args.flags.get('priority');
  const issue = await tracker.createIssue({
    title,
    ...(typeof desc === 'string' ? { description: desc } : {}),
    ...(typeof state === 'string' ? { stateName: state } : {}),
    ...(typeof priority === 'string' ? { priority: Number(priority) } : {}),
  });
  process.stdout.write(
    `created ${issue.identifier} (${issue.id}) in project ${picked.entry.project_id} (${picked.how})\n`,
  );
}

async function runFactoryCommand(args: Args): Promise<void> {
  const [, verb, operand] = args.positionals;
  const remote = REMOTE_VERBS.find((v) => v === verb);
  const needsSpec = verb === 'run' || verb === 'start';
  if ((verb !== 'run' && !remote) || (needsSpec && !operand)) {
    process.stderr.write(FACTORY_USAGE);
    process.exitCode = 1;
    return;
  }
  const spec = needsSpec ? await readSpec(operand!) : undefined;
  const autoApprove = args.flags.has('auto-approve');
  const print = (line: string): void => void process.stdout.write(`${line}\n`);
  const target = await pickProject(args);
  if (!target) {
    process.exitCode = 1;
    return;
  }
  const { store, picked } = target;
  const projectId = picked.entry.project_id;
  const { config } = store.snapshot();

  if (remote) {
    const port = Number(args.flags.get('port') ?? config.server?.port ?? 4500);
    process.exitCode = await remoteFactory({
      baseUrl: `http://${config.server?.host ?? '127.0.0.1'}:${port}`,
      projectId,
      verb: remote,
      ...(remote !== 'start' && operand !== undefined ? { runId: operand } : {}),
      ...(spec ? { spec } : {}),
      autoApprove,
      print,
    });
    return;
  }

  if (!autoApprove && !process.stdin.isTTY) {
    process.stderr.write(
      'symphony: nobody can approve the plan here (no terminal) — pass --auto-approve\n',
    );
    process.exitCode = 1;
    return;
  }
  let lock: InstanceLock | undefined;
  if (config.tracker.kind === 'file' && config.tracker.data_root) {
    try {
      lock = await acquireInstanceLock(config.tracker.data_root);
    } catch (e) {
      throw new Error(
        `${(e as Error).message}\nHand the specification to the running one: symphony factory start`,
      );
    }
  }
  const host = new ProjectHost({ globalStore: store, logger: stderrLogger });
  const stop = async (): Promise<void> => {
    await host.stop({ mode: 'abort' });
    store.stop();
    await lock?.release();
  };
  // Interrupting is safe: the run is on disk, and the same command continues it.
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => void stop().finally(() => process.exit(130)));
  let code = 1;
  try {
    // Only this project: a one-shot run must not start work elsewhere.
    await host.start({ only: [projectId] });
    const runtime = host.get(projectId);
    if (runtime)
      code = await runFactory({
        factory: runtime.orchestrator.factory,
        spec: spec!,
        autoApprove,
        ...(process.stdin.isTTY ? { confirm: askOnTerminal } : {}),
        print,
      });
  } finally {
    await stop();
  }
  process.exit(code);
}

/**
 * Convenience rule for `cd my-repo && symphony`: if the cwd (or its git toplevel) IS a registered
 * project's repo, open that project. Idempotent — `ProjectHost.open` no-ops when it is already open
 * and persists `open: true` so the next boot restores it. No match ⇒ nothing happens; the dashboard's
 * project picker is the fallback.
 */
async function openProjectForCwd(
  host: ProjectHost,
  store: WorkflowStore,
  logger: Logger,
): Promise<void> {
  const cwd = process.cwd();
  const toplevel = gitToplevel(cwd);
  const entry = findProjectForCwd(host.globalConfig().projects, store.rawLayer(), {
    cwd,
    ...(toplevel !== undefined ? { toplevel } : {}),
  });
  if (!entry) return;
  if (host.isOpen(entry.project_id)) return;
  try {
    await host.open(entry.project_id);
    logger.info(
      { project_id: entry.project_id, cwd },
      `opened ${entry.project_id} (started inside its repo)`,
    );
  } catch (e) {
    logger.warn(
      { project_id: entry.project_id, error: String(e) },
      'could not open the project this cwd belongs to',
    );
  }
}

let activeLogger: Logger | undefined;

async function runOrchestrator(args: Args): Promise<void> {
  const logger = createLogger({ pretty: !args.flags.has('json-logs') });
  activeLogger = logger;
  const source = workflowSource(args, logger);
  const wf = source.path;
  // Zero-config: a missing WORKFLOW.md loads defaults (no registered projects) so the dashboard can
  // drive setup. Creating a project there writes the file back via the store.
  const store = new WorkflowStore(wf, { logger, allowMissing: true });
  if (!existsSync(wf))
    logger.info(
      {},
      `no WORKFLOW.md at ${wf} — running with defaults; create a project in the dashboard, or run \`symphony init\``,
    );
  const { config } = await store.load();
  store.start();
  logger.info(
    { tracker: config.tracker.kind, projects: config.projects.length },
    `loaded workflow ${wf}`,
  );

  // Single-writer guard: refuse to start a second orchestrator against the same file store, which
  // would double-dispatch tickets (the dispatch claim lock is in-memory only). Released on shutdown.
  let lock: InstanceLock | undefined;
  if (config.tracker.kind === 'file' && config.tracker.data_root) {
    try {
      lock = await acquireInstanceLock(config.tracker.data_root);
    } catch (e) {
      logger.error({}, (e as Error).message);
      process.exit(1);
    }
  }

  // One host, N projects. The host owns everything per-project (tracker, workspace, agent backend,
  // bridge socket, dev server, log tree) through its default factories — this process only supplies
  // the shared WORKFLOW.md and the logger.
  const host = new ProjectHost({ globalStore: store, logger });
  // Opens every `open: true` project (and runs the one-time legacy-project migration first).
  await host.start();
  await openProjectForCwd(host, store, logger);

  const portFlag = args.flags.get('port');
  const port = typeof portFlag === 'string' ? Number(portFlag) : (config.server?.port ?? undefined);
  if (typeof portFlag === 'string' && !(Number.isInteger(port) && port! >= 0 && port! <= 65535))
    logger.warn({ port: portFlag }, 'ignoring invalid --port (expected an integer 0–65535)');
  let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
  if (port !== undefined && Number.isInteger(port) && port >= 0 && port <= 65535) {
    dashboard = await startDashboard(buildDashboardHost(host, store), {
      port,
      host: config.server?.host ?? '127.0.0.1',
      onNonLoopback: (h) =>
        logger.warn(
          { host: h },
          'dashboard bound to a non-loopback host and has NO auth — exposed to the network',
        ),
    });
    const url = `http://${config.server?.host ?? '127.0.0.1'}:${dashboard.port}/`;
    logger.info({ port: dashboard.port }, `dashboard at ${url}`);
    if (args.flags.has('open')) openBrowser(url);
  } else if (args.flags.has('open')) {
    logger.warn({}, '--open ignored: the dashboard is not running (pass --port <n>)');
  }

  let stopping = false;
  const shutdown = async (): Promise<void> => {
    stopping = true;
    logger.info({}, 'shutting down');
    if (dashboard) await dashboard.close();
    // Graceful: stop taking new work and let in-flight runs settle (per project), then release the
    // per-project resources. `stop` deliberately leaves the registry's `open` flags alone so the
    // next boot restores exactly what was running.
    await host.stop({ mode: 'graceful', timeoutMs: 30_000 });
    store.stop();
    if (lock) await lock.release();
    process.exit(0);
  };
  // Second Ctrl-C escalates: abort the in-flight runs (each gets a warm-resume checkpoint) and go.
  const onSignal = (): void => {
    if (!stopping) {
      void shutdown();
      return;
    }
    logger.warn({}, 'second signal — aborting in-flight runs');
    void host.stop({ mode: 'abort' });
    process.exit(130);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  logger.info(
    { open_projects: host.openProjects().length },
    'project host started (Ctrl-C to stop)',
  );
  await new Promise(() => {}); // run forever
}

const HELP = `symphony ${VERSION} — agent-agnostic coding-agent orchestrator

Usage:
  symphony [--port <n>] [--json-logs]                 Run the orchestrator (all projects)
  symphony init [path] [--force]                      Write a starter WORKFLOW.md
  symphony ticket create "<title>" [--project <id>] [--desc <t>] [--state <s>] [--priority <n>]
  symphony factory run <spec.md> [--project <id>] [--auto-approve]
                                                      Build a specification, then exit
  symphony factory start <spec.md> | status | approve | pause | resume | cancel  [run-id]
                                                      The same, through a running symphony
  symphony update [--check] [--pm <mgr>] [--registry <url>]   Self-update to the latest npm release
  symphony --version

Options:
  --port <n>      Start the observability dashboard + JSON API on this port
  --open          Open the dashboard in your browser on startup (requires --port)
  --json-logs     Emit structured JSON logs instead of pretty logs
  --workflow <p>  Load THIS config file instead of the global one
  --project <id>  ticket create, factory: which registered project (default: the one you are in)
  --auto-approve  factory: build the plan without asking
  --check         update: only report whether a newer version exists (no install)
  --pm <mgr>      update: package manager to install with (npm|pnpm|bun|yarn; default: auto-detect)
  --registry <u>  update: npm registry to check (default: https://registry.npmjs.org)
  --version, -v   Print version
  --help, -h      Show this help

Config
  A bare \`symphony\` (from any directory) is GLOBAL multi-project mode: it reads
  ~/.symphony/WORKFLOW.md — the registry of every project plus your global defaults — and
  hosts all of them in one process. Each project may keep its own <repo>/WORKFLOW.md with
  per-project overrides + its prompt body; that layer is merged over the global one.
  \`--workflow <p>\` overrides everything and loads exactly that file.

  Migration: if the directory you run from still holds an old-style ./WORKFLOW.md (one with
  \`projects:\` / \`tracker.project_id\`), its projects are hoisted into ~/.symphony/WORKFLOW.md
  once, automatically. That file is never modified — it stays as the project's overrides layer.

  Raw tmux session logs go to \`<tmpdir>/symphony_logs\` by default, namespaced per project; set
  \`logs_root:\` in WORKFLOW.md (globally or per project) to relocate them — there is no CLI flag.

Quick start: \`symphony --port 4500\`, then "+ New project" in the dashboard. Starting inside a
registered project's repo opens that project automatically. Agent auth uses your local
\`claude\` login.
`;

async function main(argv: string[]): Promise<void> {
  const args = parseArgs(argv);
  if (args.flags.has('help') || args.flags.has('h') || args.positionals[0] === 'help') {
    process.stdout.write(HELP);
    return;
  }
  if (args.flags.has('version') || args.flags.has('v') || args.positionals[0] === 'version') {
    process.stdout.write(`symphony ${VERSION}\n`);
    return;
  }
  if (args.positionals[0] === 'update') {
    await runUpdate(PKG.name, VERSION, args);
    return;
  }
  if (args.positionals[0] === 'init') {
    await runInit(args);
    return;
  }
  if (args.positionals[0] === 'ticket' && args.positionals[1] === 'create') {
    await runTicketCreate(args);
    return;
  }
  if (args.positionals[0] === 'factory') {
    await runFactoryCommand(args);
    return;
  }
  await runOrchestrator(args);
}

function reportFatal(label: string, err: unknown): void {
  const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
  if (activeLogger) activeLogger.error({ label }, message);
  else process.stderr.write(`symphony: ${label}: ${message}\n`);
}

process.on('unhandledRejection', (reason) => {
  reportFatal('unhandledRejection', reason);
  process.exit(1);
});
process.on('uncaughtException', (err) => {
  reportFatal('uncaughtException', err);
  process.exit(1);
});

main(process.argv.slice(2)).catch((e) => {
  process.stderr.write(`symphony: ${(e as Error).message}\n`);
  process.exit(1);
});
