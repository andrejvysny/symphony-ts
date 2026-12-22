import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useProjectApi } from './api-context.js';
import {
  type AgentEffort,
  type IssueComplexity,
  type BoardIssueDTO,
  type BoardStateDTO,
  type IssueDetailDTO,
  ISSUE_TYPES,
  type PipelineOverview,
  type LabelInfo,
  type RuntimeInfo,
  type SessionInfo,
} from './api.js';
import { COMPLEXITIES, EFFORTS, MODELS, withCurrent } from './agent-options.js';
import { renderMd } from './markdown.js';
import type { Position } from './pipeline-model.js';
import { TicketProgress } from './ticket-progress.js';
import {
  describeActivity,
  fmt,
  fmtBytes,
  fmtCost,
  fmtShort,
  fmtTokens,
  relTime,
  StatusPill,
} from './util.js';

const PRIORITIES: { value: number | null; label: string }[] = [
  { value: 1, label: 'Urgent' },
  { value: 2, label: 'High' },
  { value: 3, label: 'Medium' },
  { value: 4, label: 'Low' },
  { value: null, label: 'None' },
];

// Ticket type select options (derived from the shared ISSUE_TYPES so client/server stay in sync).
const TYPE_OPTS: { value: string; label: string }[] = [
  { value: '', label: 'None' },
  ...ISSUE_TYPES.map((t) => ({ value: t, label: t[0]!.toUpperCase() + t.slice(1) })),
];

/** Priority → leading-icon glyph + color class (1=Urgent … 4=Low); null = None (no icon). */
function priorityMeta(p: number | null): { icon: string; cls: string } | null {
  switch (p) {
    case 1:
      return { icon: '⇈', cls: 'urgent' };
    case 2:
      return { icon: '↑↑', cls: 'high' };
    case 3:
      return { icon: '↑', cls: 'medium' };
    case 4:
      return { icon: '↓', cls: 'low' };
    default:
      return null;
  }
}

/** Short "kind" label for an attachment, from its content-type (falling back to the extension). */
function kindLabel(contentType?: string, url?: string): string {
  if (contentType?.startsWith('image/')) return 'image';
  if (contentType === 'application/pdf') return 'pdf';
  if (contentType?.startsWith('text/') || /\.log(\?|$)/i.test(url ?? '')) return 'log';
  const name = (url ?? '').split('/').pop() ?? '';
  const ext = name.includes('.') ? name.split('.').pop() : undefined;
  return ext ? ext.toLowerCase() : 'file';
}

interface Attachment {
  id: number;
  file: File;
  preview: string | null;
  ext: string;
}

/** Extract image files from a paste (CMD+V) event — used to attach clipboard screenshots to tickets. */
function clipboardImages(e: ClipboardEvent): File[] {
  const items = e.clipboardData?.items;
  if (!items) return [];
  const files: File[] = [];
  for (const it of Array.from(items)) {
    if (it.kind === 'file' && it.type.startsWith('image/')) {
      const f = it.getAsFile();
      if (f) files.push(f);
    }
  }
  return files;
}

