const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 50;
const MAX_KEYWORDS = 5;
const MAX_FILTER_IDS = 10;
const MAX_PAGES = 12;
const PAGE_SIZE = 25;

function positiveLimit(value, fallback, max, label) {
  const n = value == null ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`${label} must be an integer from 1 to ${max}`);
  return n;
}

function cleanKeywords(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_KEYWORDS) {
    throw new Error(`keywords must contain 1 to ${MAX_KEYWORDS} non-empty strings`);
  }
  const keywords = value.map(x => typeof x === 'string' ? x.trim() : '');
  if (keywords.some(x => !x || x.length > 1024)) throw new Error('each keyword must contain 1 to 1024 characters');
  if (new Set(keywords.map(x => x.toLocaleLowerCase())).size !== keywords.length) throw new Error('keywords must be unique');
  return keywords;
}

function cleanIds(value, label, ctx) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_FILTER_IDS) throw new Error(`${label} must contain at most ${MAX_FILTER_IDS} numeric IDs`);
  return [...new Set(value.map(x => ctx.validateId(x, label)))];
}

function dateBounds(args, ctx) {
  const after = ctx.validDate(args.after, 'after');
  const before = ctx.validDate(args.before, 'before');
  if (after != null && before != null && after > before) throw new Error('after must be earlier than or equal to before');
  return {
    after,
    before,
    min_id: ctx.asSnowflakeBoundary(args.after, after),
    max_id: ctx.asSnowflakeBoundary(args.before, before),
  };
}

function searchGroups(data) {
  if (!Array.isArray(data?.messages)) throw new Error('Discord returned an invalid search page.');
  return data.messages;
}

function firstMessage(group) {
  if (Array.isArray(group)) return group.find(message => message?.hit === true) ?? group[0] ?? null;
  return group ?? null;
}

function researchMessage(message, guildId, ctx) {
  return {
    id: String(message.id),
    guild_id: String(message.guild_id ?? guildId),
    channel_id: String(message.channel_id ?? ''),
    author: message.author ? {
      id: message.author.id == null ? null : String(message.author.id),
      username: message.author.global_name || message.author.username || null,
    } : null,
    content: ctx.safeText(typeof message.content === 'string' ? message.content : ''),
    timestamp: message.timestamp ?? null,
    message_url: message.channel_id ? `https://discord.com/channels/${guildId}/${message.channel_id}/${message.id}` : null,
  };
}

function withinBounds(message, after, before) {
  const timestamp = Date.parse(message?.timestamp ?? '');
  return (after == null || (Number.isFinite(timestamp) && timestamp >= after)) &&
    (before == null || (Number.isFinite(timestamp) && timestamp <= before));
}

function errStatus(error) {
  const status = Number(error?.status ?? error?.response?.status);
  return Number.isInteger(status) ? status : null;
}

function safeError(error, ctx) {
  return ctx.safeText(typeof error?.message === 'string' ? error.message : 'Discord search failed');
}

/**
 * Bounded, read-only multi-keyword Discord guild search.
 * Each upstream page is at most 25 results and page requests are capped by max_pages.
 */
