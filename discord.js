import { discordGetAttachments } from "./discord-attachments.js";
import { discordGetChannel, discordGetPinnedMessages, discordListThreads } from "./discord-channels.js";
import { discordResearchSummary, discordSearchBatch } from "./discord-research.js";

const API = "https://discord.com/api/v10";
const ID = /^\d{1,24}$/;
const MAX_LIMIT = 100;
const DISCORD_EPOCH = 1420070400000n;

function validateId(value, label) {
  if (typeof value !== "string" || !ID.test(value)) throw new Error(`${label} must be a Discord numeric ID`);
  return value;
}

function safeText(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/(mfa\.[\w-]{20,}|[\w-]{23,}\.[\w-]{6,}\.[\w-]{20,})/gi, "[redacted token]")
    .replace(/\b(?:sk|ghp|github_pat|xox[baprs])-[-\w]{16,}\b/gi, "[redacted secret]")
    .slice(0, 8000);
}

export function normalizeMessage(m, guildId = null, depth = 0) {
  const channelId = String(m.channel_id ?? "");
  const messageId = String(m.id ?? "");
  guildId ??= m.guild_id;
  const ref = m.message_reference ?? null;
  const nested = m.referenced_message;
  const status = nested ? 'included' : !ref ? 'none' : nested === null ? 'deleted_or_unavailable' : 'unresolved';
  return {
    id: messageId,
    channel_id: channelId,
    guild_id: guildId ?? m.guild_id ?? null,
    author: m.author ? { id: m.author.id ?? null, username: m.author.global_name || m.author.username || null, bot: Boolean(m.author.bot) } : null,
    content: safeText(m.content),
    timestamp: m.timestamp ?? null,
    edited_timestamp: m.edited_timestamp ?? null,
    type: m.type ?? null, pinned: Boolean(m.pinned),
    attachments: (m.attachments ?? []).map(x => ({ ...x, filename: safeText(x.filename), message_id: messageId, content_type: x.content_type ?? null, size: x.size ?? null })),
    message_reference: ref, reference_status: nested && depth >= 2 ? 'depth_limit' : status,
    referenced_message: nested && depth < 2 ? normalizeMessage(nested, nested.guild_id ?? ref?.guild_id ?? guildId, depth+1) : null,
    embeds: m.embeds ?? [], reactions: m.reactions ?? [], stickers: m.sticker_items ?? m.stickers ?? [],
    mentions: (m.mentions ?? []).map(({id, username, global_name, bot}) => ({id, username, global_name, bot})),
    mention_roles: m.mention_roles ?? [], mention_channels: m.mention_channels ?? [],
    thread_id: m.thread?.id ?? (m.thread_id ? String(m.thread_id) : null),
    message_url: guildId && channelId && messageId ? `https://discord.com/channels/${guildId}/${channelId}/${messageId}` : null,
  };
}

function validDate(value, name) {
  if (value == null || value === "") return null;
  if (typeof value === "string" && ID.test(value)) return Number((BigInt(value) >> 22n) + DISCORD_EPOCH);
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error(`${name} must be a valid ISO date or Discord message ID`);
  return time;
}

function asSnowflakeBoundary(value, time) {
  if (value == null || value === "") return undefined;
  if (ID.test(String(value))) return String(value);
  const timestamp = BigInt(Math.max(0, time - Number(DISCORD_EPOCH)));
  return String(timestamp << 22n);
}

function limit(value, fallback = 50, max = MAX_LIMIT) {
  const n = value == null ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`limit must be an integer from 1 to ${max}`);
  return n;
}

function requireToken(env) {
  const token = env?.DISCORD_USER_TOKEN;
  if (typeof token !== "string" || !token.trim()) throw new Error("Discord is not connected: add DISCORD_USER_TOKEN as a Sites Secret to enable read-only Discord queries.");
  return token.trim();
}

