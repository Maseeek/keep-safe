import { execFile } from 'node:child_process';
import { access, chmod, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { binPath, installSpec, packageRoot, runningFromNpx } from './paths';
import type { RouteChoice } from './routes';

export const SYSTEMD_UNIT_NAME = 'keep-safe-bridge.service';
export const LAUNCHD_LABEL = 'com.keepsafe.bridge';

export interface CommandResult { ok: boolean; stdout: string; stderr: string }
export type CommandRunner = (command: string, args: string[], timeoutMs?: number) => Promise<CommandResult>;

const defaultRunner: CommandRunner = (command, args, timeoutMs = 10_000) => new Promise(resolve => {
  execFile(command, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 2_000_000 }, (error, stdout, stderr) => {
    resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr) });
  });
});

export interface ServiceOptions {
  directory: string;
  port: number;
  route: RouteChoice;
  allowLocalUrls?: boolean;
  platform?: NodeJS.Platform;
  homeDir?: string;
  serviceDir?: string;
  nodePath?: string;
  exec?: CommandRunner;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  npx?: boolean;
  /** Replaces a service that is running, so a reinstall takes effect now. */
  restart?: boolean;
}

export interface ServiceResult {
  supported: boolean;
  installed: boolean;
  active: boolean;
  manager: 'systemd' | 'launchd' | 'none';
  unitPath?: string;
  message: string;
}

function systemdQuote(value: string): string {
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${escaped}"`;
}
/** Only a command line has variables to escape. In `Environment=` a `$` is a `$`. */
const systemdArgument = (value: string) => systemdQuote(value.replace(/\$/g, '$$$$'));
/** `WorkingDirectory=` takes the rest of its line as the path. A quote would be part
 * of it, and systemd refuses to start a unit whose path does not begin with "/". */
const systemdPath = (value: string) => value.replace(/%/g, '%%');

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function commandArgs(options: ServiceOptions): string[] {
  const runArgs = [
    'run',
    '--config-dir', options.directory,
    '--port', String(options.port),
    '--route', options.route,
    ...(options.allowLocalUrls ? ['--allow-local-urls'] : []),
  ];
  if (options.npx ?? runningFromNpx) {
    // systemd and launchd look a bare name up in their own folders, not in the PATH
    // set below, and never find the npx of a version manager such as nvm.
    return ['/usr/bin/env', 'npx', '--yes', installSpec, ...runArgs];
  }
  return [options.nodePath ?? process.execPath, binPath, ...runArgs];
}

export function serviceUnitPath(options: Pick<ServiceOptions, 'platform' | 'homeDir' | 'serviceDir' | 'env'>): { manager: 'systemd' | 'launchd' | 'none'; path?: string } {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  const explicit = options.serviceDir ?? options.env?.KEEP_SAFE_SERVICE_DIR ?? process.env.KEEP_SAFE_SERVICE_DIR;
  if (platform === 'linux') {
    const dir = explicit || join(options.env?.XDG_CONFIG_HOME || join(home, '.config'), 'systemd', 'user');
    return { manager: 'systemd', path: join(dir, SYSTEMD_UNIT_NAME) };
  }
  if (platform === 'darwin') {
    const dir = explicit || join(home, 'Library', 'LaunchAgents');
    return { manager: 'launchd', path: join(dir, `${LAUNCHD_LABEL}.plist`) };
  }
  return { manager: 'none' };
}

