const THREAD_SEARCH = (channelId) => `/channels/${channelId}/threads/search`;
const SNOWFLAKE = /^\d{1,24}$/;
const DISCORD_EPOCH = 1420070400000n;

function snowflakeTime(id) {
  if (id == null || !SNOWFLAKE.test(String(id))) return null;
  const date = new Date(Number((BigInt(id) >> 22n) + DISCORD_EPOCH));
  return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}

function requireContext(ctx) {
  for (const name of ["get", "validateId", "limit", "normalizeMessage", "safeText"]) {
    if (typeof ctx?.[name] !== "function") throw new Error(`Discord channel adapter requires ctx.${name}`);
  }
}

function channelView(channel, ctx) {
  return {
    id: String(channel.id),
    guild_id: channel.guild_id == null ? null : String(channel.guild_id),
    name: ctx.safeText(channel.name),
    type: channel.type ?? null,
    parent_id: channel.parent_id == null ? null : String(channel.parent_id),
    position: channel.position ?? null,
    topic: channel.topic == null ? null : ctx.safeText(channel.topic),
    last_message_id: channel.last_message_id == null ? null : String(channel.last_message_id),
    last_pin_timestamp: channel.last_pin_timestamp ?? null,
    ...(channel.thread_metadata ? threadTimes(channel) : {}),
    message_count: channel.message_count ?? null,
    total_message_sent: channel.total_message_sent ?? null,
  };
}

async function getBoundChannel(guildId, channelId, ctx) {
  const channel = await ctx.get(`/channels/${channelId}`);
  if (String(channel?.id ?? "") !== channelId || String(channel?.guild_id ?? "") !== guildId) {
    throw new Error("Discord channel does not belong to the requested guild.");
  }
  return channel;
}

function numericOffset(value, name) {
  const n = value == null ? 0 : Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 10000) throw new Error(`${name} must be an integer from 0 to 10000`);
  return n;
}

function threadTimes(thread) {
  const created = thread.thread_metadata?.create_timestamp ?? snowflakeTime(thread.id);
  const lastMessage = snowflakeTime(thread.last_message_id);
  return {
    created_at: created ?? null,
    last_activity_at: lastMessage,
    last_activity_source: lastMessage ? "last_message_id" : null,
    archived: thread.thread_metadata?.archived ?? null,
    archive_timestamp: thread.thread_metadata?.archive_timestamp ?? null,
  };
}

function threadView(thread, guildId, parentId, archived, ctx) {
  return {
    id: String(thread.id),
    guild_id: String(thread.guild_id ?? guildId),
    parent_id: String(thread.parent_id ?? parentId),
    name: ctx.safeText(thread.name),
    type: thread.type ?? null,
    ...threadTimes(thread),
    archived: thread.thread_metadata?.archived ?? archived,
    locked: Boolean(thread.thread_metadata?.locked),
    auto_archive_duration: thread.thread_metadata?.auto_archive_duration ?? null,
    last_message_id: thread.last_message_id == null ? null : String(thread.last_message_id),
    last_pin_timestamp: thread.last_pin_timestamp ?? null,
    message_count: thread.message_count ?? null,
    total_message_sent: thread.total_message_sent ?? null,
    thread_url: `https://discord.com/channels/${guildId}/${thread.id}`,
  };
}

async function readThreadState({ guildId, channelId, archived, offset, pages, resultLimit, ctx }) {
  const threads = [];
  const seen = new Set();
  let currentOffset = offset;
  let hasMore = false;
  let requests = 0;
  let error = null;

  while (requests < pages && threads.length < resultLimit) {
    requests += 1;
    let response;
    try {
      response = await ctx.get(THREAD_SEARCH(channelId), {
        archived: String(archived),
        sort_by: "last_message_time",
        sort_order: "desc",
        offset: currentOffset,
      });
      if (!Array.isArray(response?.threads)) throw new Error("Discord returned an invalid thread page.");
    } catch (cause) {
      if (cause.status === 401) throw cause;
      error = cause;
      break;
    }
    const batch = response.threads;
    if (!batch.length) {
      hasMore = Boolean(response?.has_more);
      break;
    }

    let consumed = 0;
    for (const thread of batch) {
      if (threads.length >= resultLimit) break;
      consumed += 1;
      const id = String(thread?.id ?? "");
      if (!SNOWFLAKE.test(id) || String(thread?.parent_id ?? "") !== channelId) continue;
      if (thread.guild_id != null && String(thread.guild_id) !== guildId) continue;
      if (!seen.has(id)) {
        seen.add(id);
        threads.push(threadView(thread, guildId, channelId, archived, ctx));
      }
    }
    currentOffset += consumed;
    hasMore = Boolean(response.has_more) || consumed < batch.length;
    if (!hasMore || consumed === 0 || currentOffset > 10000) break;
  }

  return { threads, next_offset: currentOffset <= 10000 && (hasMore || error) ? currentOffset : null, has_more: hasMore, pages_fetched: requests, error };
}

export async function discordGetChannel(args = {}, ctx = {}) {
  requireContext(ctx);
  const guildId = ctx.validateId(args.guild_id, "guild_id");
  const channelId = ctx.validateId(args.channel_id, "channel_id");
  const channel = await getBoundChannel(guildId, channelId, ctx);
  let parent = null;
  let parent_error = null;

  if (channel.parent_id) {
    try {
      const parentId = ctx.validateId(String(channel.parent_id), "parent_id");
      parent = channelView(await getBoundChannel(guildId, parentId, ctx), ctx);
    } catch (error) {
      parent_error = ctx.safeText(error?.message || "Discord parent channel could not be read.");
    }
  }

  return {
    channel: channelView(channel, ctx),
    parent,
    ...(parent_error ? { parent_error } : {}),
    source: "discord_api",
    fetched_at: new Date().toISOString(),
  };
}