let resumeAt = 0;
async function api(path, env, params = {}) {
  if (typeof env.get === 'function') return env.get(path, params);
  const token = requireToken(env);
  const url = new URL(`${API}${path}`);
  for (const [key, value] of Object.entries(params)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined && item !== null && item !== "") url.searchParams.append(key, String(item));
    }
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    while (resumeAt > Date.now()) {
      if (resumeAt - Date.now() > 10000) throw Object.assign(Error('rate_limited'), {status:429});
      await new Promise(resolve => setTimeout(resolve, resumeAt - Date.now()));
    }
    let response;
    try {
      response = await fetch(url, { method: "GET", headers: { authorization: token, accept: "application/json", "user-agent": "SocialResearch/0.1 (read-only MCP)" }, redirect: "manual", signal: AbortSignal.timeout(15000) });
    } catch (error) {
      const detail = String(error?.message || "network error").split(token).join("[redacted token]");
      throw new Error(`Discord request failed: ${safeText(detail)}`);
    }
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      throw new Error("Discord returned an unexpected redirect. The request was not forwarded.");
    }
    if ([502,503,504].includes(response.status) && attempt < 2) {
      await response.body?.cancel();
      await new Promise(resolve => setTimeout(resolve, 500 * (2 ** attempt)));
      continue;
    }
    if (response.status === 429) {
      let body = {};
      try { body = await response.clone().json(); } catch {}
      const seconds = Number(response.headers.get("retry-after") ?? body.retry_after ?? 1);
      resumeAt = Math.max(resumeAt, Date.now() + (Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds*1000) : 1000));
      if (attempt < 2 && seconds <= 10) { await response.body?.cancel(); continue; }
    }
    if (response.status === 202 && path.includes("/messages/search")) {
      if (attempt === 2) {
        throw Object.assign(new Error("Discord search is still indexing (202)."), { status: 202 });
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
      continue;
    }
    if (!response.ok) {
      const label = response.status === 401 ? "Discord rejected the configured credential (401)." : response.status === 403 ? "Discord denied access to this guild or channel (403)." : response.status === 404 ? "Discord resource was not found or is not accessible (404)." : response.status === 429 ? "Discord rate limit persisted after retries (429)." : `Discord returned HTTP ${response.status}.`;
      const retry = response.headers.get("retry-after");
      const retryHint = response.status === 429 && retry && /^\d+(?:\.\d+)?$/.test(retry)
        ? ` Retry after ${retry} seconds.` : "";
      throw Object.assign(new Error(label + retryHint), { status: response.status });
    }
    if (response.headers.get('x-ratelimit-remaining') === '0') {
      const seconds = Number(response.headers.get('x-ratelimit-reset-after'));
      if (Number.isFinite(seconds)) resumeAt = Math.max(resumeAt, Date.now() + Math.ceil(seconds*1000));
    }
    try { return await response.json(); } catch { throw new Error("Discord returned an invalid JSON response."); }
  }
  throw new Error("Discord request retry limit reached.");
}

function flattenSearch(data) {
  const seen = new Set();
  return (data.messages ?? []).map(group => Array.isArray(group) ? group.find(m => m.hit) ?? group[0] : group).filter(m => {
    if (!m?.id || seen.has(String(m.id))) return false;
    seen.add(String(m.id));
    return true;
  });
}

