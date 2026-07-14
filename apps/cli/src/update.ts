import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Package managers `symphony update` knows how to self-install a global package with. */
export type PackageManager = 'npm' | 'pnpm' | 'bun' | 'yarn';
export const PACKAGE_MANAGERS: readonly PackageManager[] = ['npm', 'pnpm', 'bun', 'yarn'];

const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

/**
 * Fetch the `latest` dist-tag for `name` from an npm registry. Uses the abbreviated-metadata
 * Accept header so the registry returns dist-tags without the full (large) packument.
 */
export async function fetchLatestVersion(
  name: string,
  registry = DEFAULT_REGISTRY,
): Promise<string> {
  const url = `${registry.replace(/\/+$/, '')}/${name}`;
  const res = await fetch(url, { headers: { accept: 'application/vnd.npm.install-v1+json' } });
  if (!res.ok) throw new Error(`registry responded ${res.status} ${res.statusText}`);
  const body = (await res.json()) as { 'dist-tags'?: Record<string, string> };
  const latest = body['dist-tags']?.['latest'];
  if (!latest) throw new Error('registry returned no dist-tags.latest');
  return latest;
}

/** Parse a semver core (major.minor.patch) + optional prerelease; null when unparsable. */
function parseVersion(v: string): { core: [number, number, number]; pre: string } | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(v.trim());
  if (!m) return null;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? '' };
}

/** True when `latest` is strictly newer than `current` (semver-ish; a release beats a prerelease). */
export function isNewer(latest: string, current: string): boolean {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return latest !== current; // unparsable → fall back to plain inequality
  if (a.core[0] !== b.core[0]) return a.core[0] > b.core[0];
  if (a.core[1] !== b.core[1]) return a.core[1] > b.core[1];
  if (a.core[2] !== b.core[2]) return a.core[2] > b.core[2];
  // Equal cores: a release (no prerelease) outranks a prerelease of the same core.
  if (a.pre === b.pre) return false;
  if (!a.pre) return b.pre !== '';
  if (!b.pre) return false;
  return a.pre > b.pre;
}

/** Best-effort detect the package manager that installed this binary. Defaults to npm. */
export function detectPackageManager(): PackageManager {
  const ua = process.env['npm_config_user_agent'] ?? '';
  if (ua.startsWith('pnpm')) return 'pnpm';
  if (ua.startsWith('yarn')) return 'yarn';
  if (ua.startsWith('bun')) return 'bun';
  if (ua.startsWith('npm')) return 'npm';
  let self = '';
  try {
    self = fileURLToPath(import.meta.url).toLowerCase();
  } catch {
    self = '';
  }
  if (self.includes('/pnpm/') || self.includes('\\pnpm\\')) return 'pnpm';
  if (self.includes('/.bun/') || self.includes('\\.bun\\')) return 'bun';
  if (self.includes('/.yarn/') || self.includes('\\.yarn\\')) return 'yarn';
  return 'npm';
}

/** The command that installs `spec` (e.g. `@andrejvysny/symphony@1.2.3`) globally for `pm`. */
export function installCommand(pm: PackageManager, spec: string): { cmd: string; args: string[] } {
  switch (pm) {
    case 'pnpm':
      return { cmd: 'pnpm', args: ['add', '-g', spec] };
    case 'bun':
      return { cmd: 'bun', args: ['add', '-g', spec] };
    case 'yarn':
      return { cmd: 'yarn', args: ['global', 'add', spec] };
    case 'npm':
    default:
      return { cmd: 'npm', args: ['install', '-g', spec] };
  }
}

/** Run `cmd args` inheriting stdio so the package manager's own progress is shown; resolve exit code. */
function runInherit(cmd: string, args: string[]): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' });
    child.on('error', (err) => {
      process.stderr.write(`failed to run ${cmd}: ${err.message}\n`);
      resolve(1);
    });
    child.on('exit', (code) => resolve(code));
  });
}

export interface UpdateArgs {
  flags: Map<string, string | boolean>;
}

/**
 * `symphony update [--check] [--pm <npm|pnpm|bun|yarn>] [--registry <url>]` — check the registry for a
 * newer published version and (unless `--check`) self-install it via the detected package manager.
 */
export async function runUpdate(name: string, current: string, args: UpdateArgs): Promise<void> {
  const registryFlag = args.flags.get('registry');
  const registry = typeof registryFlag === 'string' ? registryFlag : DEFAULT_REGISTRY;
  const checkOnly = args.flags.has('check');

  const pmFlag = args.flags.get('pm');
  let pm: PackageManager;
  if (typeof pmFlag === 'string') {
    if (!(PACKAGE_MANAGERS as readonly string[]).includes(pmFlag)) {
      process.stderr.write(
        `symphony update: unknown --pm "${pmFlag}" (expected ${PACKAGE_MANAGERS.join(', ')})\n`,
      );
      process.exitCode = 1;
      return;
    }
    pm = pmFlag as PackageManager;
  } else {
    pm = detectPackageManager();
  }

  let latest: string;
  try {
    latest = await fetchLatestVersion(name, registry);
  } catch (e) {
    process.stderr.write(
      `symphony update: could not check the latest version: ${(e as Error).message}\n`,
    );
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`current ${current}  ·  latest ${latest}\n`);
  if (!isNewer(latest, current)) {
    process.stdout.write('already up to date.\n');
    return;
  }

  const spec = `${name}@${latest}`;
  const { cmd, args: cmdArgs } = installCommand(pm, spec);
  if (checkOnly) {
    process.stdout.write(`update available → ${latest}\nrun: ${cmd} ${cmdArgs.join(' ')}\n`);
    return;
  }

  process.stdout.write(`updating ${current} → ${latest} via ${cmd} …\n`);
  const code = await runInherit(cmd, cmdArgs);
  if (code === 0) {
    process.stdout.write(`updated to ${latest}. re-run \`symphony\` to use it.\n`);
  } else {
    process.stderr.write(
      `symphony update: ${cmd} exited with code ${code ?? 'null'}. ` +
        `Install manually:\n  ${cmd} ${cmdArgs.join(' ')}\n`,
    );
    process.exitCode = code ?? 1;
  }
}