export async function discordSearchBatch(args = {}, ctx) {
  if (!ctx) throw new Error('Discord research context is required');
  const guildId = ctx.validateId(args.guild_id, 'guild_id');
  const keywords = cleanKeywords(args.keywords);
  const channelIds = cleanIds(args.channel_ids, 'channel_id', ctx);
  const authorIds = cleanIds(args.author_ids, 'author_id', ctx);
  const maxPages = positiveLimit(args.max_pages, Math.max(4, keywords.length), MAX_PAGES, 'max_pages');
  const resultLimit = positiveLimit(args.limit, DEFAULT_LIMIT, MAX_LIMIT, 'limit');
  const bounds = dateBounds(args, ctx);
  const pageSize = Math.min(PAGE_SIZE, resultLimit);

  const states = keywords.map(keyword => ({ keyword, offset: 0, done: false, failed: false, api_total_results: null }));
  const byId = new Map();
  const pageErrors = [];
  let pagesAttempted = 0;
  let pagesFetched = 0;
  let rawHits = 0;
  let truncationReason = null;

  while (pagesAttempted < maxPages && byId.size < resultLimit && states.some(s => !s.done && !s.failed)) {
    let madeProgress = false;
    for (const state of states) {
      if (state.done || state.failed || pagesAttempted >= maxPages || byId.size >= resultLimit) continue;
      const params = {
        content: state.keyword,
        offset: state.offset,
        limit: pageSize,
        min_id: bounds.min_id,
        max_id: bounds.max_id,
      };
      if (channelIds.length) params.channel_id = channelIds;
      if (authorIds.length) params.author_id = authorIds;

      let data;
      let groups;
      pagesAttempted += 1;
      try {
        data = await ctx.get(`/guilds/${guildId}/messages/search`, params);
        groups = searchGroups(data);
      } catch (error) {
        const status = errStatus(error);
        if (status === 401) throw error;
        pageErrors.push({ keyword: state.keyword, offset: state.offset, status, error: safeError(error, ctx) });
        state.failed = true;
        if (status === 202) truncationReason = 'index_pending';
        else truncationReason ??= 'upstream_error';
        if (status === 429) {
          truncationReason = 'rate_limited';
          for (const pending of states) if (!pending.done) pending.failed = true;
          break;
        }
        continue;
      }

      pagesFetched += 1;
      madeProgress = true;
      rawHits += groups.length;
      if (Number.isInteger(data.total_results) && data.total_results >= 0) state.api_total_results = data.total_results;

      for (const group of groups) {
        state.offset++;
        const raw = firstMessage(group);
        if (!/^\d{1,24}$/.test(String(raw?.id)) || !/^\d{1,24}$/.test(String(raw?.channel_id))) continue;
        if (raw.guild_id != null && String(raw.guild_id) !== guildId) continue;
        const id = String(raw.id);
        const message = researchMessage(raw, guildId, ctx);
        if (channelIds.length && !channelIds.includes(message.channel_id)) continue;
        if (authorIds.length && !authorIds.includes(message.author?.id)) continue;
        if (!withinBounds(message, bounds.after, bounds.before)) continue;
        const existing = byId.get(id);
        if (existing) {
          if (!existing.matched_keywords.includes(state.keyword)) existing.matched_keywords.push(state.keyword);
          continue;
        }
        byId.set(id, { ...message, matched_keywords: [state.keyword] });
        if (byId.size >= resultLimit) break;
      }

      // Discord's result count and page length can drift while messages change. Advance by
      // raw groups, and only treat an empty page as exhausted; do not claim a stable snapshot.
      if (groups.length === 0) state.done = true;
      else if (state.offset > 9975) {
        state.done = true;
        truncationReason ??= 'offset_ceiling';
      }
      if (pagesAttempted >= maxPages || byId.size >= resultLimit) break;
    }
    if (!madeProgress) break;
  }

  if (pagesFetched === 0 && pageErrors.length) {
    throw Object.assign(new Error(pageErrors[0].error), { status: pageErrors[0].status });
  }
  const remaining = states.filter(s => !s.done);
  if (remaining.length && byId.size < resultLimit) truncationReason ??= pagesAttempted >= maxPages ? 'page_budget' : 'partial_coverage';
  if (byId.size >= resultLimit && remaining.length) truncationReason ??= 'result_limit';

  return {
    guild_id: guildId,
    query: { keywords, channel_ids: channelIds, author_ids: authorIds, after: args.after ?? null, before: args.before ?? null },
    messages: [...byId.values()],
    returned: byId.size,
    requested_limit: resultLimit,
    pages_attempted: pagesAttempted,
    pages_fetched: pagesFetched,
    max_pages: maxPages,
    raw_hits: rawHits,
    keyword_coverage: states.map(s => ({ keyword: s.keyword, next_offset: s.offset, api_total_results: s.api_total_results, exhausted: s.done, failed: s.failed })),
    partial_coverage: remaining.length > 0 || pageErrors.length > 0,
    truncated: Boolean(truncationReason),
    truncation_reason: truncationReason,
    errors: pageErrors,
    source: 'discord_api_guild_search',
    fetched_at: new Date().toISOString(),
    evidence_note: 'Search results are a bounded, non-snapshot sample. Discord total_results and page lengths can change or under-report; absence from these results is not evidence of absence.',
  };
}

const selfReportPattern = /\b(i|we|my|our)\b.{0,60}\b(saw|used|tested|experienced|measured|observed|found|remember|had|was|were)\b|(我|我们|本人)(曾|亲自|使用|测试|经历|观察|测量|发现|记得|有过|看见)/iu;
const reportedPattern = /\b(according to|reportedly|allegedly|sources say|someone said|users report|people say|heard that|was told)\b|据(说|称|报道)|有人(说|称|提到)|听说|转述/iu;
const speculationPattern = /\b(maybe|might|may|could|perhaps|possibly|probably|likely|seems?|appears?|guess|speculate|i think|i suspect)\b|可能|也许|大概|或许|推测|猜测|看起来|似乎|我觉得|我猜/iu;

function classifyClaim(content) {
  if (speculationPattern.test(content)) return { type: 'speculation', basis: 'uncertainty or inference wording' };
  if (reportedPattern.test(content)) return { type: 'reported', basis: 'explicit hearsay or attribution wording' };
  if (selfReportPattern.test(content)) return { type: 'self_report', basis: 'first-person or experience-report wording' };
  return { type: 'unclassified', basis: 'no reliable wording cue detected' };
}

/**
 * Research-oriented result packaging. The text classification is heuristic and never
 * establishes that a user-authored claim is true.
 */
export async function discordResearchSummary(args = {}, ctx) {
  const { messages, ...batch } = await discordSearchBatch(args, ctx);
  const evidence = messages.map(message => {
    const claim = classifyClaim(message.content ?? '');
    return {
      message_id: message.id,
      source_metadata: {
        platform: 'discord',
        guild_id: message.guild_id ?? batch.guild_id,
        channel_id: message.channel_id,
        author: message.author,
        timestamp: message.timestamp,
        message_url: message.message_url,
      },
      original_text: message.content,
      matched_keywords: message.matched_keywords,
      claim_type: claim.type,
      classification_basis: claim.basis,
      epistemic_status: 'unverified_user_generated_content',
    };
  });
  const buckets = { self_report: 0, reported: 0, speculation: 0, unclassified: 0 };
  for (const item of evidence) buckets[item.claim_type]++;
  return {
    ...batch,
    evidence_summary: {
      evidence_count: evidence.length,
      buckets,
      evidence,
      verified_platform_metadata: ['message_id', 'guild_id', 'channel_id', 'author identity fields returned by Discord', 'timestamp returned by Discord', 'message URL derived from IDs'],
      independently_verified_claims: [],
      content_assessment: 'Claim-type buckets are wording heuristics only. Message metadata can be attributed to the Discord API response; message contents remain user-generated and are not independently verified.',
      coverage: { pages_fetched: batch.pages_fetched, max_pages: batch.max_pages, partial_coverage: batch.partial_coverage, truncated: batch.truncated, truncation_reason: batch.truncation_reason, keyword_coverage: batch.keyword_coverage },
    },
  };
}
