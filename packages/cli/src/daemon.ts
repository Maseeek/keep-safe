import { execFile, spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { readExistingConfig, type BridgeConfig } from '../../bridge/src/config';
import { stopTunnel } from '../../bridge/src/tunnel';
import { bridgeHealthy, localJson } from './local';
import { bridgeCli, packageRoot, tsxLoader } from './paths';
import { chooseRoute, stopTailscaleServe, type Route, type RouteChoice } from './routes';

export interface DaemonState { version: 1; pid: number; port: number; startedAt: string; route: Route; /** The Keep Safe release that started it. */ build?: string; /** The route the person asked for, kept across restarts. */ requested?: RouteChoice }
/** A background bridge from an older release is replaced on the next command. */
export const build = (JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { version: string }).version;
export class CliError extends Error {}

const stateFile = (directory: string) => join(directory, 'daemon.json');
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };

export async function readState(directory: string): Promise<DaemonState | undefined> {
  try {
    const value = JSON.parse(await readFile(stateFile(directory), 'utf8')) as DaemonState;
    return value?.version === 1 && Number.isInteger(value.pid) && Number.isInteger(value.port) && typeof value.route?.publicUrl === 'string' ? value : undefined;
  } catch { return undefined; }
}

/** What a process was started with. Undefined when it cannot be told. */
async function commandOf(pid: number): Promise<string | undefined> {
  if (process.platform === 'linux') {
    const text = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => undefined);
    if (text !== undefined) return text.replaceAll('\0', ' ');
  }
  const [command, args] = process.platform === 'win32' ? ['tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']] : ['ps', ['-ww', '-p', String(pid), '-o', 'args=']];
  return new Promise(resolve => {
    execFile(command, args as string[], { timeout: 4000, windowsHide: true }, (error, stdout) => resolve(error ? undefined : String(stdout)));
  });
}
/** Windows names only the program. Elsewhere a bridge of any release is run from this file. */
const bridgeCommand = (command: string) => process.platform === 'win32' ? /\bnode/i.test(command) : /[\\/]bridge[\\/]src[\\/]cli\.ts(?:\s|$)/.test(command);

/** A recorded process number belongs to anything at all after a reboot. Only a
 * process that really is a background bridge may be counted as one or stopped. */
async function isBridge(pid: number): Promise<boolean> {
  const command = alive(pid) ? await commandOf(pid) : undefined;
  return !!command && bridgeCommand(command) && (process.platform === 'win32' || /\s--daemon(?:\s|$)/.test(command));
}

/** The background bridge that holds this folder's lock. A bridge takes the lock
 * before it answers, so the one that answers for this folder is its holder. */
async function lockHolder(directory: string): Promise<number | undefined> {
  try {
    const lock = JSON.parse(await readFile(join(directory, 'bridge.lock'), 'utf8')) as { pid?: number; hostname?: string };
    return typeof lock.pid === 'number' && lock.hostname === hostname() && await isBridge(lock.pid) ? lock.pid : undefined;
  } catch { return undefined; }
}

export async function running(directory: string): Promise<DaemonState | undefined> {
  const state = await readState(directory);
  if (!state || !await isBridge(state.pid) || !await bridgeHealthy(state.port)) return undefined;
  if (state.route.kind !== 'cloudflare') return state;
  // A tunnel address can change while the bridge runs: ask for the current one.
  const live = await bridgeStatus(directory, state.port);
  return { ...state, route: { ...state.route, publicUrl: live?.publicUrl ?? '' } };
}

/** A lock left by a crashed bridge on this computer is safe to clear once its process is gone. */
async function clearDeadLock(directory: string, port: number) {
  const file = join(directory, 'bridge.lock');
  try {
    const text = await readFile(file, 'utf8');
    const lock = JSON.parse(text) as { pid?: number; hostname?: string };
    if (typeof lock.pid !== 'number' || lock.hostname !== hostname()) return;
    if (alive(lock.pid)) {
      // Its number may have gone to another program since. Unless that is certain, it is left.
      const command = await commandOf(lock.pid);
      if (command === undefined || bridgeCommand(command)) return;
    }
    // Another command may have cleared it and started a bridge meanwhile.
    if (!await bridgeHealthy(port) && await readFile(file, 'utf8') === text) await unlink(file);
  } catch { /* No lock, or one that must be left for manual recovery. */ }
}

