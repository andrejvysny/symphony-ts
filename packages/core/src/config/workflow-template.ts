/**
 * Concise starter `WORKFLOW.md` written by `symphony init`, embedded as a constant (not a runtime
 * file read) so it works identically from the bundled CLI and from source/dev — a
 * `new URL('./file', import.meta.url)` lookup would resolve into `src/` under tsx. It parses into a
 * valid config and renders via PromptBuilder. Written into a repo it is that project's
 * overrides+prompt LAYER (merged over the global `~/.symphony/WORKFLOW.md`); host-owned keys
 * (registry, data_root, polling, concurrency caps) belong in the global file, so the template sets
 * none of them. The full annotated reference lives in `WORKFLOW.md.example`.
 */
export const WORKFLOW_TEMPLATE = `---
# Symphony per-project workflow: overrides + the delegation prompt for THIS repo. Run:
#   symphony --port 4500
# Projects are registered in the GLOBAL ~/.symphony/WORKFLOW.md — create/open them from the
# dashboard ("+ New project"). This file is merged over the global config for this project only;
# host-owned keys (projects, tracker.data_root/project_id, polling, concurrency caps) are ignored
# here and warn at boot. Full annotated reference: WORKFLOW.md.example (shipped next to this CLI) or
# https://github.com/andrejvysny/symphony-ts/blob/master/WORKFLOW.md.example

workspace:
  # single_dir (default): the agent works DIRECTLY in the repo on its current branch, ONE task at a
  # time, so tasks build on each other. worktree: isolate each ticket in its own git worktree.
  mode: single_dir

agent:
  backend: claude-sdk          # claude-sdk | claude-cli | codex-cli | opencode-cli
  permission_mode: bypassPermissions
---

You have been assigned issue {{ issue.identifier }}: "{{ issue.title }}".

<issue>
Identifier: {{ issue.identifier }}
Issue id (pass as task_id to the tracker tools): {{ issue.id }}
Title: {{ issue.title }}
{% if issue.priority %}Priority: {{ issue.priority }}
{% endif %}{% if issue.labels.size > 0 %}Labels: {{ issue.labels | join: ", " }}
{% endif %}Description:
{% if issue.description %}{{ issue.description }}{% else %}(No description was provided. Treat the title as the specification; if it is too vague to implement safely, follow the blocked protocol.){% endif %}
</issue>

Implement this issue end to end: read it with tracker_get_task, move it to "In Progress" with a short plan comment, make the change, confirm the project's build/tests/lint pass, commit locally, then post an evidence-backed summary comment (with the verification output and commit SHA) and move the issue to "Human Review". Keep every change scoped to this issue.
`;
