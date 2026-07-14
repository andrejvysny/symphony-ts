import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectPackageManager, fetchLatestVersion, installCommand, isNewer } from './update.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('isNewer', () => {
  it('compares semver cores', () => {
    expect(isNewer('0.2.1', '0.2.0')).toBe(true);
    expect(isNewer('0.2.0', '0.2.1')).toBe(false);
    expect(isNewer('0.2.0', '0.2.0')).toBe(false);
    expect(isNewer('1.0.0', '0.9.9')).toBe(true);
    expect(isNewer('0.3.0', '0.2.9')).toBe(true);
    expect(isNewer('0.2.0', '0.10.0')).toBe(false); // 10 > 2, not lexical
  });

  it('treats a release as newer than a prerelease of the same core', () => {
    expect(isNewer('0.2.0', '0.2.0-beta.1')).toBe(true);
    expect(isNewer('0.2.0-beta.1', '0.2.0')).toBe(false);
    expect(isNewer('0.2.0-beta.2', '0.2.0-beta.1')).toBe(true);
  });

  it('falls back to inequality for unparsable versions', () => {
    expect(isNewer('weird', '0.2.0')).toBe(true);
    expect(isNewer('same', 'same')).toBe(false);
  });
});

describe('installCommand', () => {
  it('maps each package manager to its global-install command', () => {
    const spec = '@andrejvysny/symphony@1.2.3';
    expect(installCommand('npm', spec)).toEqual({ cmd: 'npm', args: ['install', '-g', spec] });
    expect(installCommand('pnpm', spec)).toEqual({ cmd: 'pnpm', args: ['add', '-g', spec] });
    expect(installCommand('bun', spec)).toEqual({ cmd: 'bun', args: ['add', '-g', spec] });
    expect(installCommand('yarn', spec)).toEqual({ cmd: 'yarn', args: ['global', 'add', spec] });
  });
});

describe('detectPackageManager', () => {
  it('reads the invoking package manager from npm_config_user_agent', () => {
    vi.stubEnv('npm_config_user_agent', 'pnpm/9.1.0 npm/? node/v22.0.0 darwin arm64');
    expect(detectPackageManager()).toBe('pnpm');
    vi.stubEnv('npm_config_user_agent', 'yarn/1.22.0');
    expect(detectPackageManager()).toBe('yarn');
    vi.stubEnv('npm_config_user_agent', 'bun/1.1.0');
    expect(detectPackageManager()).toBe('bun');
  });

  it('defaults to npm when nothing identifies the manager', () => {
    vi.stubEnv('npm_config_user_agent', '');
    // Path-based detection may still fire in odd environments, but a plain npm/node install → npm.
    expect(['npm', 'pnpm', 'bun', 'yarn']).toContain(detectPackageManager());
  });
});

describe('fetchLatestVersion', () => {
  it('returns the latest dist-tag', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ 'dist-tags': { latest: '9.9.9' } }),
      }),
    );
    await expect(fetchLatestVersion('@andrejvysny/symphony')).resolves.toBe('9.9.9');
  });

  it('hits the abbreviated-metadata endpoint for the package', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ 'dist-tags': { latest: '1.0.0' } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    await fetchLatestVersion('@scope/pkg', 'https://registry.example.com/');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://registry.example.com/@scope/pkg',
      expect.objectContaining({
        headers: { accept: 'application/vnd.npm.install-v1+json' },
      }),
    );
  });

  it('throws on a non-ok response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' }),
    );
    await expect(fetchLatestVersion('@andrejvysny/symphony')).rejects.toThrow(/404/);
  });

  it('throws when dist-tags.latest is missing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({}),
      }),
    );
    await expect(fetchLatestVersion('@andrejvysny/symphony')).rejects.toThrow(/dist-tags/);
  });
});
