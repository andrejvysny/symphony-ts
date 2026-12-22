import type { AgentPhase, PipelineAgentInfo } from '@symphony/shared';
import type { SymphonyConfig } from '../config/resolve.js';

/** A specialised agent the pipeline can run. */
interface AgentSpec {
  id: string;
  name: string;
  /** One line for the operator: what it does and when it is worth its cost. */
  description: string;
  phase: AgentPhase;
  defaultEnabled: boolean;
  optional: boolean;
  /**
   * It has to run the software, so it gets the workspace to itself. Without this an agent is held
   * read-only and reviews alongside the others.
   */
  runsCode: boolean;
  /** What it looks for (review and release agents; the others have prompts of their own). */
  focus?: string;
}

const spec = (s: AgentSpec): AgentSpec => s;

/** Built-in agents, in the order findings take precedence when two reviewers disagree. */
export const BUILTIN_AGENTS: readonly AgentSpec[] = [
  spec({
    id: 'planner',
    name: 'Planner',
    description: 'Splits a specification into tickets with acceptance criteria.',
    phase: 'factory',
    defaultEnabled: true,
    optional: false,
    runsCode: false,
  }),
  spec({
    id: 'implementer',
    name: 'Implementer',
    description: 'Writes the code and its tests, and fixes what the reviewers find.',
    phase: 'build',
    defaultEnabled: true,
    optional: false,
    runsCode: true,
  }),
  spec({
    id: 'merge_conflict',
    name: 'Merge conflicts',
    description: 'Resolves conflicts with work merged meanwhile. Runs only when there is one.',
    phase: 'build',
    defaultEnabled: true,
    optional: true,
    runsCode: true,
  }),
  spec({
    id: 'verifier',
    name: 'Acceptance',
    description: 'Runs the software and checks every acceptance criterion against evidence.',
    phase: 'review',
    defaultEnabled: true,
    optional: true,
    runsCode: true,
  }),
  spec({
    id: 'security',
    name: 'Security',
    description: 'Looks for vulnerabilities, leaked secrets and risky dependencies in the change.',
    phase: 'review',
    defaultEnabled: false,
    optional: true,
    runsCode: false,
    focus: `Look for vulnerabilities this change introduces or exposes: injection, broken authentication or authorization, unsafe deserialization, path traversal, SSRF, secrets in code or logs, weak cryptography, missing validation at trust boundaries, and new dependencies that are unmaintained, typosquatted or known to be vulnerable.
Block only on something you can describe as an attack: who does what, and what they gain. A hardening idea without one is advisory.`,
  }),
  spec({
    id: 'qa',
    name: 'QA',
    description: 'Uses the running application like a person would. Best with a preview command.',
    phase: 'review',
    defaultEnabled: false,
    optional: true,
    runsCode: true,
    focus: `Use the running software the way its users will. Derive scenarios from the ticket: the main path, then empty, invalid and extreme input, repeated and interrupted actions, and the existing features next to the change. For a web interface drive a real browser if one is available here (for example Playwright); otherwise use HTTP requests, or the command line for a command-line tool.
Block on wrong behaviour you reproduced, and give the exact steps, the expected result and the actual result.`,
  }),
  spec({
    id: 'reviewer',
    name: 'Code review',
    description:
      'Reads the change for bugs, weakened tests and code that will be hard to maintain.',
    phase: 'review',
    defaultEnabled: true,
    optional: true,
    runsCode: false,
    focus: `Look for logic errors, unhandled failures, races, broken callers of changed code, tests that were removed, weakened or cannot fail, and behaviour the ticket did not ask for. Then judge maintainability: duplicated logic that exists elsewhere in the repository, needless complexity, and departures from the conventions of the surrounding code.
Block on defects a user or the next developer would hit. Preferences and nice-to-haves are advisory.`,
  }),
  spec({
    id: 'compliance',
    name: 'Compliance',
    description: "Checks the change against the repository's own rules and your instructions.",
    phase: 'review',
    defaultEnabled: false,
    optional: true,
    runsCode: false,
    focus: `Check the change against the rules this repository sets for itself: CLAUDE.md, CONTRIBUTING, SECURITY, licence and policy documents, and any instructions from the operator below. Quote the rule for each violation and block only on rules that are actually written down.`,
  }),
  spec({
    id: 'accessibility',
    name: 'Accessibility',
    description: 'Checks changed user interfaces against WCAG 2.2 AA. For projects with a UI.',
    phase: 'review',
    defaultEnabled: false,
    optional: true,
    runsCode: true,
    focus: `Check every user interface this change touches against WCAG 2.2 AA: keyboard operation, focus order and visibility, names and roles for assistive technology, contrast in every theme, target size, zoom and reflow, and reduced motion. Use an automated checker when one is available, and do not stop at what it finds.
Block on failures of A and AA criteria in changed UI, naming the criterion. If the change touches no user interface, say so and report nothing.`,
  }),
  spec({
    id: 'merge_review',
    name: 'Post-merge review',
    description: 'Judges the merged result: do the changes still work together? Blocks the deploy.',
    phase: 'release',
    defaultEnabled: false,
    optional: true,
    runsCode: true,
    focus: `The changes below passed review one by one and are now merged. Judge the combined result: features that interfere with each other, duplicated or contradicting logic from separate tickets, regressions in existing behaviour, and security or accessibility problems that only the combination has. Exercise the parts that meet.
Block when the merged code should not be deployed.`,
  }),
  spec({
    id: 'incident',
    name: 'Incident',
    description: 'Diagnoses a failed deploy, smoke test or post-merge check and files a ticket.',
    phase: 'release',
    defaultEnabled: true,
    optional: true,
    runsCode: true,
    focus: `Something failed after the merge; the output is below. Find the root cause: reproduce it when that is possible without touching any deployed system, and trace it to the change responsible. Report one blocking finding whose title states the cause and whose detail gives the evidence, the affected files and the fix you recommend. Another agent will work from it alone.
Do not deploy, roll back or change anything outside this checkout.`,
  }),
  spec({
    id: 'release_notes',
    name: 'Release notes',
    description: 'Writes a short user-facing note for every merged change.',
    phase: 'release',
    defaultEnabled: false,
    optional: true,
    runsCode: false,
    focus: `Write release notes for the merged change as the summary: what users can do now, what behaves differently, and anything they must do to upgrade. A few plain sentences or bullets, no implementation detail, nothing the code does not actually do. Report no findings.`,
  }),
  spec({
    id: 'auditor',
    name: 'Auditor',
    description: 'Judges a finished factory run against the whole specification.',
    phase: 'factory',
    defaultEnabled: true,
    optional: true,
    runsCode: true,
  }),
];

