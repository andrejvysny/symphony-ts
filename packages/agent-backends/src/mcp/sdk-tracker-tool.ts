import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import {
  TRACKER_ADD_COMMENT_DESCRIPTION,
  TRACKER_ESCALATE_DESCRIPTION,
  TRACKER_GET_TASK_DESCRIPTION,
  TRACKER_UPDATE_STATUS_DESCRIPTION,
} from '@symphony/shared';
import { z } from 'zod';

export interface TrackerToolResult {
  success: boolean;
  output: string;
}

export type TrackerApiExecutor = (input: unknown) => Promise<TrackerToolResult>;

/**
 * Executors + the settable-status list the SDK tracker tools wrap. Built in core (`runtime.ts`)
 * from the file tracker and passed in, so this module stays tracker-agnostic (agent-backends does
 * not depend on @symphony/tracker). Descriptions come from @symphony/shared — the single source
 * for both tool surfaces.
 */
export interface TrackerSdkToolDeps {
  getTask: TrackerApiExecutor;
  updateStatus: TrackerApiExecutor;
  addComment: TrackerApiExecutor;
  /**
   * Upward-only complexity escalation. Optional: present only for implementation runs whose
   * executor was built with an escalation floor — plan/order runs and the CLI stdio bridge omit
   * it, and no `tracker_escalate` tool is registered.
   */
  escalate?: TrackerApiExecutor;
  /** Status names the agent may set (active states + the review/park state; terminal excluded). */
  allowedStates: string[];
}

/**
 * Build an in-process SDK MCP server exposing the semantic tracker tools (`tracker_get_task`,
 * `tracker_update_status`, `tracker_add_comment`, and `tracker_escalate` when the deps carry an
 * escalate executor). Returns a fresh `mcpServers` map; call it once PER RUN (via the
 * `McpConfig.sdkServers` factory) so concurrent agents never share one server.
 */
export function buildTrackerSdkMcpServer(deps: TrackerSdkToolDeps): Record<string, unknown> {
  const statusSchema =
    deps.allowedStates.length > 0
      ? z.enum(deps.allowedStates as [string, ...string[]])
      : z.string();

  const escalate = deps.escalate;
  const tools = [
    tool(
      'tracker_get_task',
      TRACKER_GET_TASK_DESCRIPTION,
      { task_id: z.string().describe('The issue id (issue.id).') },
      async (args) => {
        const r = await deps.getTask(args);
        return { content: [{ type: 'text', text: r.output }], isError: !r.success };
      },
    ),
    tool(
      'tracker_update_status',
      TRACKER_UPDATE_STATUS_DESCRIPTION,
      {
        task_id: z.string().describe('The issue id (issue.id).'),
        status: statusSchema.describe('Target workflow state name.'),
      },
      async (args) => {
        const r = await deps.updateStatus(args);
        return { content: [{ type: 'text', text: r.output }], isError: !r.success };
      },
    ),
    tool(
      'tracker_add_comment',
      TRACKER_ADD_COMMENT_DESCRIPTION,
      {
        task_id: z.string().describe('The issue id (issue.id).'),
        body: z.string().describe('Comment body (plain text or simple HTML).'),
      },
      async (args) => {
        const r = await deps.addComment(args);
        return { content: [{ type: 'text', text: r.output }], isError: !r.success };
      },
    ),
    ...(escalate !== undefined
      ? [
          tool(
            'tracker_escalate',
            TRACKER_ESCALATE_DESCRIPTION,
            {
              task_id: z.string().describe('The issue id (issue.id).'),
              to: z
                .enum(['standard', 'complex'])
                .describe('The raised complexity rating (escalation is upward-only).'),
            },
            async (args: unknown) => {
              const r = await escalate(args);
              return {
                content: [{ type: 'text' as const, text: r.output }],
                isError: !r.success,
              };
            },
          ),
        ]
      : []),
  ];

  const server = createSdkMcpServer({ name: 'symphony', version: '0.1.0', tools });
  return { symphony: server };
}
