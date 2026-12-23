import { discordReadTools as v94 } from './discord.js';

const numeric = /^\d{1,24}$/;
const order = (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) || Number(BigInt(a.id) - BigInt(b.id));
const key = m => `${m.guild_id}/${m.channel_id}/${m.id}`;
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const identity = ['id', 'guild_id', 'channel_id', 'message_url'];
const compact = ['content', 'author', 'timestamp', 'message_reference', 'reference_status', 'matched_keywords'];

export function project(m, a) {
  if (!a.fields && a.mode === 'standard') {
    const { referenced_message, ...result } = m;
    return { ...result, referenced_message: referenced_message ? project(referenced_message,{mode:'compact'}) : null };
  }
  if (!a.fields && a.mode !== 'compact') return m;
  const keys = new Set([...identity, ...(a.fields ?? compact)]);
  return Object.fromEntries(Object.entries(m).filter(([k]) => keys.has(k)));
}

export function page(rows, a) {
  const start = a.offset ?? 0, limit = a.limit ?? 25;
  const messages = [];
  let used = 2;
  for (const m of rows.slice(start, start + limit)) {
    let item = project(m, a);
    if (used + bytes(item) + 1 > (a.max_bytes ?? 256000)) {
      if (messages.length) break;
      item = { ...project(m, {fields: []}), status: 'increase_max_bytes' };
    }
    used += bytes(item) + 1;
    messages.push(item);
  }
  const remaining = Math.max(0, rows.length - start - messages.length);
  return { messages, returned: messages.length, available: rows.length, remaining,
    next_offset: remaining ? start + messages.length : null, truncated: remaining > 0 };
}

