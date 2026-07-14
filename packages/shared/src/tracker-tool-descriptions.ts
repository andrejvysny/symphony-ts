/**
 * Single source of truth for the agent-facing semantic tracker tool descriptions.
 *
 * Consumed by BOTH tool surfaces — `@symphony/tracker` (file-semantic executors + stdio bridge
 * server) and `@symphony/agent-backends` (in-process SDK MCP server) — which deliberately do not
 * depend on each other. Keeping the strings here removes the previous verbatim duplication.
 *
 * Authoring note: each description states WHEN to call the tool, not only what it does — current
 * Claude models trigger tools measurably better from explicit call conditions in the description.
 */

export const TRACKER_GET_TASK_DESCRIPTION =
  'Read the full current state of one issue by id: its title, description, current workflow ' +
  'status, and existing comments. Call it once when you start work on an issue and again whenever ' +
  'you resume after an interruption — always before any update, so you act on the live state. It ' +
  'only reads — it does not modify the issue, and it does not return other issues or attachments.';

export const TRACKER_UPDATE_STATUS_DESCRIPTION =
  "Set one issue's workflow status by id. Call it right after your first read when the status is " +
  'not the working state, and once more when your verified work is committed and you park the ' +
  'issue for review. Skip it when the status already matches the target. It does not post a ' +
  'comment or change the description.';

export const TRACKER_ADD_COMMENT_DESCRIPTION =
  'Post one comment to an issue by id. Call it twice in a normal run: once with your short plan ' +
  'right after reading the issue, and once with your evidence-backed summary before parking the ' +
  'issue for review — what changed, the exact verification commands you ran with their results, ' +
  'and the commit SHA. It does not change the status.';

/**
 * Returned as the `tracker_escalate` success payload. The system prompt is fixed for the duration
 * of one SDK query, so most single-query runs would otherwise never see the full verification
 * contract after escalating — this text delivers it in-band, immediately actionable.
 */
export const TRACKER_ESCALATE_PROTOCOL =
  'Escalated. Apply the full verification protocol from now on: run the project’s build, ' +
  'tests, and lint; read your complete diff once — first for coverage against the issue ' +
  '(list anything it asks for that is missing), then for correctness and unintended changes; ' +
  'audit every claim in your summary against a tool result you actually received.';

export const TRACKER_ESCALATE_DESCRIPTION =
  "Raise one issue's complexity rating by id. Call it when the work turns out clearly larger " +
  'than rated — it spans multiple subsystems, changes shared behavior, or needs design decisions ' +
  'the rating did not anticipate. Escalation is upward-only (simple < standard < complex) and ' +
  'persists, so later turns run with more reasoning depth; the tool result states the verification ' +
  'protocol to apply from now on. It never lowers a rating.';
