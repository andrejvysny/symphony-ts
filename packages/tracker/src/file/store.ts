import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { IssueActivity, IssueComment, LabelInfo, WorkflowStateInfo } from '../tracker.js';

/**
 * On-disk per-issue JSON store for the `file` tracker. One directory per project under
 * `<dataRoot>/projects/<projectKey>/`:
 *
 *   meta.json              { identifier, next_seq }  ← single source of truth for ids
 *   states.json            WorkflowStateInfo[]       (display: lane order + type/color)
 *   labels.json            LabelInfo[]
 *   issues/<ID>.json       StoredIssue
 *   issues/<ID>/comments.jsonl   IssueComment per line
 *   issues/<ID>/activity.jsonl   IssueActivity per line
 *   uploads/<uuid>/<file>  attachment bytes
 *
 * Concurrency: writes are atomic (temp-in-same-dir + rename) and read-modify-write ops are
 * serialized through a per-key in-process async mutex. In this app the orchestrator process is
 * the only writer (SDK tools in-process; CLI tools via the Unix-socket bridge), so a single
 * process-local mutex is sufficient — no cross-process file locking. Readers tolerate a missing
 * or corrupt single file (skip + warn) and a trailing partial jsonl line (drop it).
 */

const metaSchema = z.object({ identifier: z.string(), next_seq: z.number().int().nonnegative() });
export type StoreMeta = z.infer<typeof metaSchema>;

const workflowStateSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  position: z.number(),
  color: z.string().optional(),
});

const labelSchema = z.object({ id: z.string(), name: z.string() });

const blockerSchema = z.object({ id: z.string(), identifier: z.string(), state: z.string() });

const attachmentSchema = z.object({
  url: z.string(),
  title: z.string(),
  size: z.number().optional(),
  contentType: z.string().optional(),
});

const usageSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  cacheReadTokens: z.number().optional(),
  cacheCreationTokens: z.number().optional(),
  costUsd: z.number().optional(),
  updatedAt: z.string(),
});

// ---- durable dispatch-hold marker (see @symphony/shared Hold) ----
const holdSchema = z.object({
  kind: z.enum(['paused', 'blocked']),
  reason: z.string(),
  at: z.string(),
});

// ---- warm-resume checkpoint (see @symphony/shared ResumeCheckpoint) ----
const resumeSchema = z.object({
  sessionId: z.string(),
  continuations: z.number().int().nonnegative(),
});

