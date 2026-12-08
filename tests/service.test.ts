import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  installService,
  LAUNCHD_LABEL,
  renderLaunchdPlist,
  renderSystemdUnit,
  serviceStatus,
  SYSTEMD_UNIT_NAME,
  uninstallService,
  type CommandRunner,
} from '../packages/cli/src/service';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); });

async function freePort() {
  const server = createServer();
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  await new Promise(done => server.close(done));
  return port;
}

describe('persistent login service (#20)', () => {
  it('renders a systemd --user unit with private escaping and no secrets', () => {
    const unit = renderSystemdUnit({
      directory: '/tmp/my "dir"/$keep-safe',
      port: 4318,
      route: 'tailscale',
      nodePath: '/usr/bin/node',
      npx: false,
      env: { PATH: '/usr/bin:/bin', DISPLAY: ':1' },
    });
    expect(unit).toContain('[Unit]');
    expect(unit).toContain('[Service]');
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('ExecStart="/usr/bin/node"');
    expect(unit).toContain('"run" "--config-dir" "/tmp/my \\"dir\\"/$$keep-safe" "--port" "4318" "--route" "tailscale"');
    expect(unit).toContain('Environment="DISPLAY=:1"');
    expect(unit).toContain('WantedBy=default.target');
  });

  it('uses npx in unit files when running from a temporary _npx cache', () => {
    const unit = renderSystemdUnit({ directory: '/tmp/ks', port: 4318, route: 'auto', npx: true, env: { PATH: '/usr/bin' } });
    // systemd and launchd find no npx of a version manager by its name alone.
    expect(unit).toContain('ExecStart="/usr/bin/env" "npx" "--yes" "github:Maseeek/keep-safe" "run"');
    const plist = renderLaunchdPlist({ directory: '/tmp/ks', port: 4318, route: 'auto', npx: true, env: { PATH: '/usr/bin' } });
    expect(plist).toMatch(/<array>\s*<string>\/usr\/bin\/env<\/string>\s*<string>npx<\/string>/);
    expect(plist).toContain('<string>github:Maseeek/keep-safe</string>');
  });

  it('writes a unit systemd accepts, whatever is in its paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keep-safe-unit-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    for (const [index, options] of [
      { directory: '/tmp', npx: true },
      { directory: '/tmp/my dir/100%/$keep', npx: true },
      { directory: '/tmp', npx: false, nodePath: process.execPath },
    ].entries()) {
      const unit = renderSystemdUnit({ port: 4318, route: 'auto', env: { PATH: '/opt/$tools/bin:/usr/bin', XAUTHORITY: '/run/100%/auth' }, ...options });
      // Not a quoted value: systemd takes the quote for the first character of the path and refuses the unit.
      expect(unit).toContain(`WorkingDirectory=${options.npx ? options.directory.replace('%', '%%') : resolve('.')}\n`);
      // A dollar sign means something only in a command.
      expect(unit).toContain('Environment="PATH=/opt/$tools/bin:/usr/bin"\n');
      expect(unit).toContain('Environment="XAUTHORITY=/run/100%%/auth"\n');
      const path = join(root, `keep-safe-check-${index}.service`);
      await writeFile(path, unit);
      const checked = await new Promise<string | undefined>(done => execFile('systemd-analyze', ['--user', 'verify', path], { timeout: 20_000 }, (error, stdout, stderr) => done((error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? undefined : String(stdout) + String(stderr))));
      if (checked !== undefined) expect(checked).not.toMatch(/keep-safe-check[^\n]*(?:not absolute|fatal error|bad unit file|not executable)/);
    }
  });

  it('renders a launchd plist with XML escaping and RunAtLoad', () => {
    const plist = renderLaunchdPlist({
      directory: '/Users/test/keep & safe <dir>',
      port: 4399,
      route: 'tailscale',
      nodePath: '/opt/node/bin/node',
      npx: false,
      env: { PATH: '/opt/node/bin:/usr/bin' },
    });
    expect(plist).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    expect(plist).toContain('<string>/Users/test/keep &amp; safe &lt;dir&gt;</string>');
    expect(plist).toContain('<key>RunAtLoad</key>');
    expect(plist).toContain('<true/>');
    expect(plist).toContain('<key>SuccessfulExit</key>');
  });

  it('installs, inspects, and uninstalls a systemd --user service in an isolated directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keep-safe-svc-linux-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const calls: string[][] = [];
    const exec: CommandRunner = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args.includes('is-active')) return { ok: true, stdout: 'active\n', stderr: '' };
      return { ok: true, stdout: '', stderr: '' };
    };

    const before = await serviceStatus({ platform: 'linux', serviceDir: root, exec });
    expect(before).toMatchObject({ supported: true, installed: false, active: false, manager: 'systemd' });

    const installed = await installService({
      directory: join(root, 'config'),
      port: 4318,
      route: 'tailscale',
      platform: 'linux',
      serviceDir: root,
      exec,
      npx: false,
    });
    expect(installed).toMatchObject({ supported: true, installed: true, active: true, manager: 'systemd' });
    expect(installed.unitPath).toBe(join(root, SYSTEMD_UNIT_NAME));
    expect((await stat(installed.unitPath!)).mode & 0o077).toBe(0);
    expect(await readFile(installed.unitPath!, 'utf8')).toContain('--route" "tailscale"');
    expect(calls).toContainEqual(['systemctl', '--user', 'daemon-reload']);
    expect(calls).toContainEqual(['systemctl', '--user', 'enable', '--now', SYSTEMD_UNIT_NAME]);

    const current = await serviceStatus({ platform: 'linux', serviceDir: root, exec });
    expect(current).toMatchObject({ installed: true, active: true, manager: 'systemd' });
    expect(current.message).toContain('tailscale');

    const removed = await uninstallService({ platform: 'linux', serviceDir: root, exec });
    expect(removed).toMatchObject({ installed: false, active: false });
    expect(calls).toContainEqual(['systemctl', '--user', 'disable', '--now', SYSTEMD_UNIT_NAME]);
    await expect(stat(installed.unitPath!)).rejects.toThrow();
  });

  it('replaces a running systemd service on reinstall, so the new port and route take effect', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keep-safe-svc-reinstall-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    // A stand-in for systemd: start, and enable --now, leave a running unit as it is.
    let loaded = '';
    let running: string | undefined = 'ExecStart=old --port 4318 --route tailscale';
    const exec: CommandRunner = async (_cmd, args) => {
      if (args.includes('daemon-reload')) loaded = await readFile(join(root, SYSTEMD_UNIT_NAME), 'utf8');
      if (args.includes('--now') || args.includes('start')) running ??= loaded;
      if (args.includes('restart')) running = loaded;
      return { ok: true, stdout: '', stderr: '' };
    };
    const installed = await installService({ directory: join(root, 'config'), port: 4319, route: 'local', platform: 'linux', serviceDir: root, exec, npx: false, restart: true });
    expect(installed).toMatchObject({ installed: true, active: true, manager: 'systemd' });
    expect(running).toBe(loaded);
    expect(running).toContain('"4319"');
  });

  it('installs, inspects, and uninstalls a macOS launchd LaunchAgent in an isolated directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keep-safe-svc-mac-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const calls: string[][] = [];
    const exec: CommandRunner = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === 'print') return { ok: true, stdout: 'state = running\npid = 999\n', stderr: '' };
      return { ok: true, stdout: '', stderr: '' };
    };

    const installed = await installService({
      directory: join(root, 'config'),
      port: 4318,
      route: 'auto',
      platform: 'darwin',
      serviceDir: root,
      uid: 501,
      exec,
      npx: false,
    });
    expect(installed).toMatchObject({ supported: true, installed: true, active: true, manager: 'launchd' });
    expect(calls).toContainEqual(['launchctl', 'bootstrap', 'gui/501', join(root, `${LAUNCHD_LABEL}.plist`)]);

    const current = await serviceStatus({ platform: 'darwin', serviceDir: root, uid: 501, exec });
    expect(current).toMatchObject({ installed: true, active: true, manager: 'launchd' });

    const removed = await uninstallService({ platform: 'darwin', serviceDir: root, uid: 501, exec });
    expect(removed).toMatchObject({ installed: false, active: false });
    await expect(stat(installed.unitPath!)).rejects.toThrow();
  });

  it('runs the bridge in the foreground (`keep-safe run`), writes daemon.json, and cleans up on SIGTERM', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keep-safe-run-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const port = await freePort();
    const bin = resolve('bin/keep-safe.mjs');
    const child = spawn(process.execPath, [bin, 'run', '--config-dir', directory, '--port', String(port), '--route', 'local'], {
      env: { ...process.env, KEEP_SAFE_ROUTE: 'local' },
      stdio: 'ignore',
    });
    cleanup.push(async () => { if (child.exitCode === null) child.kill('SIGTERM'); });

    await expect.poll(async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`);
        return res.status;
      } catch { return 0; }
    }, { timeout: 20_000 }).toBe(200);

    await expect.poll(async () => {
      try { return JSON.parse(await readFile(join(directory, 'daemon.json'), 'utf8')).port; } catch { return 0; }
    }, { timeout: 10_000 }).toBe(port);

    const exited = new Promise<number | null>(done => child.once('exit', code => done(code)));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
  }, 45_000);

  it('ends with a failure when its bridge is killed, so the service manager starts it again', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keep-safe-run-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const port = await freePort();
    const child = spawn(process.execPath, [resolve('bin/keep-safe.mjs'), 'run', '--config-dir', directory, '--port', String(port), '--route', 'local'], {
      env: { ...process.env, KEEP_SAFE_ROUTE: 'local' },
      stdio: 'ignore',
    });
    cleanup.push(async () => { if (child.exitCode === null) child.kill('SIGTERM'); });
    const recorded = async () => { try { return JSON.parse(await readFile(join(directory, 'daemon.json'), 'utf8')).pid as number; } catch { return 0; } };
    await expect.poll(recorded, { timeout: 30_000 }).toBeGreaterThan(0);
    const exited = new Promise<number | null>(done => child.once('exit', code => done(code)));
    // What the kernel does when memory runs out. The unit restarts on failure only.
    process.kill(await recorded(), 'SIGKILL');
    expect(await exited).toBe(1);
  }, 45_000);
});
