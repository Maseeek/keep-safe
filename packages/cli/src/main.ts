import { spawn } from 'node:child_process';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { browserAvailable } from '../../bridge/src/browser';
import { ConfigError } from '../../bridge/src/config';
import { connectionPort } from '../../bridge/src/connection-options';
import { BridgeAuthError, BridgeClient } from '../../mcp/src/client';
import { createMcpServer, type LoginClient } from '../../mcp/src/server';
import { mcpSnippet, registerAgents, type Registration } from './agents';
import { bridgeStatus, CliError, down, foregroundBridge, keepSettings, markStopped, ownerConfig, readState, runForeground, running, startWith, stoppedByOwner, up, type DaemonState } from './daemon';
import { invite, openInBrowser, waitForPhone, type Invitation } from './pairing';
import { bridgeCli, configDirectory, tsxLoader } from './paths';
import { qrHtml, terminalQr } from './qr';
import { tailscaleState, type RouteChoice } from './routes';
import { installService, serviceStatus, uninstallService, type ServiceResult } from './service';

const help = `Keep Safe: sign in to websites for your coding agents, from your phone.

Usage: keep-safe <command> [options]

Getting started
  setup            Install the browser, start Keep Safe, add it to your agents, and show a pairing QR code
  pair             Show a new QR code to pair a phone (or another phone)

Running
  up               Start Keep Safe in the background (also happens automatically)
  down             Stop it
  status           Show whether it is running, the phone address and paired phones
  service          Install, check, or remove a login background service (systemd / launchd)
  mcp              Run the MCP server for an agent (starts Keep Safe if needed)

Checks
  doctor           Diagnose the connection
  rehearse         Practise a handoff with a harmless test page
  rotate-keys      Replace keys (stop Keep Safe first)

Options
  --route auto|tailscale|local   How your phone reaches this computer (default auto: a secure public link)
  --port NUMBER          Local port (default 4318)
  --config-dir PATH      Where keys and state live (default ~/.keep-safe)
  --restart              Restart even if already running
  --no-open              Do not open the QR page in a desktop browser
  --no-wait              Print the QR code and return without waiting for the phone
  --html FILE            Also write the QR code as a self-contained HTML page, for clients
                         that show HTML inline (T3 Code's html_render, for example)
  --no-agents            setup: do not register the MCP server with agent CLIs
  --no-service           setup: do not install a login background service (systemd / launchd)
  --agents LIST          setup: only these agent CLIs (claude,codex)
  --json                 Machine-readable output

By default any phone can pair with one scan, on any network. Nothing is installed on the phone.
Use --route tailscale to keep the connection inside your own Tailscale network instead.
Docs: https://github.com/Maseeek/keep-safe#readme`;

const valued = new Set(['--route', '--port', '--config-dir', '--agents', '--html']);
const switches = new Set(['--restart', '--no-open', '--no-wait', '--no-agents', '--no-service', '--json', '--allow-local-urls']);

function parse(args: string[]) {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (switches.has(flag)) flags.add(flag);
    else if (valued.has(flag) && args[index + 1] && !args[index + 1].startsWith('--')) values.set(flag, args[++index]);
    else throw new CliError(`Unknown or incomplete option ${flag}. Run keep-safe help.`);
  }
  const route = values.get('--route');
  if (route && !['auto', 'tailscale', 'cloudflare', 'local'].includes(route)) throw new CliError('Choose a route: auto, tailscale, cloudflare or local.');
  return {
    directory: configDirectory(values.get('--config-dir')),
    port: values.has('--port') ? connectionPort(values.get('--port')!) : undefined,
    route: route as RouteChoice | undefined,
    agents: values.get('--agents')?.split(',').map(item => item.trim()).filter(Boolean),
    html: values.has('--html') ? resolve(values.get('--html')!) : undefined,
    flags,
  };
}
type Options = ReturnType<typeof parse>;

const routeLabel = (state: DaemonState) => ({
  'tailscale-https': 'Tailscale (private, HTTPS)', tailscale: 'Tailscale (private)', cloudflare: 'secure public link', local: 'this computer only',
})[state.route.kind];

