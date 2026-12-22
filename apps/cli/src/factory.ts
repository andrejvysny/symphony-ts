import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  FACTORY_ACTIVE_STATUSES,
  type FactoryAction,
  type FactoryDetail,
  type FactoryResult,
  type FactoryRun,
  type Orchestrator,
} from '@symphony/core';

/**
 * `symphony factory …` — a specification in, verified code out.
 *
 * `run` hosts the project itself and returns when the work is over, so it fits scripts and CI. The
 * other verbs talk to a running `symphony --port` over HTTP: that process is the only writer of the
 * store.
 */

export const FACTORY_USAGE = `usage:
  symphony factory run <spec.md> [--project <id>] [--auto-approve]
  symphony factory start <spec.md> [--project <id>] [--auto-approve] [--port <n>]
  symphony factory status|approve|pause|resume|cancel [run-id] [--project <id>] [--port <n>]
`;

export type Print = (line: string) => void;

export interface Spec {
  text: string;
  name: string;
}

export async function readSpec(file: string): Promise<Spec> {
  return { text: await readFile(path.resolve(file), 'utf8'), name: path.basename(file) };
}

export function renderPlan(run: FactoryRun): string {
  const plan = run.plan;
  if (!plan) return '(no plan yet)';
  const text = new Map(plan.requirements.map((r) => [r.id, r.text]));
  const lines = [plan.summary, '', `Tickets (${plan.tickets.length}):`];
  plan.tickets.forEach((t, i) => {
    const after = t.blockedBy.length > 0 ? `  (after ${t.blockedBy.join(', ')})` : '';
    lines.push(`  ${i + 1}. [${t.key}] ${t.title}${after}`);
    for (const a of t.acceptance) lines.push(`       - ${a}`);
  });
  if (plan.assumptions.length > 0)
    lines.push('', 'Assumptions to check:', ...plan.assumptions.map((a) => `  - ${a}`));
  if (plan.outOfScope.length > 0)
    lines.push(
      '',
      'Not planned:',
      ...plan.outOfScope.map((o) => `  - ${text.get(o.requirementId)} — ${o.reason}`),
    );
  return lines.join('\n');
}

/** The lines that say where a run stands. {@link followRun} prints each one when it changes. */
export function statusLines(d: FactoryDetail): string[] {
  const { run } = d;
  const lines = [`run ${run.runId}: ${run.paused ? 'paused' : run.status.replaceAll('_', ' ')}`];
  if (run.paused) lines.push(`  paused: ${run.paused.reason}`);
  for (const t of d.tickets) {
    const at = t.held ? `held — ${t.held}` : t.verified ? `${t.state}, verified` : t.state;
    const rework = t.reworkRounds > 0 ? ` (reworked ${t.reworkRounds}×)` : '';
    lines.push(`  ${t.identifier} ${t.title}: ${at}${rework}`);
  }
  for (const s of d.stages) {
    const ticket = d.tickets.find((t) => t.id === s.issueId);
    lines.push(
      s.kind === 'verify'
        ? `  verifying ${ticket?.identifier ?? 'a ticket'}`
        : s.kind === 'plan'
          ? '  reading the specification'
          : '  auditing the result against the specification',
    );
  }
  return lines;
}

export function outcome(d: FactoryDetail): string {
  const { run } = d;
  const lines: string[] = [];
  const audit = run.audits.at(-1);
  if (audit) lines.push(audit.summary);
  if (run.attention) lines.push(run.attention);
  if (run.error) lines.push(`error: ${run.error}`);
  if (run.deliveredBranch) lines.push(`delivered to branch ${run.deliveredBranch}`);
  lines.push(`cost: $${d.costUsd.toFixed(2)}`);
  return lines.join('\n');
}

export type FactoryPort = Pick<
  Orchestrator['factory'],
  'detail' | 'runsForDisplay' | 'start' | 'approve' | 'resume'
>;

export interface RunOptions {
  factory: FactoryPort;
  spec: Spec;
  autoApprove: boolean;
  /** Ask whether to build the plan; absent when there is nobody to ask. */
  confirm?: ((plan: string) => Promise<boolean>) | undefined;
  print: Print;
  pollMs?: number;
}

/**
 * Start (or, after an interruption, continue) the run for this specification and follow it to its
 * end. Resolves to the process exit code: 0 only for verified and complete.
 */