export async function discordListGuilds(args = {}, env = {}) {
  const pageSize = limit(args.limit, 100, 200);
  const guilds = [];
  let before = args.before ?? null;
  const pages = Math.min(limit(args.pages, 5, 20), 20);
  for (let page = 0; page < pages; page += 1) {
    const batch = await api("/users/@me/guilds", env, { limit: pageSize, before });
    guilds.push(...batch);
    if (batch.length < pageSize) { before = null; break; }
    before = batch.at(-1)?.id;
  }
  return { guilds: guilds.map(g => ({ id: String(g.id), name: g.name, owner: Boolean(g.owner), permissions: g.permissions ?? null, icon: g.icon ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png` : null })), count: guilds.length, next_cursor: guilds.length >= pageSize ? before : null, source: "discord_api", fetched_at: new Date().toISOString() };
}

export async function discordListChannels(args = {}, env = {}) {
  const guildId = validateId(args.guild_id, "guild_id");
  const channels = await api(`/guilds/${guildId}/channels`, env);
  return { guild_id: guildId, channels: channels.map(c => ({ id: String(c.id), guild_id: String(c.guild_id ?? guildId), name: c.name, type: c.type, parent_id: c.parent_id ? String(c.parent_id) : null, topic: safeText(c.topic), position: c.position ?? null, thread_metadata: c.thread_metadata ?? null, available_tags: c.available_tags ?? [], applied_tags: c.applied_tags ?? [] })), count: channels.length, source: "discord_api", fetched_at: new Date().toISOString() };
}

export async function discordSearchMessages(args = {}, env = {}) {
  const guildId = validateId(args.guild_id, "guild_id");
  const content = typeof args.query === "string" ? args.query.trim() : "";
  if (!content) throw new Error("query is required");
  const take = limit(args.limit, 25, 25);
  const offset = args.offset == null ? 0 : Number(args.offset);
  if (!Number.isInteger(offset) || offset < 0 || offset > 10000) throw new Error("offset must be an integer from 0 to 10000");
  const afterTime = validDate(args.after, "after");
  const beforeTime = validDate(args.before, "before");
  const data = await api(`/guilds/${guildId}/messages/search`, env, {
    content, channel_id: args.channel_id ? validateId(args.channel_id, "channel_id") : undefined,
    author_id: args.author_id ? validateId(args.author_id, "author_id") : undefined,
    has: args.has, offset, limit: take,
    min_id: asSnowflakeBoundary(args.after, afterTime), max_id: asSnowflakeBoundary(args.before, beforeTime),
  });
  const messages = flattenSearch(data).map(m => normalizeMessage(m, guildId)).filter(m => {
    const time = Date.parse(m.timestamp || "");
    return (!afterTime || time >= afterTime) && (!beforeTime || time <= beforeTime);
  });
  const consumed = data.messages?.length ?? 0;
  const next = offset + consumed;
  return { messages, total_results: Number(data.total_results ?? messages.length), returned: messages.length, offset, next_offset: consumed && next < Number(data.total_results ?? 0) && next <= 10000 ? next : null, source: "discord_api", fetched_at: new Date().toISOString() };
}

async function checkedMessages(guildId, channelId, params, env) {
  const channel = await api(`/channels/${channelId}`, env);
  if (channel?.guild_id !== guildId || channel.id !== channelId) throw Error('channel_mismatch');
  const rows = await api(`/channels/${channelId}/messages`, env, params);
  return rows.map(m => {
    if (m.channel_id !== channelId || (m.guild_id && m.guild_id !== guildId)) throw Error('message_mismatch');
    const result = normalizeMessage(m, guildId);
    if ([10, 11, 12].includes(channel.type)) result.thread_id = channelId;
    return result;
  });
}

export async function discordGetMessages(args = {}, env = {}) {
  const guildId = validateId(args.guild_id, "guild_id");
  const channelId = validateId(args.channel_id, "channel_id");
  const take = limit(args.limit, 50, 100);
  const params = { limit: take };
  for (const key of ["before", "after", "around"]) if (args[key]) params[key] = validateId(args[key], key);
  if (Object.keys(params).filter(k => k !== "limit").length > 1) throw new Error("Use only one of before, after, or around");
  const messages = await checkedMessages(guildId, channelId, params, env);
  return { channel_id: channelId, messages, returned: messages.length, next_cursor: messages.length === take ? messages.at(-1)?.id ?? null : null, source: "discord_api", fetched_at: new Date().toISOString() };
}

export async function discordGetMessageContext(args = {}, env = {}) {
  const guildId = validateId(args.guild_id, "guild_id");
  const channelId = validateId(args.channel_id, "channel_id");
  const messageId = validateId(args.message_id, "message_id");
  const beforeCount = args.before_count == null ? 5 : Number(args.before_count);
  const afterCount = args.after_count == null ? 5 : Number(args.after_count);
  if (![beforeCount, afterCount].every(n => Number.isInteger(n) && n >= 0 && n <= 25)) throw new Error("before_count and after_count must be integers from 0 to 25");
  const normalized = await checkedMessages(guildId, channelId, { around: messageId, limit: beforeCount + afterCount + 1 }, env);
  return { channel_id: channelId, target_message_id: messageId, found: normalized.some(m => m.id === messageId), messages: normalized, source: "discord_api", fetched_at: new Date().toISOString() };
}

export async function discordGetDailySummary(args = {}, env = {}) {
  const guildId = validateId(args.guild_id, "guild_id");
  const hours = args.hours == null ? 24 : Number(args.hours);
  const maxMessages = args.max_messages == null ? 500 : Number(args.max_messages);
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new Error("hours must be an integer from 1 to 168");
  if (!Number.isInteger(maxMessages) || maxMessages < 25 || maxMessages > 1000) throw new Error("max_messages must be an integer from 25 to 1000");
  const since = Date.now() - hours * 3600000;
  let channels = args.channel_ids;
  let apiCalls = 0;
  if (channels != null && (!Array.isArray(channels) || channels.some(x => typeof x !== "string"))) throw new Error("channel_ids must be an array of channel IDs");
  if (!channels?.length) {
    channels = (await discordListChannels({ guild_id: guildId }, env)).channels.filter(c => [0, 5, 10, 11, 12].includes(c.type)).map(c => c.id);
    apiCalls += 1;
  }
  channels = channels.map(x => validateId(x, "channel_id"));
  const messages = [];
  let truncated = false;
  for (let ci = 0; ci < channels.length && messages.length < maxMessages; ci += 1) {
    let before;
    for (let page = 0; page < 10 && messages.length < maxMessages; page += 1) {
      if (apiCalls > 0) await new Promise(resolve => setTimeout(resolve, 500));
      const raw = await checkedMessages(guildId, channels[ci], { limit: 100, before }, env);
      apiCalls += 2;
      if (!raw.length) break;
      const batch = raw.filter(m => Number.isFinite(Date.parse(m.timestamp || "")) && Date.parse(m.timestamp) >= since);
      if (batch.length > maxMessages - messages.length) truncated = true;
      messages.push(...batch.slice(0, maxMessages - messages.length));
      before = raw.at(-1)?.id;
      const oldest = Date.parse(raw.at(-1)?.timestamp || "");
      if (raw.length < 100 || !Number.isFinite(oldest) || oldest < since) break;
      if (messages.length >= maxMessages || page === 9) { truncated = true; break; }
    }
  }
  if (messages.length >= maxMessages) truncated = true;
  const byChannel = new Map();
  const byAuthor = new Map();
  for (const m of messages) {
    byChannel.set(m.channel_id, (byChannel.get(m.channel_id) ?? 0) + 1);
    const name = m.author?.username || "unknown";
    byAuthor.set(name, (byAuthor.get(name) ?? 0) + 1);
  }
  return {
    guild_id: guildId, period_hours: hours, since: new Date(since).toISOString(), until: new Date().toISOString(),
    stats: { total_messages: messages.length, channels_with_messages: byChannel.size, active_authors: byAuthor.size, api_calls: apiCalls, truncated },
    active_authors: [...byAuthor].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([author, message_count]) => ({ author, message_count })),
    channels: [...byChannel].sort((a, b) => b[1] - a[1]).map(([channel_id, message_count]) => ({ channel_id, message_count, recent_messages: messages.filter(m => m.channel_id === channel_id).sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, 5) })),
    source: "discord_api", fetched_at: new Date().toISOString(),
  };
}

export async function discordGetStatus(env = {}) {
  if (!env?.DISCORD_USER_TOKEN?.trim()) return { status: "not_configured", authenticated: false, message: "DISCORD_USER_TOKEN is not set as a Sites Secret; no Discord request was made.", source: "configuration" };
  const user = await api("/users/@me", env);
  return { status: "connected", authenticated: true, user: { id: user.id, username: user.global_name || user.username, discriminator: user.discriminator ?? null }, source: "discord_api", fetched_at: new Date().toISOString() };
}

function withResearchTransport(run) {
  return (args, env, initialOffset = 0) => {
    const token = typeof env.get === 'function' ? '\u0000' : requireToken(env);
    if (Array.isArray(args?.keywords) && args.keywords.some(keyword => typeof keyword === "string" && keyword.includes(token))) {
      throw new Error("Discord research keywords must not contain the configured credential.");
    }
    return run(args, {
      get: (path, params) => api(path, env, params),
      validateId, limit, normalizeMessage,
      safeText: value => safeText(typeof value === "string" ? value.split(token).join("[redacted token]") : value),
      validDate, asSnowflakeBoundary,
    }, initialOffset);
  };
}

export const discordReadTools = {
  discord_list_guilds: discordListGuilds,
  discord_list_channels: discordListChannels,
  discord_search_messages: discordSearchMessages,
  discord_get_messages: discordGetMessages,
  discord_get_message_context: discordGetMessageContext,
  discord_get_daily_summary: discordGetDailySummary,
  discord_get_status: discordGetStatus,
  discord_search_batch: withResearchTransport(discordSearchBatch),
  discord_list_threads: withResearchTransport(discordListThreads),
  discord_get_channel: withResearchTransport(discordGetChannel),
  discord_get_pinned_messages: withResearchTransport(discordGetPinnedMessages),
  discord_get_attachments: (args, env) => discordGetAttachments(args, env, api),
  discord_research_summary: withResearchTransport(discordResearchSummary),
};
