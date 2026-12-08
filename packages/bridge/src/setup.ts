import { connectionOrigin, hostedAppOrigin } from './connection-options';

export const quickTunnelDocs = 'https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/';
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const bridgeCommand = (args: string[]) => `npm run bridge -- ${args.map(quote).join(' ')}`;
const keepSafeCommand = (args: string[]) => `npm run keep-safe -- ${args.map(quote).join(' ')}`;

/** Guidance only: no configuration reads, subprocesses, installations, or tunnel creation. */
export function connectionSetup(options: { port: number; configDirectory?: string; appUrl?: string; publicUrl?: string }) {
  const localOrigin = `http://127.0.0.1:${options.port}`;
  const appOrigin = connectionOrigin(options.appUrl ?? hostedAppOrigin);
  const publicOrigin = options.publicUrl ? connectionOrigin(options.publicUrl) : undefined;
  const shared = ['--port', String(options.port), '--app-url', appOrigin, ...(options.configDirectory ? ['--config-dir', options.configDirectory] : [])];
  const publicArgs = [...shared, '--public-url', publicOrigin ?? 'https://YOUR-TUNNEL.trycloudflare.com'];
  return {
    commands: {
      localStart: bridgeCommand(shared),
      tunnel: `cloudflared tunnel --url ${quote(localOrigin)}`,
      publicStart: bridgeCommand(publicArgs),
      doctor: bridgeCommand(['doctor', ...publicArgs]),
      // The owner link the bridge prints works only on this computer. A phone
      // pairs with a one-time code instead.
      pair: keepSafeCommand(['pair', '--port', String(options.port), ...(options.configDirectory ? ['--config-dir', options.configDirectory] : [])]),
    },
    steps: [
      'Run commands from the Keep Safe repository on the computer whose browser the agent will use.',
      'Start the local bridge. If it is already running, check its port and keep its current keys.',
      'Choose your own HTTPS tunnel or private network. For a temporary development option, install cloudflared using the official guide, then run the tunnel command in a separate terminal. This helper installs and starts nothing.',
      `Keep the tunnel running. Copy its assigned HTTPS root origin. Stop the bridge with Ctrl+C in its terminal, then restart it with the public-start command. ${publicOrigin ? 'Confirm the supplied public origin matches the current tunnel address.' : 'Replace YOUR-TUNNEL with the actual address before running it.'}`,
      'Run the matching doctor command. Confirm the tunnel forwards to this computer’s loopback bridge. Run the pair command and scan its one-time code with your phone, then approve a test request and verify live control.',
    ],
    notes: [
      'The owner link the bridge prints works only on this computer: never open it on the phone or share it. Pairing codes work once and expire after ten minutes. Diagnostic output contains no keys.',
      'Quick Tunnels are temporary development endpoints with no uptime guarantee; the hostname changes on restart. Update --public-url and pair again after an address change. The computer and tunnel must stay running.',
      'Tunnel login/protection pages can block cross-origin API or WebSocket requests. Diagnose the supported configuration before using real credentials.',
    ],
    documentation: quickTunnelDocs,
  };
}