async function ensureBrowser(log: (line: string) => void): Promise<boolean> {
  if (await browserAvailable()) return true;
  log('Installing the Chromium browser Keep Safe drives (one time, about 150 MB)...');
  const require = createRequire(import.meta.url);
  const cli = join(dirname(require.resolve('playwright/package.json')), 'cli.js');
  const code = await new Promise<number>(resolve => {
    // Installer output goes to stderr so --json output stays clean.
    const child = spawn(process.execPath, [cli, 'install', 'chromium'], { stdio: ['ignore', 2, 2] });
    child.on('error', () => resolve(1));
    child.on('exit', status => resolve(status ?? 1));
  });
  return code === 0 && browserAvailable();
}

const address = (state: DaemonState) => state.route.publicUrl || 'still opening';

function printInvitation(invitation: Invitation, opened: boolean) {
  const minutes = Math.max(1, Math.round((Date.parse(invitation.expiresAt) - Date.now()) / 60_000));
  console.log(`\nPAIR YOUR PHONE   (one scan, valid ${minutes} minutes)\n\n${terminalQr(invitation.link)}\n`);
  console.log('  Scan the QR code with your phone camera. That is the whole setup.\n');
  console.log(`  QR code page (open on this computer${opened ? ', already opened in your browser' : ''}):\n  ${invitation.desktopUrl}\n`);
  console.log(`  Pairing link (open on the phone instead of scanning):\n  ${invitation.link}`);
}

async function pairFlow(options: Options, state: DaemonState, wait: boolean) {
  const invitation = await invite(options.directory, state);
  const opened = !options.flags.has('--no-open') && openInBrowser(invitation.desktopUrl);
  // Owner-only file: it holds a live one-time code, never a key.
  if (options.html) {
    await writeFile(options.html, qrHtml(invitation.link, invitation.expiresAt), { mode: 0o600 });
    await chmod(options.html, 0o600);
  }
  const html = options.html ? { html: options.html } : {};
  if (options.flags.has('--json')) return { invitation, opened, ...html };
  printInvitation(invitation, opened);
  if (options.html) console.log(`\n  QR code as an HTML page (show it inline if your client can render HTML):\n  ${options.html}`);
  if (wait) {
    console.log('\nWaiting for your phone... (Ctrl+C to stop waiting; the code stays valid)');
    const result = await waitForPhone(state, invitation);
    console.log(result.state === 'claimed' ? `\nPaired: ${result.name ?? 'your phone'}. You can close this.` : '\nThe code expired before a phone used it. Run keep-safe pair for a new one.');
  }
  return { invitation, opened, ...html };
}

function agentLine(result: Registration) {
  return `${result.agent}: ${result.status === 'added' ? 'added' : result.status === 'present' ? 'already set up' : result.status === 'missing' ? 'not installed' : `could not be added${result.detail ? ` (${result.detail})` : ''}`}`;
}

