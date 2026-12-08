import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { startLoginFixture } from './fixtures/login-site';
import { waitForPhone } from '../packages/cli/src/pairing';
import { qrHtml, svgQr, terminalQr } from '../packages/cli/src/qr';
import { e2eeKeyFingerprint } from '../packages/shared/src/e2ee';

const bin = resolve('bin/keep-safe.mjs');
/** A systemd user session that can start scopes, as on a Linux desktop. CI has none. */
const scopes = process.platform === 'linux' && await new Promise<boolean>(done => execFile('systemd-run', ['--user', '--scope', '--quiet', '--collect', '--', 'true'], { timeout: 5000 }, error => done(!error)));
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); });

function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(done => {
    execFile(process.execPath, [bin, ...args], { env: { ...process.env, KEEP_SAFE_ROUTE: 'local', ...env }, timeout: 60_000 }, (error, stdout, stderr) => done({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
  });
}
async function freePort() {
  const server = createServer();
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  await new Promise(done => server.close(done));
  return port;
}
async function workspace() {
  const directory = await mkdtemp(join(tmpdir(), 'keep-safe-cli-'));
  const port = await freePort();
  cleanup.push(async () => { await run(['down', '--config-dir', directory]); await rm(directory, { recursive: true, force: true }); });
  return { directory, port, common: ['--config-dir', directory] };
}

describe('keep-safe command', () => {
  it('draws a terminal QR code as equal-width half-block rows', () => {
    const lines = terminalQr('http://127.0.0.1:4318/#pair=ABCD2345').split('\n');
    expect(lines.length).toBeGreaterThan(10);
    expect(new Set(lines.map(line => line.length)).size).toBe(1);
    expect(lines.join('')).toMatch(/^[█▀▄ ]+$/);
  });

  it('draws an inline HTML QR page that keeps its own contrast and carries only the pairing link', () => {
    const link = 'https://keep-safe-eight.vercel.app/#pair=ABCD2345&bridge=https%3A%2F%2Fx.trycloudflare.com';
    expect(svgQr(link)).toMatch(/^<svg [^>]*viewBox="0 0 (\d+) \1"[^>]*><rect width="\1" height="\1" fill="#fff"\/><path d="(M\d+ \d+h\d+v1h-\d+z)+" fill="#000"\/><\/svg>$/);
    const page = qrHtml(link, new Date(Date.now() + 600_000).toISOString());
    expect(page).toMatch(/^<!doctype html>/);
    expect(page).toContain(link.replaceAll('&', '&#38;'));
    // html_render puts it on the thread background: no page background, no remote resources, no viewport heights.
    expect(page).not.toMatch(/(html|body)\s*\{[^}]*background/);
    expect(page).not.toMatch(/\b(src|href)=|url\(|@import|\bvh\b|<script/);
  });

  it('starts a background bridge, pairs a phone with a one-time code, and stops', async () => {
    const { directory, port, common } = await workspace();
    expect(JSON.parse((await run(['status', '--json', ...common])).stdout)).toEqual({ running: false });

    const started = await run(['up', '--route', 'local', '--port', String(port), '--json', ...common]);
    expect(started.code).toBe(0);
    expect(JSON.parse(started.stdout)).toMatchObject({ running: true, started: true, port, route: { kind: 'local', publicUrl: `http://127.0.0.1:${port}` } });
    // A second start reuses the running bridge.
    expect(JSON.parse((await run(['up', '--json', ...common])).stdout)).toMatchObject({ started: false, port });

    const invited = await run(['pair', '--json', '--no-open', ...common]);
    expect(invited.code).toBe(0);
    const { invitation } = JSON.parse(invited.stdout) as { invitation: { code: string; display: string; link: string; desktopUrl: string } };
    expect(invitation.code).toMatch(/^[A-Z2-9]{8}$/);
    expect(invitation.display).toBe(`${invitation.code.slice(0, 4)}-${invitation.code.slice(4)}`);
    const fingerprint = async () => e2eeKeyFingerprint((JSON.parse(await readFile(join(directory, 'config.json'), 'utf8')) as { e2ee: { publicKey: string } }).e2ee.publicKey);
    expect(invitation.link).toBe(`http://127.0.0.1:${port}/#pair=${invitation.code}&key=${await fingerprint()}`);
    expect(invitation.desktopUrl).toBe(`http://127.0.0.1:${port}/#qr=${invitation.code}`);

    const config = JSON.parse(await readFile(join(directory, 'config.json'), 'utf8')) as { ownerToken: string; agentToken: string };
    // Nothing printed or logged carries a key.
    for (const text of [started.stdout, invited.stdout, invited.stderr, await readFile(join(directory, 'bridge.log'), 'utf8'), await readFile(join(directory, 'daemon.json'), 'utf8')]) {
      expect(text).not.toContain(config.ownerToken);
      expect(text).not.toContain(config.agentToken);
    }
    for (const file of ['config.json', 'daemon.json', 'bridge.log']) expect((await stat(join(directory, file))).mode & 0o077).toBe(0);

    const claimed = await fetch(`http://127.0.0.1:${port}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: invitation.code, name: 'Test phone' }) });
    expect(claimed.status).toBe(201);
    expect(JSON.parse((await run(['status', '--json', ...common])).stdout)).toMatchObject({ running: true, phones: 1 });
    const human = (await run(['pair', '--no-open', '--no-wait', ...common])).stdout;
    expect(human).toContain('PAIR YOUR PHONE');
    expect(human).toMatch(/QR code page \(open on this computer\):\n\s+http:\/\/127\.0\.0\.1:\d+\/#qr=[A-Z2-9]{8}\n/);
    // An agent relays the output, so it is told what to hand over.
    expect(human).toContain('If you are an AI agent running this for someone');
    expect(human).toMatch(/[█▀▄]{10,}/);

    const htmlFile = join(directory, 'pair.html');
    const withHtml = JSON.parse((await run(['pair', '--json', '--no-open', '--html', htmlFile, ...common])).stdout) as { html: string; invitation: { link: string } };
    expect(withHtml.html).toBe(htmlFile);
    const page = await readFile(htmlFile, 'utf8');
    expect(page).toContain(withHtml.invitation.link.replaceAll('&', '&#38;'));
    expect(page).not.toContain(config.ownerToken);
    expect(page).not.toContain(config.agentToken);
    expect((await stat(htmlFile)).mode & 0o077).toBe(0);

    expect((await run(['down', ...common])).stdout).toContain('Keep Safe stopped.');
    expect(JSON.parse((await run(['status', '--json', ...common])).stdout)).toEqual({ running: false });
    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
  }, 90_000);

  it.skipIf(!scopes)('starts the background bridge in a systemd scope of its own, so it outlives the agent that started it', async () => {
    const { directory, port, common } = await workspace();
    const cgroup = async (pid: number | string) => (await readFile(`/proc/${pid}/cgroup`, 'utf8')).trim();
    const started = await run(['up', '--route', 'local', '--port', String(port), '--json', ...common]);
    expect(started.code).toBe(0);
    const { pid } = JSON.parse(await readFile(join(directory, 'daemon.json'), 'utf8')) as { pid: number };
    expect(await cgroup(pid)).toMatch(/\/keep-safe-bridge-[a-f0-9]{8}\.scope$/);
    expect(await cgroup(pid)).not.toBe(await cgroup('self'));
    expect((await run(['down', ...common])).code).toBe(0);
    // Opted out, it stays with whoever started it.
    expect((await run(['up', '--route', 'local', '--port', String(port), ...common], { KEEP_SAFE_SCOPE: 'off' })).code).toBe(0);
    const unscoped = JSON.parse(await readFile(join(directory, 'daemon.json'), 'utf8')) as { pid: number };
    expect(await cgroup(unscoped.pid)).toBe(await cgroup('self'));
  }, 60_000);

  it('pairs a phone through a bridge run in a terminal for this folder, and leaves that bridge running', async () => {
    const { directory, port, common } = await workspace();
    const child = spawn(process.execPath, ['--import', resolve('node_modules/tsx/dist/loader.mjs'), resolve('packages/bridge/src/cli.ts'), '--port', String(port), '--config-dir', directory, '--no-static'], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, KEEP_SAFE_BROWSER: 'bundled' } });
    cleanup.push(async () => { child.kill('SIGKILL'); });
    let printed = '';
    child.stdout.on('data', chunk => { printed += String(chunk); });
    await expect.poll(() => health(port), { timeout: 15_000 }).toBe(true);
    // The bridge names the command, with the port and folder it runs on, as setup does.
    await expect.poll(() => printed).toContain(`Pair your phone: keep-safe pair --port ${port} --config-dir ${directory}\n`);
    const invited = await run(['pair', '--json', '--no-open', '--port', String(port), ...common]);
    expect(invited.stderr).toBe('');
    expect(invited.code).toBe(0);
    const { invitation } = JSON.parse(invited.stdout) as { invitation: { code: string } };
    expect(JSON.parse(invited.stdout)).toMatchObject({ started: false, port });
    // That bridge made the code, and nothing replaced it.
    const claimed = await fetch(`http://127.0.0.1:${port}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: invitation.code, name: 'Test phone' }) });
    expect(claimed.status).toBe(201);
    expect(child.exitCode).toBeNull();
    await expect(stat(join(directory, 'daemon.json'))).rejects.toThrow();
  }, 60_000);

  it('opens a secure public link by default, keeps it across restarts, and replaces an older background bridge', async () => {
    const { directory, port, common } = await workspace();
    // Stands in for cloudflared, so no real tunnel is opened.
    const helper = join(directory, 'cloudflared');
    await writeFile(helper, `#!/usr/bin/env node
const fs = require('fs');
const count = Number(fs.existsSync(__dirname + '/starts') ? fs.readFileSync(__dirname + '/starts', 'utf8') : 0) + 1;
fs.writeFileSync(__dirname + '/starts', String(count));
setTimeout(() => console.error('INF |  https://fake-link-' + count + '.trycloudflare.com  |'), 100);
setInterval(() => {}, 1000);
`);
    await chmod(helper, 0o755);
    const env = { KEEP_SAFE_ROUTE: 'auto', KEEP_SAFE_CLOUDFLARED: helper, KEEP_SAFE_TUNNEL_CHECK: 'off' };
    const started = await run(['up', '--port', String(port), '--json', ...common], env);
    expect(started.code).toBe(0);
    expect(JSON.parse(started.stdout)).toMatchObject({ started: true, route: { kind: 'cloudflare', publicUrl: 'https://fake-link-1.trycloudflare.com', appUrl: 'https://keep-safe-eight.vercel.app' } });

    const { invitation } = JSON.parse((await run(['pair', '--json', '--no-open', ...common], env)).stdout) as { invitation: { code: string; link: string; desktopUrl: string } };
    const { e2ee } = JSON.parse(await readFile(join(directory, 'config.json'), 'utf8')) as { e2ee: { publicKey: string } };
    expect(invitation.link).toBe(`https://keep-safe-eight.vercel.app/#pair=${invitation.code}&bridge=${encodeURIComponent('https://fake-link-1.trycloudflare.com')}&key=${await e2eeKeyFingerprint(e2ee.publicKey)}`);
    expect(invitation.desktopUrl).toBe(`http://127.0.0.1:${port}/#qr=${invitation.code}`);
    // The hosted app may call this bridge; the code alone pairs the phone.
    const claimed = await fetch(`http://127.0.0.1:${port}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://keep-safe-eight.vercel.app' }, body: JSON.stringify({ code: invitation.code }) });
    expect(claimed.status).toBe(201);

    // A restart keeps the tunnel, so the paired phone's address does not change.
    const tunnel = JSON.parse(await readFile(join(directory, 'tunnel.json'), 'utf8')) as { pid: number };
    const restarted = JSON.parse((await run(['up', '--restart', '--json', ...common], env)).stdout) as { started: boolean; route: { publicUrl: string } };
    expect(restarted).toMatchObject({ started: true, route: { publicUrl: 'https://fake-link-1.trycloudflare.com' } });
    expect(JSON.parse(await readFile(join(directory, 'tunnel.json'), 'utf8')).pid).toBe(tunnel.pid);
    expect(JSON.parse((await run(['status', '--json', ...common], env)).stdout)).toMatchObject({ running: true, phones: 1, link: 'ready', publicUrl: 'https://fake-link-1.trycloudflare.com' });

    // A background bridge left by an older release is replaced, not reused.
    const state = JSON.parse(await readFile(join(directory, 'daemon.json'), 'utf8')) as Record<string, unknown>;
    delete state.build;
    await writeFile(join(directory, 'daemon.json'), JSON.stringify(state));
    expect(JSON.parse((await run(['up', '--json', ...common], env)).stdout)).toMatchObject({ started: true, route: { kind: 'cloudflare' } });
    expect(JSON.parse((await run(['up', '--json', ...common], env)).stdout)).toMatchObject({ started: false });

    expect((await run(['down', ...common], env)).stdout).toContain('Keep Safe stopped.');
    await expect.poll(() => { try { process.kill(tunnel.pid, 0); return true; } catch { return false; } }, { timeout: 5000 }).toBe(false);
    await expect(readFile(join(directory, 'tunnel.json'), 'utf8')).rejects.toThrow();
  }, 120_000);

  it('stops promptly while a phone has a live browser and its page controls open', async () => {
    const { directory, port, common } = await workspace();
    const fixture = await startLoginFixture();
    cleanup.push(() => fixture.close());
    expect((await run(['up', '--route', 'local', '--port', String(port), '--allow-local-urls', ...common])).code).toBe(0);
    const config = JSON.parse(await readFile(join(directory, 'config.json'), 'utf8')) as { ownerToken: string; agentToken: string };
    const base = `http://127.0.0.1:${port}`;
    const call = async (path: string, token: string, body: unknown) => (await fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json() as Promise<{ id: string }>;
    const request = await call('/api/requests', config.agentToken, { agent: 'CLI test', title: 'Live session', url: fixture.origin + '/login', ttlSeconds: 120 });
    await call(`/api/requests/${request.id}/approve`, config.ownerToken, {});
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    cleanup.push(async () => { socket.terminate(); });
    const seen = new Set<string>();
    socket.on('message', raw => { seen.add((JSON.parse(String(raw)) as { type: string }).type); });
    await new Promise<void>((done, fail) => { socket.once('open', () => done()); socket.once('error', fail); });
    socket.send(JSON.stringify({ type: 'auth', token: config.ownerToken }));
    socket.send(JSON.stringify({ type: 'watch', requestId: request.id, viewport: { width: 390, height: 640, scale: 2, touch: true } }));
    await expect.poll(() => seen.has('frame'), { timeout: 30_000 }).toBe(true);
    // An inspection leaves a control channel attached to the page, the case that once stalled shutdown.
    socket.send(JSON.stringify({ type: 'inspect-controls', inspectionId: randomUUID(), includeFrames: true }));
    await expect.poll(() => seen.has('controls'), { timeout: 15_000 }).toBe(true);
    const started = Date.now();
    const stopped = await run(['down', ...common]);
    expect(stopped.stdout).toContain('Keep Safe stopped.');
    expect(stopped.code).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    await expect(fetch(`${base}/api/health`)).rejects.toThrow();
  }, 90_000);

  it('never stops a program that only has the process number of a bridge from before a restart', async () => {
    const { directory, port, common } = await workspace();
    const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    cleanup.push(async () => { bystander.kill('SIGKILL'); });
    const leftover = async () => {
      await writeFile(join(directory, 'daemon.json'), JSON.stringify({ version: 1, pid: bystander.pid, port, startedAt: new Date().toISOString(), route: { kind: 'local', publicUrl: `http://127.0.0.1:${port}`, appUrl: `http://127.0.0.1:${port}`, listen: [], allowOrigins: [], tailnetHttp: false, stable: true, notes: [] } }));
      // The computer lost power, so the lock is still there too.
      await writeFile(join(directory, 'bridge.lock'), JSON.stringify({ version: 1, pid: bystander.pid, hostname: hostname(), purpose: 'bridge', nonce: randomUUID(), createdAt: new Date().toISOString() }));
    };
    await leftover();
    expect(JSON.parse((await run(['status', '--json', ...common])).stdout)).toEqual({ running: false });
    expect((await run(['down', ...common])).stdout).toContain('Keep Safe was not running.');
    expect(bystander.exitCode ?? bystander.signalCode).toBeNull();
    await leftover();
    const started = await run(['up', '--route', 'local', '--json', ...common]);
    expect(started.stderr).toBe('');
    expect(JSON.parse(started.stdout)).toMatchObject({ started: true, port });
    expect(bystander.exitCode ?? bystander.signalCode).toBeNull();
    expect((await run(['down', ...common])).stdout).toContain('Keep Safe stopped.');
    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
    expect(bystander.exitCode ?? bystander.signalCode).toBeNull();
  }, 90_000);

  it('starts one bridge when several agents start it at the same moment, and can still stop it', async () => {
    const { directory, port, common } = await workspace();
    const results = await Promise.all([1, 2, 3, 4].map(() => run(['up', '--route', 'local', '--port', String(port), '--json', ...common])));
    expect(results.map(result => [result.code, result.stderr])).toEqual(results.map(() => [0, '']));
    const started = results.map(result => JSON.parse(result.stdout) as { started: boolean; port: number });
    expect(started.filter(result => result.started)).toHaveLength(1);
    expect(started.every(result => result.port === port)).toBe(true);
    const json = async (name: string) => JSON.parse(await readFile(join(directory, name), 'utf8')) as { pid: number };
    // The recorded process is the bridge that answers, not one that found the folder locked.
    expect((await json('daemon.json')).pid).toBe((await json('bridge.lock')).pid);
    expect(JSON.parse((await run(['status', '--json', ...common])).stdout)).toMatchObject({ running: true, port });
    expect(JSON.parse((await run(['up', '--json', ...common])).stdout)).toMatchObject({ started: false, port });
    expect((await run(['down', ...common])).stdout).toContain('Keep Safe stopped.');
    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();

    // A command that starts while another one's bridge is up but not recorded yet waits for the record.
    expect((await run(['up', '--route', 'local', '--port', String(port), '--json', ...common])).code).toBe(0);
    const record = await readFile(join(directory, 'daemon.json'), 'utf8');
    await unlink(join(directory, 'daemon.json'));
    const waiting = run(['up', '--route', 'local', '--port', String(port), '--json', ...common]);
    await new Promise(done => setTimeout(done, 1500));
    await writeFile(join(directory, 'daemon.json'), record);
    expect(JSON.parse((await waiting).stdout)).toMatchObject({ started: false, port });

    // A bridge that an older release lost track of can be stopped.
    await writeFile(join(directory, 'daemon.json'), JSON.stringify({ ...JSON.parse(record) as object, pid: 999_999_999 }));
    expect((await run(['down', ...common])).stdout).toContain('Keep Safe stopped.');
    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
  }, 120_000);

  const health = (port: number) => fetch(`http://127.0.0.1:${port}/api/health`).then(response => response.ok, () => false);
  const keys = async (directory: string) => JSON.parse(await readFile(join(directory, 'config.json'), 'utf8')) as { ownerToken: string; agentToken: string };
  const agentOf = async (directory: string, port: number, env: NodeJS.ProcessEnv = {}) => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp', '--config-dir', directory, '--port', String(port)], env: { ...process.env as Record<string, string>, KEEP_SAFE_ROUTE: 'local', ...env as Record<string, string> }, stderr: 'pipe' });
    const client = new Client({ name: 'keep-safe-cli-test', version: '1.0.0' });
    cleanup.push(() => client.close());
    await client.connect(transport);
    return { request: (ttl = 120) => client.callTool({ name: 'request_login', arguments: { agent: 'CLI test', title: 'Sign in', url: 'https://example.com/login', ttl_seconds: ttl } }), wait: (id: string) => client.callTool({ name: 'wait_for_login', arguments: { request_id: id, timeout_seconds: 60 } }) };
  };

  it('shows help for -h and never runs the command', async () => {
    const { directory, port, common } = await workspace();
    for (const command of ['up', 'setup', 'pair', 'service']) expect((await run([command, '-h', ...common])).stdout, command).toContain('Usage: keep-safe <command>');
    await expect(stat(join(directory, 'daemon.json'))).rejects.toThrow();
    expect((await run(['up', '--route', 'local', '--port', String(port), ...common])).code).toBe(0);
    for (const args of [['down', '-h'], ['-h'], ['rotate-keys', '-h']]) expect((await run([...args, ...common])).code, args.join(' ')).toBe(0);
    expect(await health(port)).toBe(true);
  }, 60_000);

  it('stays stopped while an agent waits for a sign-in, until an agent asks for a new one', async () => {
    const { directory, port, common } = await workspace();
    const agent = await agentOf(directory, port);
    const { request } = (await agent.request()).structuredContent as { request: { id: string } };
    const waiting = agent.wait(request.id);
    await new Promise(done => setTimeout(done, 1000));
    expect((await run(['down', ...common])).stdout).toContain('Keep Safe stopped.');
    const result = await waiting;
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Keep Safe was stopped');
    expect(JSON.stringify((await agent.wait(request.id)).content)).toContain('Keep Safe was stopped');
    expect(await health(port)).toBe(false);
    expect(((await agent.request()).structuredContent as { request: { status: string } }).request.status).toBe('pending');
    expect(await health(port)).toBe(true);
  }, 90_000);

  it('stays stopped when a new agent session starts, until an agent asks for a sign-in', async () => {
    const { directory, port, common } = await workspace();
    expect((await run(['up', '--route', 'local', '--port', String(port), ...common])).code).toBe(0);
    expect((await run(['down', ...common])).stdout).toContain('Keep Safe stopped.');
    // An agent client starts its MCP server with every new session.
    const agent = await agentOf(directory, port);
    await new Promise(done => setTimeout(done, 4000));
    expect(await health(port)).toBe(false);
    expect(((await agent.request()).structuredContent as { request: { status: string } }).request.status).toBe('pending');
    expect(await health(port)).toBe(true);
    // Started again, it is ready for the next session as before.
    const next = await agentOf(directory, port);
    expect(((await next.request()).structuredContent as { request: { status: string } }).request.status).toBe('pending');
  }, 90_000);

  it('starts again on the private route the owner chose, never on a public link instead', async () => {
    const { directory, port, common } = await workspace();
    const helper = join(directory, 'cloudflared');
    await writeFile(helper, `#!/usr/bin/env node\nrequire('fs').writeFileSync(__dirname + '/opened', '1');\nsetTimeout(() => console.error('INF |  https://public-link.trycloudflare.com  |'), 100);\nsetInterval(() => {}, 1000);\n`);
    await chmod(helper, 0o755);
    const env = { KEEP_SAFE_ROUTE: '', KEEP_SAFE_PORT: '', KEEP_SAFE_CLOUDFLARED: helper, KEEP_SAFE_TUNNEL_CHECK: 'off' };
    const up = async (...args: string[]) => JSON.parse((await run(['up', '--json', ...args, ...common], env)).stdout) as { port: number; route: { kind: string } };
    await up('--route', 'local', '--port', String(port));
    await run(['down', ...common], env);
    // Started by hand, and by an agent that names neither.
    expect(await up()).toMatchObject({ port, route: { kind: 'local' } });
    await run(['down', ...common], env);
    const transport = new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp', ...common], env: { ...process.env as Record<string, string>, ...env }, stderr: 'pipe' });
    const client = new Client({ name: 'keep-safe-cli-test', version: '1.0.0' });
    cleanup.push(() => client.close());
    await client.connect(transport);
    expect((await client.callTool({ name: 'request_login', arguments: { agent: 'CLI test', title: 'Sign in', url: 'https://example.com/login', ttl_seconds: 60 } })).isError).not.toBe(true);
    await expect.poll(async () => (JSON.parse((await run(['status', '--json', ...common], env)).stdout) as { route?: { kind: string } }).route?.kind, { timeout: 15_000 }).toBe('local');
    await expect(stat(join(directory, 'opened'))).rejects.toThrow();
    expect((await stat(join(directory, 'settings.json'))).mode & 0o077).toBe(0);
    // Until they choose another.
    await client.close();
    await run(['down', ...common], env);
    expect(await up('--route', 'auto')).toMatchObject({ route: { kind: 'cloudflare' } });
    await run(['down', ...common], env);
    expect(await up()).toMatchObject({ port, route: { kind: 'cloudflare' } });
  }, 120_000);

  it('leaves a newer bridge, and one with a sign-in open, to the agents that use it', async () => {
    const { directory, port, common } = await workspace();
    const up = async (...args: string[]) => (JSON.parse((await run(['up', '--json', ...args, ...common])).stdout) as { started: boolean }).started;
    const runsAs = async (build: string | undefined) => { const file = join(directory, 'daemon.json'); await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')) as object, build })); };
    await up('--route', 'local', '--port', String(port));
    // Two agents with two releases must not take turns stopping each other's bridge.
    await runsAs('99.0.0');
    expect(await up()).toBe(false);
    // An older one is replaced, but not under somebody's sign-in.
    const { agentToken, ownerToken } = await keys(directory);
    const call = async (path: string, token: string, body: unknown) => (await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json() as Promise<{ id: string }>;
    const { id } = await call('/api/requests', agentToken, { agent: 'CLI test', title: 'Open sign-in', url: 'https://example.com/login', ttlSeconds: 300 });
    for (const build of ['0.0.1', undefined]) {
      await runsAs(build);
      expect(await up(), String(build)).toBe(false);
    }
    // Asked for by name, it is.
    await call(`/api/requests/${id}/deny`, ownerToken, {});
    await runsAs('0.0.1');
    expect(await up()).toBe(true);
    await call('/api/requests', agentToken, { agent: 'CLI test', title: 'Open sign-in', url: 'https://example.com/login', ttlSeconds: 300 });
    expect(await up('--restart')).toBe(true);
  }, 120_000);

  it('applies --allow-local-urls to a bridge that is running and keeps it until Keep Safe is stopped', async () => {
    const { directory, port, common } = await workspace();
    const local = async () => (await fetch(`http://127.0.0.1:${port}/api/requests`, { method: 'POST', headers: { Authorization: `Bearer ${(await keys(directory)).agentToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ agent: 'CLI test', title: 'Local site', url: 'http://127.0.0.1:9/', ttlSeconds: 1 }) })).status;
    const up = (...args: string[]) => run(['up', '--route', 'local', '--port', String(port), ...args, ...common]);
    await up();
    expect(await local()).toBe(400);
    await up('--allow-local-urls');
    expect(await local()).toBe(201);
    await up('--restart');
    expect(await local()).toBe(201);
    await run(['down', ...common]);
    await up();
    expect(await local()).toBe(400);
  }, 90_000);

  it.skipIf(process.platform === 'win32')('finishes cleaning up when its terminal closes, and when Ctrl+C arrives twice', async () => {
    const fixture = await startLoginFixture();
    cleanup.push(() => fixture.close());
    for (const signals of [['SIGHUP'], ['SIGINT', 'SIGINT'], ['SIGHUP', 'SIGHUP', 'SIGTERM']] as const) {
      const { directory, port } = await workspace();
      const child = spawn(process.execPath, ['--import', resolve('node_modules/tsx/dist/loader.mjs'), resolve('packages/bridge/src/cli.ts'), '--daemon', '--port', String(port), '--config-dir', directory, '--allow-local-urls'], { stdio: 'ignore', env: { ...process.env, KEEP_SAFE_BROWSER: 'bundled' } });
      cleanup.push(async () => { child.kill('SIGKILL'); });
      const exited = new Promise(done => child.once('exit', done));
      await expect.poll(() => health(port), { timeout: 15_000 }).toBe(true);
      const { agentToken, ownerToken } = await keys(directory);
      const post = async (path: string, token: string, body: unknown) => (await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json() as Promise<{ id: string }>;
      const { id } = await post('/api/requests', agentToken, { agent: 'CLI test', title: 'Live session', url: fixture.origin + '/login', ttlSeconds: 120 });
      await post(`/api/requests/${id}/approve`, ownerToken, {});
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      cleanup.push(async () => { socket.terminate(); });
      socket.on('error', () => {});
      const seen = new Set<string>();
      socket.on('message', raw => { seen.add((JSON.parse(String(raw)) as { type: string }).type); });
      await new Promise<void>((done, fail) => { socket.once('open', () => done()); socket.once('error', fail); });
      socket.send(JSON.stringify({ type: 'auth', token: ownerToken }));
      socket.send(JSON.stringify({ type: 'watch', requestId: id }));
      await expect.poll(() => seen.has('frame'), { timeout: 30_000 }).toBe(true);
      for (const signal of signals) { child.kill(signal); await new Promise(done => setTimeout(done, 10)); }
      await exited;
      expect(child.signalCode, signals.join(' ')).toBeNull();
      expect(child.exitCode, signals.join(' ')).toBe(0);
      await expect(stat(join(directory, 'bridge.lock'))).rejects.toThrow();
    }
  }, 120_000);

  it('keeps waiting for the phone when the bridge is too busy to say whether the code was used', async () => {
    const answers = [429, 503, 200];
    const server = createHttpServer((_request, response) => {
      const status = answers.shift() ?? 200;
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(status === 200 ? { state: 'claimed', name: 'Pixel' } : { error: 'Too many requests. Try again shortly.' }));
    });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    cleanup.push(async () => { server.closeAllConnections(); server.close(); });
    const state = { port: (server.address() as { port: number }).port } as Parameters<typeof waitForPhone>[0];
    const invitation = { code: 'ABCD2345', expiresAt: new Date(Date.now() + 60_000).toISOString() } as Parameters<typeof waitForPhone>[1];
    expect(await waitForPhone(state, invitation)).toEqual({ state: 'claimed', name: 'Pixel' });
  }, 20_000);

  it('rejects unknown options and routes with a plain message', async () => {
    const { common } = await workspace();
    const unknown = await run(['up', '--nope', ...common]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('Unknown or incomplete option --nope');
    expect((await run(['up', '--route', 'carrier-pigeon', ...common])).stderr).toContain('Choose a route');
    for (const port of ['abc', '0', '70000']) {
      const wrong = await run(['up', ...common], { KEEP_SAFE_PORT: port });
      expect(wrong.code).toBe(1);
      expect(wrong.stderr).toContain('KEEP_SAFE_PORT must be a port between 1 and 65535.');
    }
    await expect(stat(join(common[1], 'bridge.log'))).rejects.toThrow();
    expect((await run(['help'])).stdout).toContain('keep-safe <command>');
  }, 60_000);

  it('starts the bridge on demand from the MCP server and tells the agent when no phone is paired', async () => {
    const { directory, port } = await workspace();
    const transport = new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp', '--config-dir', directory, '--port', String(port)], env: { ...process.env as Record<string, string>, KEEP_SAFE_ROUTE: 'local' }, stderr: 'pipe' });
    const client = new Client({ name: 'keep-safe-cli-test', version: '1.0.0' });
    cleanup.push(() => client.close());
    await client.connect(transport);
    expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual(['get_login_request', 'request_login', 'wait_for_login']);
    const result = await client.callTool({ name: 'request_login', arguments: { agent: 'CLI test', title: 'Sign in', url: 'https://example.com/login', ttl_seconds: 60 } });
    const data = result.structuredContent as { request: { status: string }; setup?: string };
    expect(data.request.status).toBe('pending');
    expect(data.setup).toContain('keep-safe pair');
    expect(JSON.parse((await run(['status', '--json', '--config-dir', directory])).stdout)).toMatchObject({ running: true, port, phones: 0 });
  }, 90_000);

  it('keeps a running MCP server working after the agent key is replaced', async () => {
    const { directory, port, common } = await workspace();
    const transport = new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp', ...common, '--port', String(port)], env: { ...process.env as Record<string, string>, KEEP_SAFE_ROUTE: 'local' }, stderr: 'pipe' });
    const client = new Client({ name: 'keep-safe-cli-test', version: '1.0.0' });
    cleanup.push(() => client.close());
    await client.connect(transport);
    const login = { agent: 'CLI test', title: 'Sign in', url: 'https://example.com/login', ttl_seconds: 60 };
    expect((await client.callTool({ name: 'request_login', arguments: login })).isError).not.toBe(true);
    const before = JSON.parse(await readFile(join(directory, 'config.json'), 'utf8')).agentToken;
    expect((await run(['down', ...common])).code).toBe(0);
    expect((await run(['rotate-keys', '--agent', ...common])).code).toBe(0);
    expect(JSON.parse(await readFile(join(directory, 'config.json'), 'utf8')).agentToken).not.toBe(before);
    expect((await run(['up', '--route', 'local', '--port', String(port), ...common])).code).toBe(0);
    const after = await client.callTool({ name: 'request_login', arguments: login });
    expect(after.isError).not.toBe(true);
    expect((after.structuredContent as { request: { status: string } }).request.status).toBe('pending');
  }, 120_000);
});
