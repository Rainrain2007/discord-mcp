import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { respond } from './server.js';

export function fixture() {
  const channel = { id: '20', guild_id: '10', type: 0, name: 'demo' };
  const message = { id: '30', channel_id: '20', content: 'example', timestamp: new Date().toISOString(), attachments: [] };
  const routes = {
    '/users/@me': { id: '40', username: 'test' },
    '/users/@me/guilds': [{ id: '10' }],
    '/guilds/10/channels': [channel], '/channels/20': channel,
    '/channels/20/messages': [message],
    '/channels/20/messages/pins': { items: [{ message, pinned_at: message.timestamp }] },
    '/guilds/10/messages/search': { messages: [[message]], total_results: 1 },
    '/channels/20/threads/search': { threads: [{ id: '50', parent_id: '20' }] },
  };
  globalThis.fetch = async (url, options) => {
    if (options.method !== 'GET' || options.redirect !== 'manual' || url.origin !== 'https://discord.com') process.exit(2);
    const data = routes[url.pathname.slice(8)];
    if (!data) process.exit(3);
    return Response.json(data);
  };
}

test('stdio initialize, discover, call all original tools and exit on EOF', () => {
  const guild = { guild_id: '10' }, channel = { ...guild, channel_id: '20' };
  const query = { ...guild, keywords: ['example'], max_pages: 1 };
  const calls = {
    discord_get_status: {}, discord_list_guilds: {}, discord_list_channels: guild,
    discord_get_channel: channel, discord_list_threads: channel, discord_get_messages: channel,
    discord_get_message_context: { ...channel, message_id: '30' }, discord_get_pinned_messages: channel,
    discord_get_attachments: { ...channel, message_ids: ['30'], metadata_only: true },
    discord_search_messages: { ...guild, query: 'example' }, discord_search_batch: query,
    discord_research_summary: query, discord_get_daily_summary: { ...guild, channel_ids: ['20'] },
  };
  const input = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { method: 'notifications/initialized' }, { id: 2, method: 'tools/list' },
    ...Object.entries(calls).map(([name, args], i) => ({ id: i+3, method: 'tools/call', params: { name, arguments: args } })),
  ].map(r => JSON.stringify({ jsonrpc: '2.0', ...r })).join('\n') + '\n';
  const child = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(`(${fixture})();`)}`, 'server.js'],
    { input, encoding: 'utf8', timeout: 15000, env: { DISCORD_USER_TOKEN: 'synthetic-fixture-only' } });
  assert.equal(child.status, 0, child.stderr);
  assert.doesNotMatch(child.stdout, /synthetic-fixture-only/);
  const [init, list, ...responses] = child.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.ok(Object.keys(calls).every(name => list.result.tools.some(t => t.name === name)));
  assert.equal(responses.length, 13);
  for (const r of responses) assert.ok(r.result?.structuredContent && !r.result.isError, JSON.stringify(r));
  assert.equal(responses[5].result.structuredContent.messages[0].id, '30');
});

test('no implicit connection or unlisted methods', async () => {
  const call = name => respond({ jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name } }, {});
  assert.equal((await call('discord_get_status')).result.structuredContent.authenticated, false);
  assert.equal((await call('constructor')).error.code, -32602);
  assert.equal((await call('discord_get_messages')).error.code, -32602);
});