async function setup(options: Options) {
  const json = options.flags.has('--json');
  const say = (line: string) => { if (!json) console.log(line); };
  const browser = await ensureBrowser(line => (json ? console.error(line) : console.log(line)));
  const { state, started } = await up({ directory: options.directory, port: options.port, route: options.route, restart: options.flags.has('--restart'), allowLocalUrls: options.flags.has('--allow-local-urls'), log: line => console.error(line) });
  say(`Keep Safe ${started ? 'is now running' : 'was already running'} in the background.\n`);
  say(`  Phone address   ${address(state)}   (${routeLabel(state)})`);
  if (!browser) say('  Browser         Chromium could not be installed. Run: npx playwright install chromium');
  let service: ServiceResult | undefined;
  if (!options.flags.has('--no-service') && process.env.KEEP_SAFE_ROUTE !== 'local' && options.route !== 'local') {
    service = await installService({
      directory: options.directory,
      port: state.port,
      route: state.requested ?? 'auto',
      allowLocalUrls: options.flags.has('--allow-local-urls'),
    }).catch(() => undefined);
    if (service?.supported) say(`  Login service   ${service.active ? 'installed and active (survives reboots & agent restarts)' : service.message}`);
  }
  const agents = options.flags.has('--no-agents') ? [] : await registerAgents(options.directory, options.agents);
  if (agents.length) say(`  Agents          ${agents.map(agentLine).join(' · ')}`);
  const snippet = await mcpSnippet(options.directory);
  const status = await bridgeStatus(options.directory, state.port);
  const { invitation, opened, html } = await pairFlow(options, state, false);
  if (json) { console.log(JSON.stringify({ running: true, started, port: state.port, route: state.route, browser, ...(service ? { service } : {}), agents, phones: status?.phones ?? 0, invitation, opened, ...(html ? { html } : {}), mcp: JSON.parse(snippet) }, null, 2)); return; }
  for (const note of state.route.notes) console.log(`\n  Note: ${note}`);
  console.log(`\nOther MCP clients (Cursor, T3 Code, Antigravity and so on) can use this configuration:\n${snippet}`);
  console.log('\nNext: scan the QR code. Then ask an agent to "use Keep Safe to sign in to a website" to try it, or run: keep-safe rehearse');
  console.log(`\nIf you are an AI agent running this for someone: they cannot see this terminal. Give them this link to click, and tell them to scan the QR code on that page with their phone camera. If your client can show HTML inline, run keep-safe pair --no-wait --no-open --html FILE and show them that file instead:\n${invitation.desktopUrl}`);
}

async function status(options: Options) {
  const state = await running(options.directory);
  const phones = state ? await bridgeStatus(options.directory, state.port) : undefined;
  const service = process.env.KEEP_SAFE_ROUTE === 'local' ? undefined : await serviceStatus().catch(() => undefined);
  const tailscale = state?.route.kind === 'cloudflare' && process.env.KEEP_SAFE_ROUTE !== 'local' ? await tailscaleState().catch(() => undefined) : undefined;
  if (options.flags.has('--json')) { console.log(JSON.stringify({ running: !!state, ...(state ? { port: state.port, route: state.route, startedAt: state.startedAt, ...phones } : {}), ...(service?.installed ? { service } : {}) }, null, 2)); return; }
  if (!state) { console.log('Keep Safe is not running. Start it with: keep-safe up'); return; }
  console.log(`Keep Safe is running (since ${new Date(state.startedAt).toLocaleString()}).\n\n  Phone address   ${address(state)}   (${routeLabel(state)})\n  Local address   http://127.0.0.1:${state.port}\n  Paired phones   ${phones?.phones ?? 'unknown'}${phones && !phones.phones ? '   (run keep-safe pair)' : ''}\n  Notifications   ${phones ? `${phones.notifications} phone${phones.notifications === 1 ? '' : 's'}` : 'unknown'}\n  Browser         ${phones?.browserAvailable === false ? 'missing (run keep-safe setup)' : phones?.browser === 'chrome' ? (phones.signIn === 'xvfb' ? 'Google Chrome, hidden; you sign in without remote debugging' : phones.signIn === 'xephyr' ? 'Google Chrome, in a "Keep Safe sign-in" window; you sign in without remote debugging' : 'Google Chrome, as a window on this computer') : phones?.browser === 'bundled' ? 'built-in, hidden' : 'ready'}${service?.installed ? `\n  Login service   ${service.active ? 'active' : 'installed (inactive)'} (${service.manager})` : ''}`);
  if (tailscale?.https) console.log('\n  Tip: Tailscale HTTPS is ready on this computer. For a permanent £0 address that survives reboots, run: keep-safe service install --route tailscale');
  for (const note of state.route.notes) console.log(`\n  Note: ${note}`);
}