export async function runFactory(o: RunOptions): Promise<number> {
  const { factory, print } = o;
  const hash = createHash('sha256').update(o.spec.text).digest('hex');
  const active = (await factory.runsForDisplay()).find((r) =>
    FACTORY_ACTIVE_STATUSES.includes(r.status),
  );
  let result: FactoryResult;
  if (active && active.specHash === hash) {
    print(`continuing run ${active.runId}`);
    result = active.paused ? await factory.resume(active.runId) : { ok: true, run: active };
  } else {
    result = await factory.start({
      spec: o.spec.text,
      specName: o.spec.name,
      ...(o.autoApprove ? { autoApprove: true } : {}),
    });
  }
  if (!result.ok) {
    print(`symphony: ${result.error}`);
    return 1;
  }

  const { runId } = result.run;
  let shown = new Set<string>();
  let stuckPolls = 0;
  for (;;) {
    const d = await factory.detail(runId);
    if (!d) {
      print(`symphony: run ${runId} is gone`);
      return 1;
    }
    const lines = statusLines(d);
    for (const l of lines) if (!shown.has(l)) print(l);
    shown = new Set(lines);

    // More than one poll: a ticket between two states can look stuck for a moment.
    stuckPolls = d.stuck ? stuckPolls + 1 : 0;
    if (d.run.paused || stuckPolls > 2 || !FACTORY_ACTIVE_STATUSES.includes(d.run.status)) {
      print(outcome(d));
      return d.run.status === 'completed' ? 0 : 1;
    }
    if (d.run.status === 'awaiting_approval') {
      const plan = renderPlan(d.run);
      if (!o.autoApprove && !(o.confirm && (await o.confirm(plan)))) {
        print('not approved; run the same command again to continue with this plan');
        return 1;
      }
      const approved = await factory.approve(runId);
      if (!approved.ok) {
        print(`symphony: ${approved.error}`);
        return 1;
      }
    }
    await new Promise((r) => setTimeout(r, o.pollMs ?? 2_000));
  }
}

export async function askOnTerminal(plan: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`\n${plan}\n\nBuild this? [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

// ---- client of a running host ----

export type RemoteVerb = 'start' | 'status' | FactoryAction;
export const REMOTE_VERBS: readonly RemoteVerb[] = [
  'start',
  'status',
  'approve',
  'pause',
  'resume',
  'cancel',
];

export interface RemoteOptions {
  baseUrl: string;
  projectId: string;
  verb: RemoteVerb;
  /** Default: the newest run. */
  runId?: string | undefined;
  spec?: Spec | undefined;
  autoApprove: boolean;
  print: Print;
}

export async function remoteFactory(o: RemoteOptions): Promise<number> {
  const project = `${o.baseUrl}/api/v1/projects/${encodeURIComponent(o.projectId)}`;
  const call = async <T>(url: string, body?: unknown): Promise<T> => {
    let res: Response;
    try {
      res = await fetch(url, {
        method: body === undefined ? 'GET' : 'POST',
        ...(body === undefined
          ? {}
          : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
    } catch {
      throw new Error(
        `no symphony is listening at ${o.baseUrl} — start it with \`symphony --port\``,
      );
    }
    const json = (await res.json()) as { error?: string | { message?: string; code?: string } };
    if (!res.ok) {
      const e = json.error;
      throw new Error((typeof e === 'string' ? e : (e?.message ?? e?.code)) ?? res.statusText);
    }
    return json as T;
  };

  if (o.verb === 'start') {
    if (!o.spec) throw new Error(FACTORY_USAGE);
    await call(`${project}/open`, {});
    const { run } = await call<{ run: FactoryRun }>(`${project}/factory`, {
      spec: o.spec.text,
      spec_name: o.spec.name,
      ...(o.autoApprove ? { auto_approve: true } : {}),
    });
    o.print(`started run ${run.runId}`);
    return 0;
  }

  const runId =
    o.runId ?? (await call<{ runs: FactoryRun[] }>(`${project}/factory`)).runs[0]?.runId;
  if (runId === undefined) throw new Error(`project ${o.projectId} has no factory runs`);
  const url = `${project}/factory/${encodeURIComponent(runId)}`;
  if (o.verb !== 'status') await call(`${url}/${o.verb}`, {});
  const d = await call<FactoryDetail>(url);
  for (const l of statusLines(d)) o.print(l);
  if (d.run.status === 'awaiting_approval') o.print(`\n${renderPlan(d.run)}\n`);
  o.print(outcome(d));
  return 0;
}