const BUILTIN = new Map(BUILTIN_AGENTS.map((a) => [a.id, a]));

export function isBuiltinAgent(id: string): boolean {
  return BUILTIN.has(id);
}

/** An agent with the operator's settings applied. */
export interface PipelineAgent extends AgentSpec {
  enabled: boolean;
  custom: boolean;
  model?: string;
  effort?: SymphonyConfig['pipeline']['effort'];
  instructions?: string;
}

/** Every agent, built-in and custom, as configured. */
export function pipelineAgents(config: SymphonyConfig): PipelineAgent[] {
  const { agents } = config.pipeline;
  const custom = Object.keys(agents)
    .filter((id) => !BUILTIN.has(id))
    .map((id) =>
      spec({
        id,
        name: agents[id]!.name ?? id,
        description: 'Your own reviewer.',
        phase: 'review',
        defaultEnabled: true,
        optional: true,
        runsCode: agents[id]!.runs_code ?? false,
        focus: 'Review the change for what the operator asks below, and for nothing else.',
      }),
    );
  return [...BUILTIN_AGENTS, ...custom].map((s) => {
    const o = agents[s.id];
    return {
      ...s,
      custom: !BUILTIN.has(s.id),
      enabled: s.optional ? (o?.enabled ?? s.defaultEnabled) : true,
      ...(o?.model !== undefined ? { model: o.model } : {}),
      ...(o?.effort !== undefined ? { effort: o.effort } : {}),
      ...(o?.instructions !== undefined ? { instructions: o.instructions } : {}),
    };
  });
}

/** The agent `id` if it is switched on. */
export function enabledAgent(config: SymphonyConfig, id: string): PipelineAgent | undefined {
  return pipelineAgents(config).find((a) => a.id === id && a.enabled);
}

export function agentInfo(a: PipelineAgent): PipelineAgentInfo {
  return {
    id: a.id,
    name: a.name,
    description: a.description,
    phase: a.phase,
    enabled: a.enabled,
    optional: a.optional,
    custom: a.custom,
    model: a.model ?? null,
    effort: a.effort ?? null,
    instructions: a.instructions ?? null,
  };
}
