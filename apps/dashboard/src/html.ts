/** Minimal fallback dashboard (used when the Preact client isn't built) — polls /api/v1/activity. */
export const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Symphony</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 ui-sans-serif, system-ui, sans-serif; background: #0d1117; color: #e6edf3; }
  header { display: flex; align-items: center; gap: 12px; padding: 14px 20px; border-bottom: 1px solid #21262d; }
  header h1 { font-size: 16px; margin: 0; font-weight: 600; }
  header .totals { margin-left: auto; color: #8b949e; font-size: 12px; }
  main { padding: 20px; display: grid; gap: 12px; }
  .card { background: #161b22; border: 1px solid #21262d; border-radius: 8px; padding: 12px; }
  .card h2 { font-size: 13px; margin: 0 0 6px; display: flex; gap: 8px; align-items: center; }
  .card .meta { font-size: 12px; color: #8b949e; }
  .badge { display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 10px; background: #21262d; color: #8b949e; }
  .badge.err { background: #4a1f1f; color: #f0883e; }
  .empty { color: #6e7681; font-size: 12px; font-style: italic; }
</style>
</head>
<body>
<header>
  <h1>🎼 Symphony</h1>
  <span id="gen" class="badge">connecting…</span>
  <span class="totals" id="totals"></span>
</header>
<main id="projects"></main>
<script>
function esc(s) { return String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); }
function projectCard(p) {
  return '<section class="card" data-test="project-card">' +
    '<h2>' + esc(p.project_id) +
    '<span class="badge' + (p.last_error ? ' err' : '') + '">' + esc(p.status ?? 'closed') + '</span></h2>' +
    '<div class="meta">running ' + p.running + ' · blocked ' + p.blocked + ' · retrying ' + p.retrying +
    ' · plans ' + p.plan_running + ' · sequences ' + p.order_running + ' · factory ' + p.factory_running +
    (p.merge_failures ? ' · merge failures ' + p.merge_failures : '') + '</div>' +
    (p.last_error ? '<div class="meta">' + esc(p.last_error) + '</div>' : '') +
    '</section>';
}
async function refresh() {
  try {
    const res = await fetch('/api/v1/activity');
    const a = await res.json();
    document.getElementById('gen').textContent = 'updated ' + new Date().toLocaleTimeString();
    document.getElementById('totals').textContent =
      a.global.open_projects + ' open · ' + a.global.running + ' running · ' +
      a.global.blocked + ' blocked · ' + a.global.slots_free + '/' + a.global.max_concurrent_agents + ' slots free';
    document.getElementById('projects').innerHTML =
      a.projects.length ? a.projects.map(projectCard).join('') : '<div class="empty">no open projects</div>';
  } catch (e) {
    document.getElementById('gen').textContent = 'disconnected';
  }
}
refresh();
setInterval(refresh, 2000);
</script>
</body>
</html>`;
