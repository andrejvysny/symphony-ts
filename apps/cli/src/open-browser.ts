import { spawn } from 'node:child_process';
import { platform } from 'node:os';

/**
 * Best-effort open a URL in the OS default browser (for `symphony --open`). Fire-and-forget: any
 * failure (missing opener binary, headless host) is swallowed — opening a browser is a convenience,
 * never critical to the run.
 */
export function openBrowser(url: string): void {
  const os = platform();
  const [cmd, args]: [string, string[]] =
    os === 'darwin'
      ? ['open', [url]]
      : os === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => undefined); // e.g. opener not on PATH — ignore
    child.unref();
  } catch {
    // ignore
  }
}
