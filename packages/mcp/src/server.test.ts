import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { BridgeClient } from './client';
import { createMcpServer } from './server';

describe('MCP wire compatibility', () => {
  it('advertises the tools and carries a request through the official MCP client', async () => {
    const bridge = new BridgeClient({ url: 'http://127.0.0.1:4318', token: 'agent-token', fetch: async (_url, init) => {
      const input = JSON.parse(String(init?.body));
      expect(input.cdpUrl).toBe('http://127.0.0.1:9222');
      expect(input.ttlSeconds).toBe(600);
      expect(input.fields).toEqual(['Email', 'Password']);
      return Response.json({ id: 'test-request', ...input, status: 'pending' });
    } });
    const server = createMcpServer(bridge);
    const client = new Client({ name: 'generic-agent-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      expect(client.getServerVersion()).toMatchObject({ name: 'keep-safe', version: (JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string }).version });
      const tools = await client.listTools();
      expect(tools.tools.map(tool => tool.name)).toEqual(['request_login', 'get_login_request', 'wait_for_login']);
      const response = await client.callTool({ name: 'request_login', arguments: { agent: 'Any MCP client', title: 'Sign in', url: 'https://example.com/login', cdp_url: 'http://127.0.0.1:9222', ttl_seconds: 600, fields: ['Email', 'Password'] } });
      expect(response.isError).not.toBe(true);
      expect(response.structuredContent).toMatchObject({ request: { id: 'test-request', status: 'pending' } });
    } finally { await client.close(); await server.close(); }
  });

  it('does not send the agent back to a browser that closed when its request expired', async () => {
    const base = { agent: 'Any MCP client', title: 'Sign in', url: 'https://example.com/login', origin: 'https://example.com', reason: '', status: 'completed' as const, createdAt: '', updatedAt: '' };
    const answers = {
      live: { ...base, id: 'live', expiresAt: new Date(Date.now() + 60_000).toISOString(), browser: { cdpUrl: 'http://127.0.0.1:9333', pageUrl: 'https://example.com/' } },
      ended: { ...base, id: 'ended', expiresAt: new Date(Date.now() - 1000).toISOString() },
    };
    const find = async (id: string) => answers[id as keyof typeof answers];
    const server = createMcpServer({ create: async () => answers.live, get: find, wait: find });
    const client = new Client({ name: 'expired-handback-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      for (const name of ['get_login_request', 'wait_for_login']) {
        const live = (await client.callTool({ name, arguments: { request_id: 'live' } })).structuredContent as { instruction: string };
        expect(live.instruction).toContain('Resume in the SAME authenticated browser context');
        const ended = (await client.callTool({ name, arguments: { request_id: 'ended' } })).structuredContent as { instruction: string };
        expect(ended.instruction).not.toContain('Resume in the SAME');
        expect(ended.instruction).toContain('has closed');
        expect(ended.instruction).toContain('send a new login request');
      }
    } finally { await client.close(); await server.close(); }
  });

  it('points the agent at the owner\'s note when there is one, and only tells it to stop otherwise', async () => {
    const declined = { agent: 'Any MCP client', title: 'Sign in', url: 'https://example.com/login', origin: 'https://example.com', reason: '', status: 'denied' as const, createdAt: '', updatedAt: '', expiresAt: '' };
    const note = 'Use the staging site instead: staging.example.com';
    const answers = { noted: { ...declined, id: 'noted', declineNote: note }, plain: { ...declined, id: 'plain' } };
    const find = async (id: string) => answers[id as keyof typeof answers];
    const server = createMcpServer({ create: async () => answers.plain, get: find, wait: find });
    const client = new Client({ name: 'decline-note-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      for (const name of ['get_login_request', 'wait_for_login']) {
        const noted = (await client.callTool({ name, arguments: { request_id: 'noted' } })).structuredContent as { request: { declineNote?: string }; instruction: string };
        expect(noted.request.declineNote).toBe(note);
        expect(noted.instruction).toContain('request.declineNote');
        expect(noted.instruction).toContain('Stop this login attempt, then follow the note');
        expect(noted.instruction).toContain('Never ask for credentials');
        const plain = (await client.callTool({ name, arguments: { request_id: 'plain' } })).structuredContent as { request: { declineNote?: string }; instruction: string };
        expect(plain.request).not.toHaveProperty('declineNote');
        expect(plain.instruction).toBe('Access was denied or expired. Stop this login attempt. Do not retry without a new user request.');
      }
    } finally { await client.close(); await server.close(); }
  });
});