async function serviceCommand(action: string | undefined, rest: string[]) {
  const sub = action && !action.startsWith('--') ? action : 'status';
  const options = parse(action && !action.startsWith('--') ? rest : [action, ...rest].filter((item): item is string => Boolean(item)));
  const json = options.flags.has('--json');
  let result: ServiceResult;
  if (sub === 'install') {
    const previous = await readState(options.directory);
    const { port, route } = await startWith(options.directory, options, previous);
    await mkdir(options.directory, { recursive: true, mode: 0o700 });
    await keepSettings(options.directory, options);
    // Stop any standalone bridge before systemd/launchd starts the managed one.
    if (previous) await down(options.directory, { keepRoute: route === 'cloudflare' || route === 'auto' }).catch(() => {});
    result = await installService({ directory: options.directory, port, route, allowLocalUrls: options.flags.has('--allow-local-urls'), restart: true });
  } else if (sub === 'uninstall' || sub === 'remove') {
    result = await uninstallService({});
  } else if (sub === 'status') {
    result = await serviceStatus({});
  } else {
    throw new CliError(`Unknown service action ${sub}. Use: keep-safe service install | status | uninstall`);
  }
  if (json) { console.log(JSON.stringify(result, null, 2)); return; }
  console.log(result.message);
  if (result.unitPath) console.log(`  Service file: ${result.unitPath}`);
}

/** Tools keep working after a reboot: the first call that finds no bridge starts one. */
async function mcp(options: Options) {
  const start = async () => {
    const { state } = await up({ directory: options.directory, port: options.port });
    const config = await ownerConfig(options.directory);
    return new BridgeClient({ url: `http://127.0.0.1:${state.port}`, token: config.agentToken });
  };
  let client: BridgeClient | undefined;
  let starting: Promise<BridgeClient> | undefined;
  const ready = async (fresh = false) => {
    if (fresh) client = undefined;
    if (client) return client;
    starting ??= start().finally(() => { starting = undefined; });
    client = await starting;
    return client;
  };
  // A stopped bridge is started again, and keys replaced since this process read them are
  // read again. Either way the call is retried once; a refused key creates no request.
  const attempt = async <T>(call: (bridge: BridgeClient) => Promise<T>): Promise<T> => {
    try { return await call(await ready()); }
    catch (error) {
      if (!(error instanceof BridgeAuthError) && !(error instanceof Error && error.message.startsWith('Cannot reach'))) throw error;
      return call(await ready(true));
    }
  };
  // A request lives in the bridge that took it, so asking about one never starts
  // another. The owner may have stopped Keep Safe, and it stays stopped until an
  // agent has something new to ask for.
  const follow = async <T>(call: (bridge: BridgeClient) => Promise<T>): Promise<T> => {
    const connect = async () => {
      await starting?.catch(() => {});
      let state = await running(options.directory);
      // A bridge that is only slow to answer, or is being replaced, still has its record.
      for (let attempt = 0; attempt < 8 && !state && await readState(options.directory); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        state = await running(options.directory);
      }
      if (!state) throw new Error('Keep Safe was stopped, and every request ended with it. Stop this login attempt. Do not retry without a new user request.');
      return client = new BridgeClient({ url: `http://127.0.0.1:${state.port}`, token: (await ownerConfig(options.directory)).agentToken });
    };
    try { return await call(client ?? await connect()); }
    catch (error) {
      if (!(error instanceof BridgeAuthError) && !(error instanceof Error && error.message.startsWith('Cannot reach'))) throw error;
      return call(await connect());
    }
  };
  const login: LoginClient = {
    create: input => attempt(bridge => bridge.create(input)),
    get: id => follow(bridge => bridge.get(id)),
    wait: (id, seconds, signal) => follow(bridge => bridge.wait(id, seconds, signal)),
    status: () => follow(bridge => bridge.status()).catch(() => undefined),
  };
  // Ready before the first call, after a reboot say, but not against `keep-safe down`.
  void stoppedByOwner(options.directory).then(stopped => stopped ? undefined : ready()).catch(error => process.stderr.write(`Keep Safe: ${error instanceof Error ? error.message : 'could not start the bridge.'}\n`));
  await createMcpServer(login).connect(new StdioServerTransport());
}