export function renderSystemdUnit(options: ServiceOptions): string {
  const env = options.env ?? process.env;
  const argv = commandArgs(options);
  const envLines = [
    `Environment=${systemdQuote(`PATH=${env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`)}`,
    `Environment=${systemdQuote(`KEEP_SAFE_BROWSER=${env.KEEP_SAFE_BROWSER ?? 'auto'}`)}`,
    ...(env.DISPLAY ? [`Environment=${systemdQuote(`DISPLAY=${env.DISPLAY}`)}`] : []),
    ...(env.XAUTHORITY ? [`Environment=${systemdQuote(`XAUTHORITY=${env.XAUTHORITY}`)}`] : []),
  ];
  return [
    '[Unit]',
    'Description=Keep Safe local browser bridge',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${systemdPath((options.npx ?? runningFromNpx) ? options.directory : packageRoot)}`,
    ...envLines,
    `ExecStart=${argv.map(systemdArgument).join(' ')}`,
    'Restart=on-failure',
    'RestartSec=3',
    'KillMode=mixed',
    'TimeoutStopSec=20',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export function renderLaunchdPlist(options: ServiceOptions): string {
  const env = options.env ?? process.env;
  const argv = commandArgs(options);
  const logPath = join(options.directory, 'service.log');
  const envEntries: Array<[string, string]> = [
    ['PATH', env.PATH ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'],
    ['KEEP_SAFE_BROWSER', env.KEEP_SAFE_BROWSER ?? 'auto'],
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(LAUNCHD_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...argv.map(item => `    <string>${xmlEscape(item)}</string>`),
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xmlEscape((options.npx ?? runningFromNpx) ? options.directory : packageRoot)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...envEntries.flatMap(([key, value]) => [`    <key>${xmlEscape(key)}</key>`, `    <string>${xmlEscape(value)}</string>`]),
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export async function installService(options: ServiceOptions): Promise<ServiceResult> {
  const target = serviceUnitPath(options);
  const exec = options.exec ?? defaultRunner;
  if (target.manager === 'none' || !target.path) {
    return { supported: false, installed: false, active: false, manager: 'none', message: 'User login services are supported on Linux (systemd --user) and macOS (launchd).' };
  }
  await mkdir(dirname(target.path), { recursive: true, mode: 0o700 });
  const content = target.manager === 'systemd' ? renderSystemdUnit(options) : renderLaunchdPlist(options);
  await writeFile(target.path, content, { mode: 0o600 });
  await chmod(target.path, 0o600).catch(() => {});

  if (target.manager === 'systemd') {
    const reload = await exec('systemctl', ['--user', 'daemon-reload']);
    if (!reload.ok) {
      return {
        supported: true, installed: true, active: false, manager: 'systemd', unitPath: target.path,
        message: `Unit written to ${target.path}, but systemd --user is not reachable in this session. Enable it on your desktop with: systemctl --user enable --now ${SYSTEMD_UNIT_NAME}`,
      };
    }
    const enabled = await exec('systemctl', ['--user', 'enable', ...(options.restart ? [] : ['--now']), SYSTEMD_UNIT_NAME], 20_000);
    if (!enabled.ok) {
      return {
        supported: true, installed: true, active: false, manager: 'systemd', unitPath: target.path,
        message: `Unit written to ${target.path}, but systemctl enable failed. Run: systemctl --user enable --now ${SYSTEMD_UNIT_NAME}`,
      };
    }
    // enable --now leaves a running service on its old command line. And one
    // whose bridge was just stopped still counts as running for a moment, then
    // ends, so nothing would start. A restart starts the new unit either way.
    if (options.restart && !(await exec('systemctl', ['--user', 'restart', SYSTEMD_UNIT_NAME], 30_000)).ok) {
      return {
        supported: true, installed: true, active: false, manager: 'systemd', unitPath: target.path,
        message: `Unit written to ${target.path}, but systemctl could not start it. Run: systemctl --user restart ${SYSTEMD_UNIT_NAME}`,
      };
    }
    return {
      supported: true, installed: true, active: true, manager: 'systemd', unitPath: target.path,
      message: `Installed and started systemd user service (${SYSTEMD_UNIT_NAME}). Keep Safe now starts at login and survives agent restarts.`,
    };
  }

  const uid = options.uid ?? process.getuid?.() ?? 501;
  const domain = `gui/${uid}`;
  await exec('launchctl', ['bootout', `${domain}/${LAUNCHD_LABEL}`]).catch(() => ({ ok: false, stdout: '', stderr: '' }));
  const bootstrapped = await exec('launchctl', ['bootstrap', domain, target.path], 20_000);
  if (!bootstrapped.ok) {
    const loaded = await exec('launchctl', ['load', '-w', target.path], 20_000);
    if (!loaded.ok) {
      return {
        supported: true, installed: true, active: false, manager: 'launchd', unitPath: target.path,
        message: `LaunchAgent written to ${target.path}, but launchctl could not load it now. Load it with: launchctl bootstrap ${domain} "${target.path}"`,
      };
    }
  }
  return {
    supported: true, installed: true, active: true, manager: 'launchd', unitPath: target.path,
    message: `Installed and started macOS LaunchAgent (${LAUNCHD_LABEL}). Keep Safe now starts at login and survives agent restarts.`,
  };
}

export async function uninstallService(options: Pick<ServiceOptions, 'platform' | 'homeDir' | 'serviceDir' | 'exec' | 'env' | 'uid'> = {}): Promise<ServiceResult> {
  const target = serviceUnitPath(options);
  const exec = options.exec ?? defaultRunner;
  if (target.manager === 'none' || !target.path) {
    return { supported: false, installed: false, active: false, manager: 'none', message: 'User login services are supported on Linux (systemd --user) and macOS (launchd).' };
  }
  if (target.manager === 'systemd') {
    await exec('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT_NAME], 15_000);
    await unlink(target.path).catch(() => {});
    await exec('systemctl', ['--user', 'daemon-reload']);
    return { supported: true, installed: false, active: false, manager: 'systemd', unitPath: target.path, message: `Removed systemd user service (${SYSTEMD_UNIT_NAME}).` };
  }
  const uid = options.uid ?? process.getuid?.() ?? 501;
  await exec('launchctl', ['bootout', `gui/${uid}/${LAUNCHD_LABEL}`], 15_000);
  await exec('launchctl', ['unload', '-w', target.path], 10_000);
  await unlink(target.path).catch(() => {});
  return { supported: true, installed: false, active: false, manager: 'launchd', unitPath: target.path, message: `Removed macOS LaunchAgent (${LAUNCHD_LABEL}).` };
}

export async function serviceStatus(options: Pick<ServiceOptions, 'platform' | 'homeDir' | 'serviceDir' | 'exec' | 'env' | 'uid'> = {}): Promise<ServiceResult> {
  const target = serviceUnitPath(options);
  const exec = options.exec ?? defaultRunner;
  if (target.manager === 'none' || !target.path) {
    return { supported: false, installed: false, active: false, manager: 'none', message: 'No supported login service manager on this platform.' };
  }
  const installed = await access(target.path).then(() => true, () => false);
  if (!installed) {
    return { supported: true, installed: false, active: false, manager: target.manager, unitPath: target.path, message: 'Background login service is not installed. Run: keep-safe service install' };
  }
  if (target.manager === 'systemd') {
    const active = (await exec('systemctl', ['--user', 'is-active', SYSTEMD_UNIT_NAME])).stdout.trim() === 'active';
    const text = await readFile(target.path, 'utf8').catch(() => '');
    const routeMatch = /--route"?\s+"?([a-z]+)"?/.exec(text);
    const routeNote = routeMatch ? ` (route: ${routeMatch[1]})` : '';
    return {
      supported: true, installed: true, active, manager: 'systemd', unitPath: target.path,
      message: active ? `systemd user service is active${routeNote}.` : `systemd user service is installed${routeNote} but not active.`,
    };
  }
  const uid = options.uid ?? process.getuid?.() ?? 501;
  const listed = await exec('launchctl', ['print', `gui/${uid}/${LAUNCHD_LABEL}`]);
  const active = listed.ok && /state\s*=\s*running|pid\s*=\s*\d+/.test(listed.stdout);
  return {
    supported: true, installed: true, active, manager: 'launchd', unitPath: target.path,
    message: active ? 'macOS LaunchAgent is running.' : 'macOS LaunchAgent is installed but not running.',
  };
}