export function resource(input, defaults = {}) {
  if (numeric.test(input) && numeric.test(defaults.guild_id) && numeric.test(defaults.channel_id)) {
    return { guild_id: defaults.guild_id, channel_id: defaults.channel_id, message_id: input };
  }
  const match = /^https:\/\/(?:(?:canary|ptb)\.)?discord\.com\/channels\/(\d{1,24})(?:\/(\d{1,24})(?:\/(\d{1,24}))?)?\/?(?:[?#].*)?$/.exec(input);
  if (!match) throw Error('invalid_discord_resource');
  const [, guild_id, channel_id, message_id] = match;
  return { guild_id, channel_id, message_id };
}

export function failure(e) {
  return ({401:'authorization_required',403:'permission_denied',404:'deleted_or_unavailable',429:'rate_limited',202:'index_pending'})[e.status]
    ?? (['channel_mismatch','message_mismatch','invalid_discord_resource'].includes(e.message) ? e.message : 'unavailable');
}

export async function batch(a, env) {
  const items = [], found = new Map(), reads = new Map();
  const radius = a.context ?? 0;
  async function fetchTarget(t, count) {
    const id = `${t.guild_id}/${t.channel_id}/${t.message_id}`;
    if (!count && found.has(id)) return found.get(id);
    if (!reads.has(id)) reads.set(id, v94.discord_get_message_context({ ...t, before_count: count, after_count: count }, env));
    const { messages } = await reads.get(id);
    const target = messages.find(m => key(m) === id);
    if (!target) return null;
    for (const m of messages) found.set(key(m), m);
    return target;
  }
  for (const input of new Set(a.targets)) {
    const item = { target: input, status: 'ok', chain: [] };
    items.push(item);
    try {
      let t = resource(input, a);
      if (!t.channel_id) {
        item.channels = (await v94.discord_list_channels(t, env)).channels;
        continue;
      }
      if (!t.message_id) {
        item.metadata = await v94.discord_get_channel(t, env);
        continue;
      }
      const seen = new Set();
      for (let n = 0; n <= (a.depth ?? 2); n++) {
        const id = `${t.guild_id}/${t.channel_id}/${t.message_id}`;
        if (seen.has(id)) { item.status = 'cycle'; break; }
        seen.add(id);
        const m = await fetchTarget(t, n === 0 ? radius : 0);
        if (!m) { item.status = 'deleted_or_unavailable'; break; }
        item.chain.push(m.message_url);
        const r = m.message_reference;
        if (!r?.message_id) break;
        t = { guild_id: r.guild_id ?? m.guild_id, channel_id: r.channel_id ?? m.channel_id, message_id: r.message_id };
        if (n === (a.depth ?? 2)) item.status = 'depth_limit';
      }
    } catch (e) { item.status = failure(e); }
  }
  return { items, ...page([...found.values()].sort(order), a), windows: reads.size, deduplicated: true };
}

export async function discussion(a, env) {
  const { guild_id, channel_id } = a;
  const meta = await v94.discord_get_channel({guild_id, channel_id}, env);
  const rows = new Map();
  let before = a.before, pages = 0, last = null;
  do {
    last = await v94.discord_get_messages({ guild_id, channel_id, before, limit: 100 }, env);
    pages++;
    for (const m of last.messages) rows.set(m.id, m);
    if (before && before === last.next_cursor) throw Error('cursor_stalled');
    before = last.next_cursor;
  } while (before && pages < (a.pages ?? 2));
  const all = [...rows.values()].sort(order);
  const selected = a.reply_to ? all.filter(m => m.message_reference?.message_id === a.reply_to) : all;
  const result = page(selected, a);
  const isThread = [10,11,12].includes(meta.channel.type);
  const parent = isThread && meta.channel.parent_id ? `https://discord.com/channels/${guild_id}/${meta.channel.parent_id}/${channel_id}` : null;
  return { ...meta, ...result, starter_candidate: parent, pages, scanned: all.length, next_before: before,
    truncated: result.truncated || !!before, coverage: a.reply_to ? 'direct_replies_in_scanned_channel' : 'channel_window' };
}

const lower = s => s.normalize('NFKC').toLowerCase();
function filters(m, a) {
  const text = lower(m.content);
  return (!a.author_ids?.length || a.author_ids.includes(m.author?.id))
    && (!a.attachment_types?.length || m.attachments.some(f => a.attachment_types.some(t => f.content_type?.startsWith(t) || f.filename?.toLowerCase().endsWith('.'+lower(t)))))
    && (!a.all || a.all.every(t => text.includes(lower(t))))
    && (!a.exclude || !a.exclude.some(t => text.includes(lower(t))))
    && (!a.phrase || text.includes(lower(a.phrase)));
}

export function plan(a) {
  const ranges = a.ranges?.length ? a.ranges : [{}];
  const words = [...new Set(a.keywords.map(x => x.trim()))];
  if (words.some(x => !x)) throw Error('empty_keyword');
  const queue = [];
  for (const range of ranges) {
    if (['after','before'].some(k => range[k] != null && !Number.isFinite(Date.parse(range[k])))
        || Date.parse(range.after) > Date.parse(range.before)) throw Error('invalid_time_range');
    for (const scope of a.scopes) {
      if (!numeric.test(scope.guild_id) || scope.channel_ids?.some(id => !numeric.test(id))) throw Error('invalid_scope');
      for (const query of words) queue.push({ ...scope, ...range, query, offset: 0 });
    }
  }
  if (queue.length > 200) throw Error('narrow_query');
  return { queue, sources: queue.map(q => ({ ...q, pages: 0, hits: 0, status: 'pending' })),
    pending: queue.map((_,i) => i), pages: 0, evidence: {}, duplicates: 0 };
}

function heat(m) { return m.reactions.reduce((n, r) => n + Number(r.count || 0), 0); }
export function ranked(state, a) {
  return Object.values(state.evidence).sort((x, y) => {
    if (a.sort === 'oldest') return order(x,y);
    if (a.sort === 'heat' && heat(x) !== heat(y)) return heat(y) - heat(x);
    if (a.sort === 'relevance' && x.matched_keywords.length !== y.matched_keywords.length) return y.matched_keywords.length - x.matched_keywords.length;
    return order(y,x);
  });
}

// Round-robin pages. A page is a checkpoint: never move its offset before consuming the hits.
export async function step(state, a, env, count = 1) {
  const slots = state.pending.slice(0, count);
  const pages = await Promise.allSettled(slots.map(i => {
    const q = state.queue[i];
    return v94.discord_search_batch({ guild_id: q.guild_id, channel_ids: q.channel_ids,
      keywords: [q.query], after: q.after, before: q.before, max_pages: 1, limit: 25 }, env, q.offset);
  }));
  for (const [index, response] of pages.entries()) {
    const i = state.pending.shift(), q = state.queue[i], source = state.sources[i];
    state.pages++; source.pages++;
    if (response.status === 'rejected') { source.status = failure(response.reason); continue; }
    const data = response.value;
    const info = data.keyword_coverage[0];
    for (const m of data.messages) {
      if (!filters(m, a)) continue;
      source.hits++;
      const k = key(m);
      if (!state.evidence[k] && a.max_results && Object.keys(state.evidence).length >= a.max_results) {
        source.status = 'result_limit';
        break;
      }
      if (!state.evidence[k]) state.evidence[k] = m;
      else {
        state.duplicates++;
        const list = state.evidence[k].matched_keywords;
        if (!list.includes(q.query)) list.push(q.query);
      }
    }
    source.estimated_total = info.api_total_results;
    if (source.status === 'result_limit') continue;
    if (info.exhausted) source.status = 'exhausted';
    else if (info.next_offset <= q.offset || info.next_offset > 9975) source.status = 'offset_limit';
    else {
      q.offset = source.offset = info.next_offset;
      state.pending.push(i);
    }
  }
}

export function report(state, a) {
  const result = page(ranked(state, a), a);
  const partial = state.sources.some(s => s.status !== 'exhausted');
  return { ...result, pages: state.pages, coverage: state.sources, duplicates: state.duplicates,
    partial_coverage: partial, truncated: partial || result.truncated, remaining_upstream: partial ? null : 0,
    evidence_note: 'Upstream indexing may omit threads and archives. Counts are not a snapshot.' };
}

export async function deep(a, env) {
  const state = plan(a), deadline = Date.now() + (a.seconds ?? 15)*1000;
  const budget = a.pages ?? 6;
  while (state.pending.length && state.pages < budget && Date.now() < deadline) {
    await step(state, a, env, Math.min(budget - state.pages, a.concurrency ?? 1));
    if (state.sources.some(s => s.status === 'rate_limited')) break;
  }
  const data = report(state, a);
  if ((a.context || a.depth) && data.messages.length) {
    const hits = data.messages.slice(0, a.expand ?? 3);
    data.related = await batch({ targets: hits.map(m => m.message_url), context: a.context, depth: a.depth ?? 0,
      mode: a.mode, fields: a.fields, limit: 100, max_bytes: a.max_bytes }, env);
  }
  return data;
}