export function CreateTicketModal(props: {
  states: BoardStateDTO[];
  meta: RuntimeInfo | null;
  preselectedStateId?: string | null;
  onClose: () => void;
  onCreated: () => void;
}) {
  const api = useProjectApi();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [stateId, setStateId] = useState(props.preselectedStateId ?? props.states[0]?.id ?? '');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [complexity, setComplexity] = useState('');
  const [atts, setAtts] = useState<Attachment[]>([]);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const nextId = useRef(1);
  const attsRef = useRef<Attachment[]>([]);
  attsRef.current = atts;

  // Revoke any outstanding object URLs only on unmount (removal revokes per-item below);
  // an [atts]-deps cleanup would wrongly revoke still-visible previews on every add.
  useEffect(
    () => () => attsRef.current.forEach((a) => a.preview && URL.revokeObjectURL(a.preview)),
    [],
  );

  const add = (files: FileList | File[] | null) => {
    const next: Attachment[] = [];
    for (const file of Array.from(files ?? [])) {
      const isImg = file.type.startsWith('image/');
      next.push({
        id: nextId.current++,
        file,
        preview: isImg ? URL.createObjectURL(file) : null,
        ext: (file.name.split('.').pop() ?? 'file').toUpperCase().slice(0, 4),
      });
    }
    if (next.length) setAtts((a) => [...a, ...next]);
  };
  const remove = (id: number) =>
    setAtts((a) => {
      const hit = a.find((x) => x.id === id);
      if (hit?.preview) URL.revokeObjectURL(hit.preview);
      return a.filter((x) => x.id !== id);
    });

  // The lane agents take their work from; creating a ticket there assigns it at once.
  const entry = props.states.find((s) => s.name === props.meta?.active_states[0]);
  const submit = async (target: string) => {
    if (!title.trim()) {
      setErr('Title is required');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const form = new FormData();
      form.set('title', title);
      if (description) form.set('description', description);
      if (target) form.set('stateId', target);
      if (model) form.set('model', model);
      if (effort) form.set('effort', effort);
      if (complexity) form.set('complexity', complexity);
      for (const a of atts) form.append('files', a.file, a.file.name);
      await api.createTicket(form);
      props.onCreated();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div class="overlay" onClick={props.onClose}>
      <div
        class="modal create-modal"
        role="dialog"
        aria-label="New ticket"
        data-test="create-modal"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit(stateId);
        }}
      >
        <div class="modal-head">
          <h3>New ticket</h3>
          <button class="iconbtn" data-test="create-close" title="Close" onClick={props.onClose}>
            ×
          </button>
        </div>
        {err && (
          <div class="err-banner" style="border-radius:7px;margin-bottom:8px">
            {err}
          </div>
        )}
        <label class="field">
          <span>Title</span>
          <input
            data-test="ticket-title"
            autofocus
            placeholder="What should be different afterwards"
            value={title}
            onInput={(e) => setTitle((e.target as HTMLInputElement).value)}
          />
        </label>
        <label class="field">
          <span>Description</span>
          <textarea
            data-test="ticket-desc"
            placeholder={
              'Context and links. Markdown works; paste screenshots.\n\n## Acceptance criteria\n- One line for each thing a reviewer can check'
            }
            value={description}
            onInput={(e) => setDescription((e.target as HTMLTextAreaElement).value)}
            onPaste={(e) => {
              const imgs = clipboardImages(e);
              if (imgs.length) {
                e.preventDefault(); // attach the screenshot instead of pasting a data-URL blob as text
                add(imgs);
              }
            }}
          />
        </label>
        <label class="field">
          <span>State</span>
          <select
            data-test="ticket-state"
            value={stateId}
            onChange={(e) => setStateId((e.target as HTMLSelectElement).value)}
          >
            {props.states.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <div class="field">
          <span class="subhead">Agent</span>
          <div class="field-row" style="margin-top:0">
            <label class="field" style="margin-top:0">
              <span>Model</span>
              <select
                data-test="ticket-model"
                value={model}
                onChange={(e) => setModel((e.target as HTMLSelectElement).value)}
              >
                {MODELS.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            <label class="field" style="margin-top:0">
              <span>Effort</span>
              <select
                data-test="ticket-effort"
                value={effort}
                onChange={(e) => setEffort((e.target as HTMLSelectElement).value)}
              >
                {EFFORTS.map((x) => (
                  <option key={x.value} value={x.value}>
                    {x.label}
                  </option>
                ))}
              </select>
            </label>
            <label class="field" style="margin-top:0">
              <span>Complexity</span>
              <select
                data-test="ticket-complexity"
                value={complexity}
                onChange={(e) => setComplexity((e.target as HTMLSelectElement).value)}
              >
                {COMPLEXITIES.map((x) => (
                  <option key={x.value} value={x.value}>
                    {x.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
        <div class="field">
          <span>Attachments</span>
          <input
            type="file"
            multiple
            ref={fileRef}
            data-test="ticket-files"
            style="display:none"
            accept="image/*,.md,.log,.txt,.json,.patch,.diff"
            onChange={(e) => {
              add((e.target as HTMLInputElement).files);
              (e.target as HTMLInputElement).value = '';
            }}
          />
          <div class="att-grid">
            <div
              class={`dropzone${over ? ' over' : ''}`}
              onClick={() => fileRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                setOver(true);
              }}
              onDragLeave={() => setOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setOver(false);
                add(e.dataTransfer?.files ?? null);
              }}
            >
              <span class="ic">↑</span>
              <span class="t">Add files</span>
              <span class="h">drop screenshots or click</span>
            </div>
            {atts.map((a) => (
              <div class="att" key={a.id}>
                {a.preview ? (
                  <img
                    src={a.preview}
                    alt={a.file.name}
                    style="width:100%;height:100%;object-fit:cover"
                  />
                ) : (
                  <span class="ext">{a.ext}</span>
                )}
                <button class="rm" onClick={() => remove(a.id)}>
                  ×
                </button>
                <span class="name">{a.file.name}</span>
              </div>
            ))}
          </div>
        </div>
        <div class="modal-actions">
          <button class="btn ghost sm" onClick={props.onClose}>
            Cancel
          </button>
          {entry && stateId !== entry.id && (
            <button
              class="btn sm"
              data-test="create-assign"
              disabled={busy}
              title="An agent starts on it as soon as one is free"
              onClick={() => void submit(entry.id)}
            >
              Create and assign
            </button>
          )}
          <button
            class="btn primary sm"
            data-test="create-submit"
            disabled={busy}
            title="Ctrl or ⌘ + Enter"
            onClick={() => void submit(stateId)}
          >
            {busy ? 'Creating…' : stateId === entry?.id ? 'Create and assign' : 'Create'}
          </button>
        </div>
      </div>
    </div>
  );
}

export function TicketModal(props: {
  issue: BoardIssueDTO;
  states: BoardStateDTO[];
  session: SessionInfo | undefined;
  meta: RuntimeInfo | null;
  overview: PipelineOverview | null;
  at: Position | undefined;
  onClose: () => void;
  onChanged: () => void;
  /** Watch the implementer (the ticket's id) or one of its reviewers (a stage key). */
  onOpenAgent: (key: string) => void;
  /** Open the read-only Plan panel for this ticket (shown only for Backlog tickets). */
  onOpenPlan?: (issue: BoardIssueDTO) => void;
}) {
  const api = useProjectApi();
  const i = props.issue;
  const [detail, setDetail] = useState<IssueDetailDTO | null>(null);
  const [tab, setTab] = useState<'comments' | 'history'>('comments');
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [reviewNotes, setReviewNotes] = useState('');

  // Editable fields (status uses the dedicated instant-move path below).
  const [title, setTitle] = useState(i.title);
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState<number | null>(i.priority);
  const [labels, setLabels] = useState<string[]>(i.labels);
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState<'' | AgentEffort>('');
  const [complexity, setComplexity] = useState<'' | IssueComplexity>('');
  const [ticketType, setTicketType] = useState(i.type ?? '');
  const [labelInput, setLabelInput] = useState('');
  const [addingLabel, setAddingLabel] = useState(false);
  const [labelOpts, setLabelOpts] = useState<LabelInfo[]>([]);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  // Description toggles between a read card and an editable textarea (click to edit).
  const [editingDesc, setEditingDesc] = useState(false);
  // Header overflow menu (Delete / Copy id / Open link) + delete confirmation.
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Attachment upload (drag-drop / picker) on the existing issue.
  const [attOver, setAttOver] = useState(false);
  const attFileRef = useRef<HTMLInputElement>(null);
  const touch = () => {
    dirtyRef.current = true;
    setDirty(true);
    setSaved(false);
  };

  useEffect(() => {
    if (!menuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [menuOpen]);

  const load = useCallback(async () => {
    try {
      const d = await api.issueDetail(i.id);
      setDetail(d);
      setErr(null);
      // Hydrate the editor from the server only while the operator hasn't started editing.
      if (d && !dirtyRef.current) {
        setTitle(d.title);
        setDescription(d.description ?? '');
        setPriority(d.priority);
        setLabels(d.labels);
        setModel(d.model ?? '');
        setEffort(d.effort ?? '');
        setComplexity(d.complexity ?? '');
        setTicketType(d.type ?? '');
      }
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [i.id, api, api.projectId]);
  // The board pushes a new `issue` whenever something changed; the reports come with the detail.
  const steps = i.pipeline;
  const stamp = `${i.updatedAt}|${i.state}|${i.held}|${steps?.round}|${steps?.steps.length}`;
  useEffect(() => {
    void load();
  }, [load, stamp]);
  useEffect(() => {
    api
      .labels()
      .then(setLabelOpts)
      .catch(() => undefined);
  }, [api, api.projectId]);

  const currentState = detail?.state ?? i.state;
  const curState = props.states.find((s) => s.name === currentState);
  const move = async (stateId: string) => {
    setBusy(true);
    try {
      await api.moveIssue(i.id, stateId);
      await load();
      props.onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const submitComment = async () => {
    if (!comment.trim()) return;
    setBusy(true);
    try {
      await api.addComment(i.id, comment);
      setComment('');
      await load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const addLabel = (name: string) => {
    const n = name.trim();
    if (!n || labels.some((l) => l.toLowerCase() === n.toLowerCase())) return;
    setLabels((ls) => [...ls, n]);
    setLabelInput('');
    touch();
  };
  const removeLabel = (name: string) => {
    setLabels((ls) => ls.filter((l) => l !== name));
    touch();
  };

  const save = async (): Promise<boolean> => {
    if (!title.trim()) {
      setErr('Title is required');
      return false;
    }
    setBusy(true);
    setErr(null);
    try {
      await api.updateIssue(i.id, {
        title: title.trim(),
        description,
        priority,
        type: ticketType,
        labels,
        model: model || null,
        effort: effort || null,
        complexity: complexity || null,
      });
      dirtyRef.current = false;
      setDirty(false);
      setSaved(true);
      await load();
      props.onChanged();
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  // ---- Human-review actions: resolve targets from the workflow (no hardcoded state names) ----
  // Done/Cancelled come from board-state type. Rework re-queues the ticket in the entry lane with a
  // `rework` tag (Rework is no longer a state). The section shows only while the issue is in review.
  const reviewState = props.meta?.review_state;
  const inReview = reviewState !== undefined && currentState === reviewState;
  const doneState = props.states.find((s) => s.type === 'completed');
  const cancelledState = props.states.find((s) => s.type === 'canceled' || s.type === 'cancelled');
  // Entry lane = first active state (e.g. Todo): the queue the orchestrator dispatches FROM, promoting
  // it to In Progress only on actual pickup. Rework targets this (not In Progress directly) so a
  // reworked ticket waits in the queue instead of falsely showing as active while another agent runs.
  const entryLaneName = props.meta?.active_states?.[0];
  const entryLaneState = entryLaneName
    ? props.states.find((s) => s.name === entryLaneName)
    : undefined;
  // Post the notes (if any), then move. Used by Accept / Discard.
  const reviewMove = async (target: BoardStateDTO | undefined) => {
    if (!target) return;
    setBusy(true);
    setErr(null);
    try {
      if (reviewNotes.trim()) await api.addComment(i.id, reviewNotes.trim());
      await api.moveIssue(i.id, target.id);
      setReviewNotes('');
      await load();
      props.onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  // Rework: tag the ticket `rework` and re-queue it in the entry lane so the orchestrator dispatches it
  // when a slot frees (promoting it to In Progress on pickup), instead of jumping straight to In Progress.
  const reworkAction = async () => {
    if (!entryLaneState) return;
    setBusy(true);
    setErr(null);
    try {
      if (reviewNotes.trim()) await api.addComment(i.id, reviewNotes.trim());
      if (!labels.includes('rework')) {
        const next = [...labels, 'rework'];
        setLabels(next);
        await api.updateIssue(i.id, { labels: next });
      }
      await api.moveIssue(i.id, entryLaneState.id);
      setReviewNotes('');
      await load();
      props.onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // Assign: put it in the lane agents take work from, and have the orchestrator look at once. It
  // moves on to In Progress by itself when an agent really starts.
  const assign = async () => {
    if (!entryLaneState) return;
    setBusy(true);
    setErr(null);
    try {
      if (dirtyRef.current && !(await save())) return;
      if (!props.meta?.active_states.includes(currentState))
        await api.moveIssue(i.id, entryLaneState.id);
      await api.refresh().catch(() => undefined);
      await load();
      props.onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const del = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.deleteIssue(i.id);
      props.onChanged();
      props.onClose();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
      setConfirmDelete(false);
    }
  };

  const addAttachments = async (files: FileList | File[] | null) => {
    const list = Array.from(files ?? []);
    if (list.length === 0) return;
    setBusy(true);
    setErr(null);
    try {
      for (const f of list) {
        const form = new FormData();
        form.append('files', f, f.name);
        await api.addAttachment(i.id, form);
      }
      await load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const removeAtt = async (url: string) => {
    setBusy(true);
    setErr(null);
    try {
      await api.removeAttachment(i.id, url);
      await load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const branch = `${props.meta?.branch_prefix ?? 'symphony/'}${i.identifier}`;
  const backend = props.session?.backend ?? props.meta?.backend ?? '—';
  const scope = i.identifier.split('-')[0] ?? 'SYM';
  const worktree = detail?.worktree_path ?? null;
  const attachments = detail?.attachments ?? [];
  const checking = inReview && props.at?.state !== 'you';
  const curType = props.states.find((s) => s.name === currentState)?.type ?? '';
  const isTerminalState =
    curType === 'completed' || curType === 'canceled' || curType === 'cancelled';
  const isRunning = props.session !== undefined;
  // Image attachments preview inline; everything else shows an extension badge.
  const isImageUrl = (u: string) => /\.(png|jpe?g|gif|webp|svg)(\?|$)/i.test(u);
  const extOf = (u: string) => {
    const name = u.split('/').pop() ?? u;
    return (name.split('.').pop() ?? 'file').toUpperCase().slice(0, 4);
  };

  return (
    <div class="overlay" onClick={props.onClose}>
      <div
        class="ticket"
        role="dialog"
        aria-label={`${i.identifier} ${i.title}`}
        data-test="ticket-detail"
        onClick={(e) => e.stopPropagation()}
      >
        <div class="ticket-head">
          <div class="crumb">
            <span class="scope">{scope}</span>
            <span style="color:var(--faint-2)">/</span>
            <span class="id">{i.identifier}</span>
            {(ticketType || i.type) && (
              <span class={`type-badge ${ticketType || i.type}`}>{ticketType || i.type}</span>
            )}
            {i.status !== 'idle' && <StatusPill status={i.status} />}
          </div>
          <div class="head-actions" ref={menuRef}>
            <button
              class="iconbtn"
              data-test="ticket-menu"
              title="More actions"
              onClick={() => setMenuOpen((o) => !o)}
            >
              ⋯
            </button>
            {menuOpen && (
              <div class="head-menu" data-test="ticket-menu-pop">
                <button
                  onClick={() => {
                    void navigator.clipboard?.writeText(i.identifier);
                    setMenuOpen(false);
                  }}
                >
                  Copy id
                </button>
                {i.url && (
                  <a
                    href={i.url}
                    target="_blank"
                    rel="noreferrer"
                    onClick={() => setMenuOpen(false)}
                  >
                    Open link ↗
                  </a>
                )}
                {worktree && (
                  <a
                    href={`vscode://file${encodeURI(worktree)}`}
                    onClick={() => setMenuOpen(false)}
                  >
                    Open in VS Code ↗
                  </a>
                )}
              </div>
            )}
            <button class="iconbtn" data-test="ticket-close" onClick={props.onClose}>
              ×
            </button>
          </div>
        </div>

        <div class="ticket-body">
          <div class="ticket-main">
            <div>
              <input
                class="title-edit"
                data-test="edit-title"
                value={title}
                onInput={(e) => {
                  setTitle((e.target as HTMLInputElement).value);
                  touch();
                }}
              />
              <div class="opened">
                Opened by you
                {relTime(detail?.createdAt ?? i.createdAt)
                  ? ` · ${relTime(detail?.createdAt ?? i.createdAt)}`
                  : ''}
              </div>
            </div>

            {err && (
              <div class="err-banner" style="border-radius:7px">
                {err}
              </div>
            )}

            {props.overview && (
              <TicketProgress
                issue={i}
                detail={detail}
                overview={props.overview}
                at={props.at}
                session={props.session}
                onOpenAgent={props.onOpenAgent}
                onChanged={() => void load()}
              />
            )}

            <div class="section">
              <div class="label">Description</div>
              {editingDesc ? (
                <textarea
                  class="desc-edit"
                  data-test="edit-description"
                  autofocus
                  placeholder="Add a description… (markdown; paste screenshots with ⌘V)"
                  value={description}
                  onInput={(e) => {
                    setDescription((e.target as HTMLTextAreaElement).value);
                    touch();
                  }}
                  onPaste={(e) => {
                    const imgs = clipboardImages(e);
                    if (imgs.length) {
                      e.preventDefault(); // upload the screenshot as an attachment on this issue
                      void addAttachments(imgs);
                    }
                  }}
                  onBlur={() => setEditingDesc(false)}
                />
              ) : (
                <div
                  class="desc desc-view"
                  data-test="desc-view"
                  title="Click to edit"
                  onClick={() => setEditingDesc(true)}
                >
                  {description.trim() ? (
                    <div class="md">{renderMd(description)}</div>
                  ) : (
                    <span class="empty">Add a description… (markdown)</span>
                  )}
                </div>
              )}
            </div>

            <div class="section">
              <div class="label">
                Attachments
                {attachments.length > 0 && <span class="count">{attachments.length}</span>}
              </div>
              <input
                type="file"
                multiple
                ref={attFileRef}
                data-test="att-files"
                style="display:none"
                accept="image/*,.md,.log,.txt,.json,.patch,.diff"
                onChange={(e) => {
                  void addAttachments((e.target as HTMLInputElement).files);
                  (e.target as HTMLInputElement).value = '';
                }}
              />
              <div class="att-grid">
                <div
                  class={`dropzone${attOver ? ' over' : ''}`}
                  onClick={() => attFileRef.current?.click()}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setAttOver(true);
                  }}
                  onDragLeave={() => setAttOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setAttOver(false);
                    void addAttachments(e.dataTransfer?.files ?? null);
                  }}
                >
                  <span class="ic">↑</span>
                  <span class="t">Add files</span>
                  <span class="h">drop screenshots or click</span>
                </div>
                {attachments.map((a) => (
                  <div class="att" key={a.url}>
                    <div class="att-thumb">
                      {isImageUrl(a.url) ? (
                        <img src={a.url} alt={a.title} />
                      ) : (
                        <span class="ext">{extOf(a.url)}</span>
                      )}
                      <button
                        class="rm"
                        data-test="att-remove"
                        disabled={busy}
                        onClick={() => void removeAtt(a.url)}
                      >
                        ×
                      </button>
                    </div>
                    <div class="att-cap">
                      <span class="att-name">{a.title}</span>
                      <span class="att-meta">
                        {a.size !== undefined ? `${fmtBytes(a.size)} · ` : ''}
                        {kindLabel(a.contentType, a.url)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div class="section">
              <div class="subtabs">
                <button class={tab === 'comments' ? 'on' : ''} onClick={() => setTab('comments')}>
                  Comments
                </button>
                <button class={tab === 'history' ? 'on' : ''} onClick={() => setTab('history')}>
                  History
                </button>
              </div>

              {tab === 'comments' && (
                <div class="stream" data-test="detail-comments">
                  {detail && detail.comments.length === 0 && <div class="empty">no comments</div>}
                  {detail?.comments.map((c, n) => (
                    <div class="cmt" key={n}>
                      <div class="avatar">•</div>
                      <div class="body">
                        <div class="by">
                          <span class="when" title={fmt(c.at)}>
                            {relTime(c.at) || fmt(c.at)}
                          </span>
                        </div>
                        <div class="txt md">{renderMd(c.body)}</div>
                      </div>
                    </div>
                  ))}
                  <div class="cmt">
                    <div class="avatar">Y</div>
                    <div class="body">
                      <textarea
                        data-test="detail-comment"
                        placeholder="Add a comment…"
                        value={comment}
                        onInput={(e) => setComment((e.target as HTMLTextAreaElement).value)}
                      />
                      <div class="modal-actions" style="margin-top:9px">
                        <button
                          class="btn primary sm"
                          disabled={busy || !comment.trim()}
                          onClick={submitComment}
                        >
                          Comment
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {tab === 'history' && (
                <div style="margin-top:14px" data-test="detail-history">
                  {!detail && <div class="empty">loading…</div>}
                  {detail && detail.activity.length === 0 && <div class="empty">no activity</div>}
                  {detail?.activity.map((a, n) => (
                    <div class="event" key={n}>
                      <span class="when">{fmt(a.at)}</span>
                      <span>{describeActivity(a)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div class="ticket-side">
            {props.session ? (
              <button
                class="btn primary block"
                data-test="view-running-agent"
                onClick={() => props.onOpenAgent(i.id)}
              >
                Watch the agent
              </button>
            ) : !isTerminalState && !inReview && entryLaneState ? (
              <div class="assign">
                <button
                  class="btn primary block"
                  data-test="dispatch-agent"
                  disabled={busy}
                  onClick={() => void assign()}
                >
                  {props.meta?.active_states.includes(currentState)
                    ? 'Start now'
                    : 'Assign to agent'}
                </button>
                <p class="hint">
                  {props.meta?.active_states.includes(currentState)
                    ? (props.at?.note ?? 'Waiting for an agent')
                    : 'Claude implements it, then the pipeline checks the result.'}
                </p>
              </div>
            ) : null}
            {inReview && (
              <>
                <div class="review-actions" data-test="review-actions">
                  {checking && (
                    <p class="hint">
                      Its reviewers are not done yet. You can still decide now; that ends their
                      work.
                    </p>
                  )}
                  <textarea
                    class="review-notes"
                    data-test="review-notes"
                    placeholder="Notes for the agent (optional). Paste screenshots."
                    value={reviewNotes}
                    disabled={busy}
                    onInput={(e) => setReviewNotes((e.target as HTMLTextAreaElement).value)}
                    onPaste={(e) => {
                      const imgs = clipboardImages(e);
                      if (!imgs.length) return;
                      e.preventDefault();
                      // Upload each screenshot as an issue attachment, then reference it in the note so
                      // the rework comment carries it and the agent sees it on the next run.
                      void (async () => {
                        setBusy(true);
                        setErr(null);
                        try {
                          for (const f of imgs) {
                            const form = new FormData();
                            form.append('files', f, f.name);
                            const { url } = await api.addAttachment(i.id, form);
                            setReviewNotes(
                              (n) =>
                                `${n}${n && !n.endsWith('\n') ? '\n' : ''}![${f.name}](${url})\n`,
                            );
                          }
                          await load();
                        } catch (e2) {
                          setErr((e2 as Error).message);
                        } finally {
                          setBusy(false);
                        }
                      })();
                    }}
                  />
                  <div class="review-btns">
                    <button
                      class="btn sm primary"
                      data-test="review-accept"
                      disabled={busy || !doneState}
                      title={doneState ? 'Merge the work and close the ticket' : 'no Done state'}
                      onClick={() => void reviewMove(doneState)}
                    >
                      Accept
                    </button>
                    <button
                      class="btn sm"
                      data-test="review-rework"
                      disabled={busy || !entryLaneState}
                      title={
                        entryLaneState
                          ? 'Send it back to the implementer with your notes'
                          : 'no entry-lane state'
                      }
                      onClick={() => void reworkAction()}
                    >
                      Send back
                    </button>
                    <button
                      class="btn sm danger"
                      data-test="review-discard"
                      disabled={busy || !cancelledState}
                      title={cancelledState ? 'Close it without merging' : 'no Cancelled state'}
                      onClick={() => void reviewMove(cancelledState)}
                    >
                      Discard
                    </button>
                  </div>
                </div>
              </>
            )}

            {props.meta && i.state === props.meta.backlog_state && props.onOpenPlan && (
              <button
                class="btn block"
                data-test="plan-button"
                title="An agent reads the code and drafts a plan for you to edit and approve first"
                onClick={() => props.onOpenPlan?.(i)}
              >
                {i.plan_status && i.plan_status !== 'failed' ? 'Open plan' : 'Plan it first'}
                {i.plan_status && (
                  <span class={`plan-badge ${i.plan_status}`}>
                    {i.plan_status.replace('_', ' ')}
                  </span>
                )}
              </button>
            )}

            <label class="field" style="margin:0">
              <span>Status</span>
              <div class="select-icon has-ic">
                <span
                  class={`si-ic sq ${curState?.type ?? ''}`}
                  style={curState?.color ? `background:${curState.color}` : ''}
                />
                <select
                  data-test="detail-state"
                  disabled={busy}
                  value={currentState}
                  onChange={(e) => {
                    const name = (e.target as HTMLSelectElement).value;
                    const st = props.states.find((s) => s.name === name);
                    if (st && st.name !== currentState) void move(st.id);
                  }}
                >
                  {props.states.map((s) => (
                    <option key={s.id} value={s.name}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
            </label>

            <div class="two">
              <label class="field" style="margin:0">
                <span>Priority</span>
                <div class={`select-icon${priorityMeta(priority) ? ' has-ic' : ''}`}>
                  {priorityMeta(priority) && (
                    <span class={`si-ic prio ${priorityMeta(priority)!.cls}`}>
                      {priorityMeta(priority)!.icon}
                    </span>
                  )}
                  <select
                    data-test="edit-priority"
                    disabled={busy}
                    value={priority === null ? 'none' : String(priority)}
                    onChange={(e) => {
                      const v = (e.target as HTMLSelectElement).value;
                      setPriority(v === 'none' ? null : Number(v));
                      touch();
                    }}
                  >
                    {PRIORITIES.map((p) => (
                      <option key={p.label} value={p.value === null ? 'none' : String(p.value)}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </div>
              </label>

              <label class="field" style="margin:0">
                <span>Type</span>
                <select
                  data-test="edit-type"
                  disabled={busy}
                  value={ticketType}
                  onChange={(e) => {
                    setTicketType((e.target as HTMLSelectElement).value);
                    touch();
                  }}
                >
                  {TYPE_OPTS.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label class="field" style="margin:0">
              <span>Model</span>
              <select
                data-test="edit-model"
                disabled={busy}
                value={model}
                onChange={(e) => {
                  setModel((e.target as HTMLSelectElement).value);
                  touch();
                }}
              >
                {withCurrent(MODELS, model).map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>

            <div class="two">
              <label class="field" style="margin:0">
                <span>Effort</span>
                <select
                  data-test="edit-effort"
                  disabled={busy}
                  value={effort}
                  onChange={(e) => {
                    setEffort((e.target as HTMLSelectElement).value as '' | AgentEffort);
                    touch();
                  }}
                >
                  {EFFORTS.map((x) => (
                    <option key={x.value} value={x.value}>
                      {x.label}
                    </option>
                  ))}
                </select>
              </label>

              <label class="field" style="margin:0">
                <span>Complexity</span>
                <select
                  data-test="edit-complexity"
                  disabled={busy}
                  value={complexity}
                  onChange={(e) => {
                    setComplexity((e.target as HTMLSelectElement).value as '' | IssueComplexity);
                    touch();
                  }}
                >
                  {COMPLEXITIES.map((x) => (
                    <option key={x.value} value={x.value}>
                      {x.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div>
              <div class="label">Labels</div>
              <div class="chips">
                {labels.map((l) => (
                  <span class="chip dim label-chip" key={l}>
                    {l}
                    <button class="label-x" data-test="label-remove" onClick={() => removeLabel(l)}>
                      ×
                    </button>
                  </span>
                ))}
                {addingLabel ? (
                  <input
                    class="label-add-input"
                    data-test="label-add"
                    list="ticket-labels"
                    placeholder="label…"
                    autofocus
                    value={labelInput}
                    onInput={(e) => setLabelInput((e.target as HTMLInputElement).value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addLabel(labelInput);
                      } else if (e.key === 'Escape') {
                        setAddingLabel(false);
                        setLabelInput('');
                      }
                    }}
                    onBlur={() => {
                      if (!labelInput.trim()) setAddingLabel(false);
                    }}
                  />
                ) : (
                  <button
                    class="chip label-add"
                    data-test="label-add-toggle"
                    onClick={() => setAddingLabel(true)}
                  >
                    + add
                  </button>
                )}
              </div>
              <datalist id="ticket-labels">
                {labelOpts.map((l) => (
                  <option key={l.id} value={l.name} />
                ))}
              </datalist>
            </div>

            {(() => {
              // Sequence info (read-only): position in the dispatch queue + resolved dependencies,
              // committed by the Sequence tab's Auto-order. Prefer the freshly-loaded detail, fall
              // back to the board card's values so it shows immediately.
              const seqRank = detail?.rank ?? i.rank;
              const seqDeps = detail?.blocked_by ?? i.blocked_by ?? [];
              if (seqRank === null && seqDeps.length === 0) return null;
              return (
                <div data-test="ticket-sequence">
                  <div class="label">Sequence</div>
                  <div class="seq-info">
                    {seqRank !== null && (
                      <span class="pill seq" title="position in the dispatch queue">
                        #{seqRank + 1} in queue
                      </span>
                    )}
                    {seqDeps.length > 0 && (
                      <div class="seq-deps" title={`blocked by ${seqDeps.join(', ')}`}>
                        <span class="dep-icon">⛓</span> blocked by{' '}
                        {seqDeps.map((d) => (
                          <span class="chip dim" key={d}>
                            {d}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })()}

            <div class="hr" />

            <div style="display:flex;flex-direction:column;gap:11px">
              <div class="side-row">
                <span class="k">Branch</span>
                <span class="v blue">{branch}</span>
              </div>
              {worktree && (
                <div class="side-row">
                  <span class="k">Workspace</span>
                  <a
                    class="v blue"
                    data-test="open-vscode"
                    href={`vscode://file${encodeURI(worktree)}`}
                    title={worktree}
                  >
                    open in VS Code ↗
                  </a>
                </div>
              )}
              <div class="side-row">
                <span class="k">Backend</span>
                <span class="v">{backend}</span>
              </div>
              {props.session && (
                <div class="side-row">
                  <span class="k">Last run</span>
                  <span class="v">
                    ⏱ turn {props.session.turn_count}
                    {props.meta?.max_turns ? `/${props.meta.max_turns}` : ''}
                    {props.session.continuation_count > 0
                      ? ` · ↻${props.session.continuation_count}`
                      : ''}
                  </span>
                </div>
              )}
              {detail?.usage && detail.usage.total_tokens > 0 && (
                <div class="side-row">
                  <span class="k">Usage</span>
                  <span
                    class="v"
                    title={`cumulative tokens (input+output) for this task; cache read ${fmtTokens(detail.usage.cache_read_tokens)} · cache write ${fmtTokens(detail.usage.cache_creation_tokens)}`}
                  >
                    {fmtTokens(detail.usage.total_tokens)} tok
                    {fmtCost(detail.usage.cost_usd) ? ` · ${fmtCost(detail.usage.cost_usd)}` : ''}
                  </span>
                </div>
              )}
              <div class="side-row">
                <span class="k">Created</span>
                <span class="v" title={fmt(detail?.createdAt ?? i.createdAt)}>
                  {fmtShort(detail?.createdAt ?? i.createdAt) || '—'}
                </span>
              </div>
              <div class="side-row">
                <span class="k">Updated</span>
                <span class="v" title={fmt(detail?.updatedAt ?? i.updatedAt)}>
                  {relTime(detail?.updatedAt ?? i.updatedAt) || '—'}
                </span>
              </div>
              {i.url && (
                <div class="side-row">
                  <span class="k">Link</span>
                  <a class="v blue" href={i.url} target="_blank" rel="noreferrer">
                    open ↗
                  </a>
                </div>
              )}
            </div>
          </div>
        </div>

        <div class="ticket-foot">
          <div class="foot-left">
            {confirmDelete ? (
              <div class="confirm-del" data-test="confirm-delete">
                <span>Delete this ticket?</span>
                <button
                  class="btn danger sm"
                  data-test="confirm-delete-yes"
                  disabled={busy}
                  onClick={() => void del()}
                >
                  {busy ? 'Deleting…' : 'Delete'}
                </button>
                <button
                  class="btn ghost sm"
                  disabled={busy}
                  onClick={() => setConfirmDelete(false)}
                >
                  Keep
                </button>
              </div>
            ) : (
              <button
                class="btn danger sm"
                data-test="ticket-delete"
                disabled={isRunning}
                title={isRunning ? 'terminate the agent first' : 'Delete this ticket'}
                onClick={() => setConfirmDelete(true)}
              >
                Delete
              </button>
            )}
          </div>
          <div style="display:flex;align-items:center;gap:9px">
            <span class="muted" style="font-size:11.5px">
              {saved ? 'Saved ✓' : dirty ? 'Unsaved changes' : ''}
            </span>
            <button class="btn ghost sm" onClick={props.onClose}>
              Cancel
            </button>
            <button
              class="btn primary sm"
              data-test="ticket-save"
              disabled={busy || !dirty}
              onClick={() => void save()}
            >
              {busy ? 'Saving…' : 'Save changes'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