export async function discordListThreads(args = {}, ctx = {}) {
  requireContext(ctx);
  const guildId = ctx.validateId(args.guild_id, "guild_id");
  const channelId = ctx.validateId(args.channel_id, "channel_id");
  const state = args.state ?? "all";
  if (!["active", "archived", "all"].includes(state)) throw new Error("state must be active, archived, or all");
  const pages = ctx.limit(args.pages, 2, 4);
  const resultLimit = ctx.limit(args.limit, 50, 100);
  const activeOffset = numericOffset(args.active_offset, "active_offset");
  const archivedOffset = numericOffset(args.archived_offset, "archived_offset");
  const wantsActive = state === "active" || state === "all";
  const wantsArchived = state === "archived" || state === "all";

  const parent = await getBoundChannel(guildId, channelId, ctx);
  if (![0, 5, 15, 16].includes(parent.type)) throw new Error("channel_id must identify a text, announcement, forum, or media parent channel.");
  const empty = { threads: [], next_offset: null, has_more: false, pages_fetched: 0 };
  const activeResult = wantsActive
    ? await readThreadState({ guildId, channelId, archived: false, offset: activeOffset, pages, resultLimit, ctx })
    : empty;
  const activeRateLimited = activeResult.error?.status === 429;
  const archivedResult = wantsArchived && !activeRateLimited
    ? await readThreadState({ guildId, channelId, archived: true, offset: archivedOffset, pages, resultLimit, ctx })
    : wantsArchived ? { ...empty, error: activeResult.error, next_offset: archivedOffset } : empty;

  const errors = [];
  for (const [kind, result] of [["active", activeResult], ["archived", archivedResult]]) {
    if (result.error) errors.push({ state: kind, status: Number.isInteger(result.error.status) ? result.error.status : null, message: ctx.safeText(result.error.message || "Discord thread request failed.") });
  }
  if (errors.length === Number(wantsActive) + Number(wantsArchived) && !activeResult.threads.length && !archivedResult.threads.length) {
    const error = new Error(errors.map(item => `${item.state}: ${item.message}`).join("; "));
    error.status = errors[0].status;
    throw error;
  }

  const all = [...(activeResult.threads ?? []), ...(archivedResult.threads ?? [])];
  const deduped = [];
  const seen = new Set();
  for (const thread of all) {
    if (seen.has(thread.id)) continue;
    seen.add(thread.id);
    deduped.push(thread);
  }
  return {
    guild_id: guildId,
    parent_channel_id: channelId,
    parent_channel: { id: channelId, name: ctx.safeText(parent.name), type: parent.type },
    state,
    threads: deduped,
    next_offsets: { active: activeResult.next_offset, archived: archivedResult.next_offset },
    has_more: { active: Boolean(activeResult.has_more), archived: Boolean(archivedResult.has_more) },
    pages_fetched: { active: activeResult.pages_fetched ?? 0, archived: archivedResult.pages_fetched ?? 0 },
    partial: errors.length > 0,
    errors,
    source: "discord_api_thread_search",
    fetched_at: new Date().toISOString(),
  };
}

function pinMessageView(pin, guildId, ctx) {
  const message = pin?.message ?? {};
  const normalized = ctx.normalizeMessage(message, guildId);
  return {
    ...normalized,
    attachments: (message.attachments ?? []).map(item => ({
      filename: ctx.safeText(item.filename),
      content_type: item.content_type ?? null,
      size: item.size ?? null,
    })),
    pinned_at: pin?.pinned_at ?? null,
  };
}

export async function discordGetPinnedMessages(args = {}, ctx = {}) {
  requireContext(ctx);
  const guildId = ctx.validateId(args.guild_id, "guild_id");
  const channelId = ctx.validateId(args.channel_id, "channel_id");
  const pageSize = ctx.limit(args.limit, 50, 50);
  const pages = ctx.limit(args.pages, 1, 4);
  let before = args.before ?? undefined;
  if (before != null && (!Number.isFinite(Date.parse(before)) || typeof before !== "string")) {
    throw new Error("before must be a valid ISO8601 pinned_at timestamp");
  }
  await getBoundChannel(guildId, channelId, ctx);

  const messages = [];
  const seen = new Set();
  let hasMore = false;
  let requests = 0;
  let nextBefore = before ?? null;
  while (requests < pages && messages.length < pageSize * pages) {
    const response = await ctx.get(`/channels/${channelId}/messages/pins`, { limit: pageSize, before });
    requests += 1;
    if (!Array.isArray(response?.items)) throw new Error("Discord returned an invalid pins page.");
    const items = response.items;
    for (const pin of items) {
      const id = String(pin?.message?.id ?? "");
      if (!SNOWFLAKE.test(id) || seen.has(id) || String(pin.message.channel_id) !== channelId) continue;
      if (pin.message.guild_id != null && String(pin.message.guild_id) !== guildId) continue;
      seen.add(id);
      messages.push(pinMessageView(pin, guildId, ctx));
    }
    hasMore = Boolean(response?.has_more);
    const cursor = items.at(-1)?.pinned_at;
    if (!hasMore || !items.length || typeof cursor !== "string" || cursor === before) break;
    before = cursor;
    nextBefore = cursor;
  }

  return {
    guild_id: guildId,
    channel_id: channelId,
    messages,
    returned: messages.length,
    next_before: hasMore ? nextBefore : null,
    has_more: hasMore,
    pages_fetched: requests,
    source: "discord_api",
    fetched_at: new Date().toISOString(),
  };
}