async function passThrough(command: string, rest: string[], directory: string) {
  // The bridge knows its address now. The recorded one can be older, or not there yet.
  const state = (command === 'doctor' ? await running(directory) : undefined) ?? await readState(directory);
  const has = (flag: string) => rest.includes(flag);
  const args = [command, ...rest,
    ...(has('--config-dir') ? [] : ['--config-dir', directory]),
    ...(command !== 'rotate-keys' && !has('--port') && state ? ['--port', String(state.port)] : []),
    ...(command === 'doctor' && state && state.route.publicUrl.startsWith('https:') && !has('--public-url') ? ['--public-url', state.route.publicUrl, ...(has('--app-url') ? [] : ['--app-url', state.route.appUrl])] : [])];
  const child = spawn(process.execPath, ['--import', tsxLoader(), bridgeCli, ...args], { stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => { child.kill(signal); });
  process.exitCode = await new Promise<number>(resolve => child.on('exit', code => resolve(code ?? 1)));
}

async function main() {
  // `-h` is `--help` everywhere. Anything else would run the command itself.
  const [command = 'connect', ...rest] = process.argv.slice(2).map(item => item === '-h' ? '--help' : item);
  if (['help', '--help'].includes(command) || rest.includes('--help') && !['doctor', 'rehearse', 'rotate-keys'].includes(command)) { console.log(help); return; }
  if (['doctor', 'rehearse', 'rotate-keys'].includes(command)) {
    const index = rest.indexOf('--config-dir');
    await passThrough(command, rest, configDirectory(index >= 0 ? rest[index + 1] : undefined));
    return;
  }
  if (command === 'service') {
    await serviceCommand(rest[0], rest.slice(1));
    return;
  }
  const options = parse(command.startsWith('--') ? [command, ...rest] : rest);
  const json = options.flags.has('--json');
  const startOptions = { directory: options.directory, port: options.port, route: options.route, restart: options.flags.has('--restart'), allowLocalUrls: options.flags.has('--allow-local-urls'), log: (line: string) => console.error(line) };
  switch (command.startsWith('--') ? 'connect' : command) {
    case 'setup': await setup(options); return;
    case 'mcp': await mcp(options); return;
    case 'status': await status(options); return;
    case 'run': process.exitCode = await runForeground(startOptions); return;
    case 'down': {
      const stopped = await down(options.directory);
      await markStopped(options.directory);
      console.log(json ? JSON.stringify({ stopped }) : stopped ? 'Keep Safe stopped.' : 'Keep Safe was not running.');
      return;
    }
    case 'up': {
      const { state, started } = await up(startOptions);
      if (json) { console.log(JSON.stringify({ running: true, started, port: state.port, route: state.route }, null, 2)); return; }
      console.log(`Keep Safe ${started ? 'is now running' : 'was already running'} in the background.\n\n  Phone address   ${address(state)}   (${routeLabel(state)})`);
      for (const note of state.route.notes) console.log(`\n  Note: ${note}`);
      console.log('\nPair a phone with: keep-safe pair');
      return;
    }
    case 'pair': case 'connect': {
      // A bridge run in a terminal for this folder pairs phones as it is.
      const here = startOptions.restart ? undefined : await foregroundBridge(startOptions);
      const { state, started } = here ? { state: here, started: false } : await up(startOptions);
      if (!json && started) console.log(`Keep Safe is now running in the background. Phone address: ${address(state)} (${routeLabel(state)})`);
      const result = await pairFlow(options, state, !options.flags.has('--no-wait') && !json && process.stdout.isTTY === true);
      if (json) console.log(JSON.stringify({ running: true, started, port: state.port, route: state.route, ...result }, null, 2));
      else if (!process.stdout.isTTY) console.log(`\nIf you are an AI agent running this for someone: they cannot see this terminal. Give them this link to click, and tell them to scan the QR code on that page with their phone camera. If your client can show HTML inline, run keep-safe pair --no-wait --no-open --html FILE and show them that file instead:\n${result.invitation.desktopUrl}`);
      return;
    }
    default: throw new CliError(`Unknown command ${command}. Run keep-safe help.`);
  }
}

main().catch(error => {
  console.error(error instanceof CliError || error instanceof ConfigError ? error.message : `Keep Safe could not finish: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exitCode = 1;
});