// ---- plan-mode artifact (see @symphony/shared IssuePlan) ----
const planQuestionOptionSchema = z.object({
  label: z.string(),
  description: z.string().optional(),
});
const planQuestionSchema = z.object({
  id: z.string(),
  header: z.string(),
  question: z.string(),
  options: z.array(planQuestionOptionSchema).optional(),
  multiSelect: z.boolean(),
});
const planAskSchema = z.object({
  id: z.string(),
  at: z.string(),
  questions: z.array(planQuestionSchema),
  answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
  answeredAt: z.string().optional(),
});
const planTextAnchorSchema = z.object({
  exact: z.string(),
  prefix: z.string().optional(),
  suffix: z.string().optional(),
});
const planCommentSchema = z.object({
  id: z.string(),
  at: z.string(),
  anchor: planTextAnchorSchema,
  body: z.string(),
  resolved: z.boolean(),
  author: z.enum(['operator', 'agent']),
});
const planSchema = z.object({
  status: z.enum(['queued', 'planning', 'awaiting_input', 'ready', 'approved', 'failed']),
  markdown: z.string().optional(),
  editedByUser: z.boolean().optional(),
  sessionId: z.string().optional(),
  pendingAsk: planAskSchema.nullable().optional(),
  qa: z.array(planAskSchema),
  comments: z.array(planCommentSchema),
  revision: z.number(),
  /** Planning agent's complexity rating; applied on approval when the issue has none. */
  suggestedComplexity: z.enum(['simple', 'standard', 'complex']).optional(),
  error: z.string().optional(),
  errorCategory: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

// ---- factory (see @symphony/shared factory.ts) ----
const issueFactorySchema = z.object({
  runId: z.string(),
  key: z.string(),
  acceptance: z.array(z.string()),
  requirementIds: z.array(z.string()),
  specPath: z.string(),
});
const pipelineSchema = z.object({
  round: z.number().int().positive(),
  reworks: z.number().int().nonnegative(),
  records: z.array(
    z.object({
      step: z.string(),
      round: z.number().int().positive(),
      status: z.enum(['passed', 'failed', 'error', 'skipped']),
      report: z.string(),
      startedAt: z.string(),
      endedAt: z.string(),
      costUsd: z.number().optional(),
    }),
  ),
  failures: z.number().int().nonnegative(),
  findings: z.string().optional(),
  passed: z.boolean().optional(),
  since: z.string().optional(),
  base: z.string().nullable().optional(),
  costUsd: z.number().nonnegative(),
  mergedAt: z.string().optional(),
  covers: z.array(z.string()).optional(),
  releasedAt: z.string().optional(),
});
const factoryRunSchema = z.object({
  runId: z.string(),
  status: z.enum([
    'planning',
    'awaiting_approval',
    'materializing',
    'running',
    'auditing',
    'completed',
    'needs_attention',
    'failed',
    'cancelled',
  ]),
  specName: z.string(),
  specHash: z.string(),
  specPath: z.string(),
  autoApprove: z.boolean(),
  plan: z
    .object({
      summary: z.string(),
      requirements: z.array(z.object({ id: z.string(), text: z.string() })),
      outOfScope: z.array(z.object({ requirementId: z.string(), reason: z.string() })),
      assumptions: z.array(z.string()),
      tickets: z.array(
        z.object({
          key: z.string(),
          title: z.string(),
          description: z.string(),
          acceptance: z.array(z.string()),
          requirementIds: z.array(z.string()),
          blockedBy: z.array(z.string()),
          complexity: z.enum(['simple', 'standard', 'complex']),
        }),
      ),
    })
    .optional(),
  materialized: z.array(z.string()),
  gapRounds: z.number().int().nonnegative(),
  audits: z.array(
    z.object({
      round: z.number(),
      at: z.string(),
      gatePassed: z.boolean().nullable(),
      requirements: z.array(
        z.object({
          requirementId: z.string(),
          status: z.enum(['met', 'partial', 'unmet']),
          evidence: z.string(),
        }),
      ),
      summary: z.string(),
    }),
  ),
  paused: z.object({ reason: z.string(), at: z.string() }).optional(),
  attention: z.string().optional(),
  stageFailures: z.number().int().nonnegative(),
  usage: usageSchema.optional(),
  deliveredBranch: z.string().optional(),
  error: z.string().optional(),
  errorCategory: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type StoredFactoryRun = z.infer<typeof factoryRunSchema>;

const storedIssueSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  priority: z.number().nullable(),
  /** Sequence dispatch sort key (lower = earlier); absent when unranked. */
  rank: z.number().optional(),
  type: z.string().optional(),
  state: z.string(),
  branchName: z.string().nullable(),
  url: z.string().nullable(),
  labels: z.array(z.string()),
  blockedBy: z.array(blockerSchema),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  attachments: z.array(attachmentSchema).optional(),
  /** Per-task agent overrides (fall back to global agent config when absent). */
  model: z.string().optional(),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  /** Per-task complexity rating selecting the agent profile (absent → `agent.default_profile`). */
  complexity: z.enum(['simple', 'standard', 'complex']).optional(),
  /** Cumulative token/cost usage accrued by the agent on this task (absent when none). */
  usage: usageSchema.optional(),
  /** Plan-mode artifact (generated plan + Q&A + comments); absent until a plan run starts. */
  plan: planSchema.optional(),
  /** Durable dispatch-hold marker (operator terminate+hold / auto-block); absent when not held. */
  held: holdSchema.optional(),
  /** Warm-resume checkpoint for an interrupted mid-flight task; absent when none parked. */
  resume: resumeSchema.optional(),
  /** Factory metadata; absent on tickets not created by a factory run. */
  factory: issueFactorySchema.optional(),
  /** Checks and reviews (see @symphony/shared pipeline.ts); absent until the pipeline starts. */
  pipeline: pipelineSchema.optional(),
});
export type StoredIssue = z.infer<typeof storedIssueSchema>;

// ---- sequence ordering run artifact (see @symphony/shared OrderRun) ----
const orderTicketRefSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
});
const orderProposalSchema = z.object({
  order: z.array(z.string()),
  tickets: z.array(
    z.object({ id: z.string(), blockedBy: z.array(z.string()), rationale: z.string() }),
  ),
  summary: z.string(),
  editedByUser: z.boolean().optional(),
});
const orderRunSchema = z.object({
  runId: z.string(),
  status: z.enum(['queued', 'ordering', 'awaiting_input', 'ready', 'approved', 'failed']),
  selected: z.array(orderTicketRefSchema),
  customInstructions: z.string().optional(),
  proposal: orderProposalSchema.optional(),
  sessionId: z.string().optional(),
  pendingAsk: planAskSchema.nullable().optional(),
  qa: z.array(planAskSchema),
  revision: z.number(),
  released: z.boolean().optional(),
  error: z.string().optional(),
  errorCategory: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type StoredOrderRun = z.infer<typeof orderRunSchema>;

const commentSchema = z.object({ at: z.string(), body: z.string() });
const activitySchema = z.object({
  at: z.string(),
  field: z.string().nullable(),
  verb: z.string(),
  oldValue: z.string().nullable(),
  newValue: z.string().nullable(),
});

export interface FileStoreSeed {
  identifier: string;
  states: WorkflowStateInfo[];
  labels?: LabelInfo[];
}

export interface FileStoreOptions {
  dataRoot: string;
  projectKey: string;
  seed: FileStoreSeed;
  /** Called when a single file is missing/corrupt and skipped (non-fatal). */
  onWarn?: (msg: string) => void;
}

/** A project key must be one safe path segment (no separators, no traversal). */
const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isErrno(e: unknown, code: string): boolean {
  return typeof e === 'object' && e !== null && (e as NodeJS.ErrnoException).code === code;
}

const noop = (): void => {};

/**
 * Process-wide per-file async mutex. Keyed by absolute file path so multiple FileStore instances
 * over the same files in one process — e.g. the orchestrator's tracker and the SDK MCP executors'
 * tracker — still serialize their read-modify-write ops. (Cross-process CLI agents funnel through
 * the orchestrator's Unix-socket bridge, so they end up in this same process too.)
 */
const fileLocks = new Map<string, Promise<unknown>>();
function withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = fileLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(noop, noop);
  fileLocks.set(key, tail);
  void tail.then(() => {
    if (fileLocks.get(key) === tail) fileLocks.delete(key);
  });
  return run;
}

/** Write `contents` to `file` atomically (temp file in the same dir, then rename). */
async function writeFileAtomic(file: string, contents: string): Promise<void> {
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`,
  );
  await fs.writeFile(tmp, contents, 'utf8');
  try {
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}

export class FileStore {
  readonly projectKey: string;
  readonly projectDir: string;
  private readonly issuesDir: string;
  private readonly uploadsDir: string;
  private readonly ordersDir: string;
  private readonly factoryDir: string;
  private readonly metaFile: string;
  private readonly statesFile: string;
  private readonly labelsFile: string;
  private readonly seed: FileStoreSeed;
  private readonly warn: (msg: string) => void;
  private ensured?: Promise<void>;

  constructor(opts: FileStoreOptions) {
    if (!SAFE_KEY.test(opts.projectKey) || opts.projectKey.includes('..'))
      throw new Error(`unsafe project key: ${opts.projectKey}`);
    this.projectKey = opts.projectKey;
    this.projectDir = path.join(opts.dataRoot, 'projects', opts.projectKey);
    this.issuesDir = path.join(this.projectDir, 'issues');
    this.uploadsDir = path.join(this.projectDir, 'uploads');
    this.ordersDir = path.join(this.projectDir, 'orders');
    this.factoryDir = path.join(this.projectDir, 'factory');
    this.metaFile = path.join(this.projectDir, 'meta.json');
    this.statesFile = path.join(this.projectDir, 'states.json');
    this.labelsFile = path.join(this.projectDir, 'labels.json');
    this.seed = opts.seed;
    this.warn = opts.onWarn ?? noop;
  }

  private issueFile(id: string): string {
    return path.join(this.issuesDir, `${id}.json`);
  }
  private issueSubdir(id: string): string {
    return path.join(this.issuesDir, id);
  }

  /** Create the project dirs + seed meta/states/labels if absent (idempotent, cached). */
  ensureProject(): Promise<void> {
    return (this.ensured ??= this.doEnsure());
  }

  private async doEnsure(): Promise<void> {
    await fs.mkdir(this.issuesDir, { recursive: true });
    await fs.mkdir(this.uploadsDir, { recursive: true });
    await this.ensureMeta();
    await this.writeIfAbsent(this.statesFile, JSON.stringify(this.seed.states, null, 2));
    await this.writeIfAbsent(this.labelsFile, JSON.stringify(this.seed.labels ?? [], null, 2));
    await this.ensureSeedStates();
  }

  /**
   * Ensure meta.json exists and is valid. A fresh project seeds `{ identifier, next_seq: 1 }`. If
   * meta.json is MISSING or CORRUPT while issue files already exist (deleted/corrupted out from under
   * a populated project), recover instead of resetting ids to 1 — a reset would reissue existing ids
   * and let a later create overwrite a live ticket. Recovery scans `issues/<ID>.json` for the max
   * trailing `-<seq>` and the shared id prefix. Runs under the meta lock; the atomic write makes
   * concurrent recovery converge (the recovered values are deterministic from the files on disk).
   */
  private async ensureMeta(): Promise<void> {
    await withFileLock(this.metaFile, async () => {
      if (await this.readJson(this.metaFile, metaSchema)) return; // valid → leave untouched
      const recovered = await this.recoverMeta();
      await writeFileAtomic(this.metaFile, JSON.stringify(recovered, null, 2));
    });
  }

  /** Reconstruct meta from existing issue filenames (max trailing `-<seq>` + their shared prefix). */
  private async recoverMeta(): Promise<StoreMeta> {
    let names: string[] = [];
    try {
      names = await fs.readdir(this.issuesDir);
    } catch (e) {
      if (!isErrno(e, 'ENOENT')) throw e;
    }
    let maxSeq = 0;
    const prefixes = new Set<string>();
    for (const name of names) {
      // `<prefix>-<seq>.json`; `<prefix>` may itself contain hyphens (greedy), `<seq>` is digits.
      const m = /^(.+)-(\d+)\.json$/.exec(name);
      if (!m) continue;
      prefixes.add(m[1]!);
      const seq = Number(m[2]);
      if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq;
    }
    if (prefixes.size > 1) {
      throw new Error(
        `file store: cannot recover meta.json for project ${this.projectKey} — conflicting issue id prefixes: ${[...prefixes].sort().join(', ')}`,
      );
    }
    const identifier = prefixes.size === 1 ? [...prefixes][0]! : this.seed.identifier;
    if (maxSeq > 0)
      this.warn(`file store: recovered meta.json for ${this.projectKey} (next_seq=${maxSeq + 1})`);
    return { identifier, next_seq: maxSeq + 1 };
  }

  /**
   * Additively reconcile states.json with the seeded state set so a newly-added lane (e.g. Backlog)
   * appears in already-created projects too. Preserves every existing entry, its data, and order;
   * inserts each missing seed state at its seed-order position (Backlog at index 0 → leftmost);
   * never removes operator-added states. Reassigns `position` to the array index. Idempotent — a
   * no-op once nothing is missing.
   */
  private async ensureSeedStates(): Promise<void> {
    const seed = this.seed.states;
    if (seed.length === 0) return;
    await withFileLock(this.statesFile, async () => {
      const existing = (await this.readJson(this.statesFile, z.array(workflowStateSchema))) ?? [];
      const have = new Set(existing.map((s) => s.name));
      const missing = seed.filter((s) => !have.has(s.name));
      if (missing.length === 0) return;
      const seedIdx = (name: string): number => seed.findIndex((s) => s.name === name);
      const result: WorkflowStateInfo[] = existing.map((s) => ({
        id: s.id,
        name: s.name,
        type: s.type,
        position: s.position,
        ...(s.color !== undefined ? { color: s.color } : {}),
      }));
      // Insert each missing seed state before the first existing state that follows it in seed order
      // (so Backlog, seed index 0, lands leftmost); append when no later seed-known state is present.
      for (const ms of missing) {
        const msIdx = seedIdx(ms.name);
        const at = result.findIndex((r) => {
          const ri = seedIdx(r.name);
          return ri !== -1 && ri > msIdx;
        });
        if (at === -1) result.push(ms);
        else result.splice(at, 0, ms);
      }
      const reindexed = result.map((s, i) => ({ ...s, position: i }));
      await writeFileAtomic(this.statesFile, JSON.stringify(reindexed, null, 2));
    });
  }

  /** Atomic create-if-absent via the `wx` flag (never clobbers operator/seed edits). */
  private async writeIfAbsent(file: string, contents: string): Promise<void> {
    try {
      await fs.writeFile(file, contents, { encoding: 'utf8', flag: 'wx' });
    } catch (e) {
      if (!isErrno(e, 'EEXIST')) throw e;
    }
  }

  private async readJson<T>(file: string, schema: z.ZodType<T>): Promise<T | null> {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (e) {
      if (isErrno(e, 'ENOENT')) return null;
      throw e;
    }
    try {
      return schema.parse(JSON.parse(raw));
    } catch {
      this.warn(`file store: ignoring corrupt ${file}`);
      return null;
    }
  }

  private async readJsonl<T>(file: string, schema: z.ZodType<T>): Promise<T[]> {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (e) {
      if (isErrno(e, 'ENOENT')) return [];
      throw e;
    }
    const out: T[] = [];
    for (const line of raw.split('\n')) {
      const s = line.trim();
      if (s.length === 0) continue;
      try {
        out.push(schema.parse(JSON.parse(s)));
      } catch {
        // drop a corrupt / trailing-partial line
      }
    }
    return out;
  }

  // ---- meta / counter ----

  async readMeta(): Promise<StoreMeta> {
    await this.ensureProject();
    const meta = await this.readJson(this.metaFile, metaSchema);
    if (!meta)
      throw new Error(`file store: meta.json missing or corrupt for project ${this.projectKey}`);
    return meta;
  }

  /**
   * Reserve the next issue id — the identifier prefix + sequence number, read-increment-write under
   * the meta lock. meta.json is the single source of truth for both (front-matter only seeds it).
   */
  async reserveId(): Promise<{ identifier: string; seq: number }> {
    await this.ensureProject();
    return withFileLock(this.metaFile, async () => {
      const meta = await this.readJson(this.metaFile, metaSchema);
      if (!meta)
        throw new Error(`file store: meta.json missing or corrupt for project ${this.projectKey}`);
      await writeFileAtomic(
        this.metaFile,
        JSON.stringify({ ...meta, next_seq: meta.next_seq + 1 }, null, 2),
      );
      return { identifier: meta.identifier, seq: meta.next_seq };
    });
  }

  // ---- issues ----

  async readIssue(id: string): Promise<StoredIssue | null> {
    await this.ensureProject();
    return this.readJson(this.issueFile(id), storedIssueSchema);
  }

  async listIssues(): Promise<StoredIssue[]> {
    await this.ensureProject();
    let names: string[];
    try {
      names = await fs.readdir(this.issuesDir);
    } catch (e) {
      if (isErrno(e, 'ENOENT')) return [];
      throw e;
    }
    const out: StoredIssue[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const issue = await this.readJson(path.join(this.issuesDir, name), storedIssueSchema);
      if (issue) out.push(issue);
    }
    return out;
  }

  /** Write a brand-new issue. Its id is unique (minted from reserveId) so no lock is needed. */
  async putNewIssue(issue: StoredIssue): Promise<void> {
    await this.ensureProject();
    const file = this.issueFile(issue.id);
    // Defense-in-depth: meta is the id source of truth, but never clobber an existing issue file
    // (e.g. a recovered or hand-edited store) — overwriting would silently destroy a live ticket.
    if (
      await fs.access(file).then(
        () => true,
        () => false,
      )
    )
      throw new Error(`file store: refusing to overwrite existing issue ${issue.id}`);
    await writeFileAtomic(file, JSON.stringify(issue, null, 2));
  }

  /** Read-modify-write one issue under its file lock. Throws if the issue does not exist. */
  async mutateIssue(id: string, fn: (issue: StoredIssue) => StoredIssue): Promise<StoredIssue> {
    await this.ensureProject();
    return withFileLock(this.issueFile(id), async () => {
      const issue = await this.readJson(this.issueFile(id), storedIssueSchema);
      if (!issue) throw new Error(`issue ${id} not found`);
      const next = fn(issue);
      await writeFileAtomic(this.issueFile(id), JSON.stringify(next, null, 2));
      return next;
    });
  }

  /**
   * Permanently delete an issue: its `<ID>.json` and the `<ID>/` subdir (comments + activity).
   * Throws if the issue file does not exist. Taken under the issue's file lock so a concurrent
   * mutate/read can't interleave.
   */
  async deleteIssue(id: string): Promise<void> {
    await this.ensureProject();
    await withFileLock(this.issueFile(id), async () => {
      try {
        await fs.rm(this.issueFile(id));
      } catch (e) {
        if (isErrno(e, 'ENOENT')) throw new Error(`issue ${id} not found`);
        throw e;
      }
      await fs.rm(this.issueSubdir(id), { recursive: true, force: true });
    });
  }

  // ---- sequence ordering runs (orders/<runId>.json) ----

  private orderFile(runId: string): string {
    if (!SAFE_KEY.test(runId) || runId.includes('..'))
      throw new Error(`unsafe order run id: ${runId}`);
    return path.join(this.ordersDir, `${runId}.json`);
  }

  async readOrder(runId: string): Promise<StoredOrderRun | null> {
    await this.ensureProject();
    return this.readJson(this.orderFile(runId), orderRunSchema);
  }

  /**
   * Create-or-update one order run under its file lock. `fn` receives the current run (or undefined
   * on first write) and returns the next — mirrors {@link FileStore.mutateIssue}'s read-modify-write,
   * but tolerates a not-yet-existing run (the orchestrator creates it on `startOrder`).
   */
  async writeOrder(
    runId: string,
    fn: (prev: StoredOrderRun | undefined) => StoredOrderRun,
  ): Promise<StoredOrderRun> {
    await this.ensureProject();
    const file = this.orderFile(runId);
    await fs.mkdir(this.ordersDir, { recursive: true });
    return withFileLock(file, async () => {
      const prev = await this.readJson(file, orderRunSchema);
      const next = fn(prev ?? undefined);
      await writeFileAtomic(file, JSON.stringify(next, null, 2));
      return next;
    });
  }

  async listOrders(): Promise<StoredOrderRun[]> {
    await this.ensureProject();
    let names: string[];
    try {
      names = await fs.readdir(this.ordersDir);
    } catch (e) {
      if (isErrno(e, 'ENOENT')) return [];
      throw e;
    }
    const out: StoredOrderRun[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const run = await this.readJson(path.join(this.ordersDir, name), orderRunSchema);
      if (run) out.push(run);
    }
    return out;
  }

  // ---- factory runs (factory/<runId>/{run.json,spec.md}) ----

  private factoryFile(runId: string, name: 'run.json' | 'spec.md'): string {
    if (!SAFE_KEY.test(runId) || runId.includes('..'))
      throw new Error(`unsafe factory run id: ${runId}`);
    return path.join(this.factoryDir, runId, name);
  }

  async readFactory(runId: string): Promise<StoredFactoryRun | null> {
    await this.ensureProject();
    return this.readJson(this.factoryFile(runId, 'run.json'), factoryRunSchema);
  }

  async writeFactory(
    runId: string,
    fn: (prev: StoredFactoryRun | undefined) => StoredFactoryRun,
  ): Promise<StoredFactoryRun> {
    await this.ensureProject();
    const file = this.factoryFile(runId, 'run.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    return withFileLock(file, async () => {
      const next = fn((await this.readJson(file, factoryRunSchema)) ?? undefined);
      await writeFileAtomic(file, JSON.stringify(next, null, 2));
      return next;
    });
  }

  async listFactories(): Promise<StoredFactoryRun[]> {
    await this.ensureProject();
    let names: string[];
    try {
      names = await fs.readdir(this.factoryDir);
    } catch (e) {
      if (isErrno(e, 'ENOENT')) return [];
      throw e;
    }
    const runs = await Promise.all(
      names.filter((n) => SAFE_KEY.test(n)).map((n) => this.readFactory(n)),
    );
    return runs.filter((r): r is StoredFactoryRun => r !== null);
  }

  async writeFactorySpec(runId: string, spec: string): Promise<string> {
    await this.ensureProject();
    const file = this.factoryFile(runId, 'spec.md');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, spec);
    return file;
  }

  async readFactorySpec(runId: string): Promise<string | null> {
    try {
      return await fs.readFile(this.factoryFile(runId, 'spec.md'), 'utf8');
    } catch (e) {
      if (isErrno(e, 'ENOENT')) return null;
      throw e;
    }
  }

  // ---- states / labels ----

  async readStates(): Promise<WorkflowStateInfo[]> {
    await this.ensureProject();
    const parsed = (await this.readJson(this.statesFile, z.array(workflowStateSchema))) ?? [];
    // zod `.optional()` widens color to `string | undefined`; spread it only when present so the
    // result satisfies WorkflowStateInfo under exactOptionalPropertyTypes.
    return parsed.map((s) => ({
      id: s.id,
      name: s.name,
      type: s.type,
      position: s.position,
      ...(s.color !== undefined ? { color: s.color } : {}),
    }));
  }

  async readLabels(): Promise<LabelInfo[]> {
    await this.ensureProject();
    return (await this.readJson(this.labelsFile, z.array(labelSchema))) ?? [];
  }

  // ---- comments / activity ----

  async appendComment(id: string, comment: IssueComment): Promise<void> {
    await this.ensureProject();
    await fs.mkdir(this.issueSubdir(id), { recursive: true });
    await fs.appendFile(
      path.join(this.issueSubdir(id), 'comments.jsonl'),
      `${JSON.stringify(comment)}\n`,
      'utf8',
    );
  }

  async readComments(id: string): Promise<IssueComment[]> {
    await this.ensureProject();
    return this.readJsonl(path.join(this.issueSubdir(id), 'comments.jsonl'), commentSchema);
  }

  async appendActivity(id: string, activity: IssueActivity): Promise<void> {
    await this.ensureProject();
    await fs.mkdir(this.issueSubdir(id), { recursive: true });
    await fs.appendFile(
      path.join(this.issueSubdir(id), 'activity.jsonl'),
      `${JSON.stringify(activity)}\n`,
      'utf8',
    );
  }

  async readActivity(id: string): Promise<IssueActivity[]> {
    await this.ensureProject();
    return this.readJsonl(path.join(this.issueSubdir(id), 'activity.jsonl'), activitySchema);
  }

  // ---- uploads ----

  /** Write attachment bytes; returns the dashboard-served asset URL. */
  async writeUpload(filename: string, data: Buffer): Promise<string> {
    await this.ensureProject();
    const uid = randomUUID();
    const dir = path.join(this.uploadsDir, uid);
    await fs.mkdir(dir, { recursive: true });
    const safeName = path.basename(filename) || 'file';
    await fs.writeFile(path.join(dir, safeName), data);
    return `/api/v1/uploads/${encodeURIComponent(this.projectKey)}/${uid}/${encodeURIComponent(safeName)}`;
  }
}

/**
 * Map a dashboard-served upload URL (`/api/v1/uploads/<projectKey>/<uuid>/<file>`) back to the
 * absolute on-disk path under `<dataRoot>/projects/<projectKey>/uploads/<uuid>/<file>`. Returns null
 * for non-upload URLs or any path that escapes the uploads dir (traversal guard). The inverse of
 * {@link FileStore.writeUpload}; used to hand agents a readable local path for pasted screenshots.
 */
export function uploadUrlToDiskPath(dataRoot: string, assetUrl: string): string | null {
  const m = /^\/api\/v1\/uploads\/([^/]+)\/(.+)$/.exec(assetUrl);
  if (!m) return null;
  const projectKey = decodeURIComponent(m[1]!);
  const rest = m[2]!
    .split('/')
    .map((s) => decodeURIComponent(s))
    .join('/');
  if (projectKey.includes('/') || projectKey.includes('\\') || projectKey.includes('..'))
    return null;
  const base = path.join(dataRoot, 'projects', projectKey, 'uploads');
  const abs = path.resolve(base, rest);
  const rel = path.relative(base, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

/** List the project keys that have a directory under `<dataRoot>/projects/`. */
export async function listProjectKeys(dataRoot: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(path.join(dataRoot, 'projects'), { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (e) {
    if (isErrno(e, 'ENOENT')) return [];
    throw e;
  }
}

/** Scaffold (create + seed) a project directory. Idempotent. */
export async function scaffoldProject(opts: FileStoreOptions): Promise<void> {
  await new FileStore(opts).ensureProject();
}