async function stopProcess(pid: number, patienceMs: number) {
  if (!alive(pid)) return true;
  try { process.kill(pid, 'SIGTERM'); } catch { return true; }
  for (let waited = 0; waited < patienceMs; waited += 200) {
    await new Promise(resolve => setTimeout(resolve, 200));
    if (!alive(pid)) return true;
  }
  return false;
}

/** Stops the bridge. With `pid`, only if that is still the recorded one: another
 * command may have replaced it, and its new bridge is not this command's to stop. */
export async function down(directory: string, options: { keepRoute?: boolean; pid?: number } = {}): Promise<boolean> {
  const state = await readState(directory);
  if (options.pid !== undefined && state?.pid !== options.pid) return false;
  const pid = state && await isBridge(state.pid) ? state.pid
    // A bridge that is not the recorded one can still hold this folder.
    : options.pid === undefined ? await lockHolder(directory) : undefined;
  if (pid !== undefined && !await stopProcess(pid, 15_000)) throw new CliError('The bridge is still finishing a browser session. Try again in a moment.');
  if (!state) return pid !== undefined;
  if (!options.keepRoute) await stopTunnel(directory);
  if (state.route.servePort && !options.keepRoute) await stopTailscaleServe(state.route.servePort);
  await unlink(stateFile(directory)).catch(() => {});
  return pid !== undefined;
}

/** Several agents can start Keep Safe at the same moment. One of their bridges
 * gets the folder's lock. The others' commands wait until it is recorded and use it. */
async function startedElsewhere(directory: string, port: number): Promise<DaemonState | undefined> {
  for (let waited = 0; waited < 20_000; waited += 200) {
    const holder = await lockHolder(directory);
    if (holder === undefined) return undefined;
    const state = await running(directory);
    if (state?.pid === holder) return state.port === port ? state : undefined;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return undefined;
}

/** Recorded as soon as the bridge answers, so other commands find it while its
 * tunnel is still opening. Its address is read from the bridge, never from here. */
async function record(directory: string, state: DaemonState) {
  const temporary = `${stateFile(directory)}.${state.pid}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, stateFile(directory));
  } finally { await unlink(temporary).catch(() => {}); }
}

export interface UpOptions { directory: string; port?: number; route?: RouteChoice; restart?: boolean; allowLocalUrls?: boolean; log?: (line: string) => void }

/** Starts the bridge in the background, or returns the one already running. */
export async function up(options: UpOptions): Promise<{ state: DaemonState; started: boolean }> {
  const { directory } = options;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const previous = await readState(directory);
  const live = await running(directory);
  const sameSettings = live && live.build === build && (!options.port || options.port === live.port) && (!options.route || options.route === (live.requested ?? 'auto'));
  if (live && sameSettings && !options.restart) return { state: live, started: false };
  if (previous) await down(directory, { keepRoute: true, pid: previous.pid });
  const port = options.port ?? previous?.port ?? Number(process.env.KEEP_SAFE_PORT ?? 4318);
  const other = await startedElsewhere(directory, port);
  if (other) return { state: other, started: false };
  if (await bridgeHealthy(port)) throw new CliError(`Another Keep Safe bridge already uses port ${port}. Stop it first, or pick another port with --port.`);
  await clearDeadLock(directory, port);
  // Keep the previous kind of route across restarts unless asked to change.
  const preset = ['auto', 'tailscale', 'cloudflare', 'local'].includes(process.env.KEEP_SAFE_ROUTE ?? '') ? process.env.KEEP_SAFE_ROUTE as RouteChoice : undefined;
  const choice: RouteChoice = options.route ?? preset ?? previous?.requested ?? 'auto';
  const route = await chooseRoute(choice, port, directory, options.log);
  if (previous?.route.servePort && previous.route.servePort !== route.servePort) await stopTailscaleServe(previous.route.servePort);
  if (route.kind !== 'cloudflare') await stopTunnel(directory);
  const args = ['--import', tsxLoader(), bridgeCli, '--daemon', '--port', String(port), '--config-dir', directory, '--app-url', route.appUrl,
    ...(route.tunnelBinary ? ['--tunnel', route.tunnelBinary] : ['--public-url', route.publicUrl]),
    ...(route.listen.length ? ['--listen', route.listen.join(',')] : []),
    ...(route.allowOrigins.length ? ['--allow-origin', route.allowOrigins.join(',')] : []),
    ...(route.tailnetHttp ? ['--tailnet-http'] : []),
    ...(options.allowLocalUrls ? ['--allow-local-urls'] : [])];
  const logFile = join(directory, 'bridge.log');
  const log = openSync(logFile, 'w', 0o600);
  let pid: number | undefined;
  try {
    // The background bridge opens the owner's installed Chrome where that is
    // known to work, unless they chose otherwise.
    const child = spawn(process.execPath, args, { cwd: packageRoot, detached: true, stdio: ['ignore', log, log], windowsHide: true, env: { ...process.env, KEEP_SAFE_BROWSER: process.env.KEEP_SAFE_BROWSER ?? 'auto' } });
    child.unref();
    pid = child.pid;
  } finally { closeSync(log); }
  await chmod(logFile, 0o600).catch(() => {});
  if (!pid) throw new CliError('The bridge could not be started.');
  for (let attempt = 0; attempt < 100; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 200));
    // The bridge that answers may be one another command started, while ours is
    // still on its way to finding the folder locked.
    if (await bridgeHealthy(port) && await lockHolder(directory) === pid) {
      const state: DaemonState = { version: 1, pid, port, startedAt: new Date().toISOString(), route, build, requested: choice };
      await record(directory, state);
      if (route.kind === 'cloudflare') {
        // The tunnel opens a few seconds after the bridge. Wait for its address.
        for (let wait = 0; wait < 120 && alive(pid); wait++) {
          const live = await bridgeStatus(directory, port);
          if (live?.publicUrl) { route.publicUrl = live.publicUrl; break; }
          if (live?.link === 'failed') break;
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        if (!route.publicUrl) route.notes = ['The secure link for the phone has not opened yet. Check the internet connection. Keep Safe keeps trying; run "keep-safe status" to see when it is ready.', ...route.notes];
      }
      if (route.kind === 'cloudflare') await record(directory, state);
      return { state, started: true };
    }
    if (!alive(pid)) break;
  }
  if (!alive(pid)) {
    const winner = await startedElsewhere(directory, port);
    if (winner) return { state: winner, started: false };
  }
  const reason = (await readFile(logFile, 'utf8').catch(() => '')).trim().split('\n').slice(-3).join(' ');
  if (alive(pid)) await stopProcess(pid, 5000);
  throw new CliError(`The bridge did not start. ${reason || 'Check that the port is free.'}`);
}

/** Runs the bridge in the foreground for a service supervisor (systemd --user / launchd),
 * keeping daemon.json updated so normal CLI commands (`status`, `pair`, `mcp`) attach cleanly. */
export async function runForeground(options: UpOptions): Promise<number> {
  const { directory } = options;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const previous = await readState(directory);
  if (previous) await down(directory, { keepRoute: true, pid: previous.pid }).catch(() => {});
  const port = options.port ?? previous?.port ?? Number(process.env.KEEP_SAFE_PORT ?? 4318);
  await clearDeadLock(directory, port);
  const preset = ['auto', 'tailscale', 'cloudflare', 'local'].includes(process.env.KEEP_SAFE_ROUTE ?? '') ? process.env.KEEP_SAFE_ROUTE as RouteChoice : undefined;
  const choice: RouteChoice = options.route ?? preset ?? previous?.requested ?? 'auto';
  const route = await chooseRoute(choice, port, directory, options.log);
  if (previous?.route.servePort && previous.route.servePort !== route.servePort) await stopTailscaleServe(previous.route.servePort);
  if (route.kind !== 'cloudflare') await stopTunnel(directory);
  const args = ['--import', tsxLoader(), bridgeCli, '--daemon', '--port', String(port), '--config-dir', directory, '--app-url', route.appUrl,
    ...(route.tunnelBinary ? ['--tunnel', route.tunnelBinary] : ['--public-url', route.publicUrl]),
    ...(route.listen.length ? ['--listen', route.listen.join(',')] : []),
    ...(route.allowOrigins.length ? ['--allow-origin', route.allowOrigins.join(',')] : []),
    ...(route.tailnetHttp ? ['--tailnet-http'] : []),
    ...(options.allowLocalUrls ? ['--allow-local-urls'] : [])];
  const child = spawn(process.execPath, args, {
    cwd: packageRoot,
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, KEEP_SAFE_BROWSER: process.env.KEEP_SAFE_BROWSER ?? 'auto' },
  });
  if (!child.pid) throw new CliError('The bridge could not be started.');
  let stopping = false;
  const forward = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    try { child.kill(signal); } catch { /* Already stopped. */ }
  };
  const onSigint = () => forward('SIGINT');
  const onSigterm = () => forward('SIGTERM');
  const onSighup = () => forward('SIGHUP');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  process.on('SIGHUP', onSighup);

  const exited = new Promise<number>(resolve => {
    child.once('error', () => resolve(1));
    // Ended by a signal nobody here sent, such as when memory ran out, it has
    // failed: the service manager starts it again only if this says so.
    child.once('exit', code => resolve(code ?? (stopping ? 0 : 1)));
  });
  const pid = child.pid;
  let stateWritten = false;
  // Record daemon.json as soon as the bridge starts answering loopback health.
  void (async () => {
    for (let attempt = 0; attempt < 100 && !stopping && alive(pid); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 200));
      if (await bridgeHealthy(port) && await lockHolder(directory) === pid) {
        const state: DaemonState = { version: 1, pid, port, startedAt: new Date().toISOString(), route, build, requested: choice };
        await record(directory, state).catch(() => {});
        stateWritten = true;
        if (route.kind === 'cloudflare') {
          for (let wait = 0; wait < 120 && !stopping && alive(pid); wait++) {
            const live = await bridgeStatus(directory, port);
            if (live?.publicUrl) { route.publicUrl = live.publicUrl; break; }
            if (live?.link === 'failed') break;
            await new Promise(resolve => setTimeout(resolve, 500));
          }
        }
        if (route.kind === 'cloudflare' && !stopping && alive(pid)) await record(directory, state).catch(() => {});
        break;
      }
    }
  })();

  try {
    return await exited;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    process.off('SIGHUP', onSighup);
    if (stateWritten) {
      const current = await readState(directory);
      if (current?.pid === pid) await unlink(stateFile(directory)).catch(() => {});
    }
  }
}

export async function ownerConfig(directory: string): Promise<BridgeConfig> {
  return readExistingConfig(directory);
}

export interface BridgeStatus { phones: number; notifications: number; browserAvailable: boolean; browser?: 'chrome' | 'bundled'; /** Present when the owner signs in on a private display without remote debugging. */ signIn?: 'xvfb' | 'xephyr'; version?: string; link?: string; publicUrl?: string }
export async function bridgeStatus(directory: string, port: number): Promise<BridgeStatus | undefined> {
  try {
    const config = await ownerConfig(directory);
    const result = await localJson<BridgeStatus>(port, '/api/status', { token: config.agentToken });
    return result.status === 200 ? result.data : undefined;
  } catch { return undefined; }
}
