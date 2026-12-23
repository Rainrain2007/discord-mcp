const tool = (name, description, properties = {}, required = []) => ({
  name, description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
});
const str = { type: 'string' };
const int = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const strings = { type: 'array', items: str };

const discordChannel = {
  guild_id: { ...str, description: 'Numeric Discord server ID.' },
  channel_id: { ...str, description: 'Numeric Discord channel or thread ID.' },
};
const discordResearchQuery = {
  guild_id: discordChannel.guild_id,
  keywords: { ...strings, minItems: 1, maxItems: 5, description: 'Run separate searches for these terms and combine their matches.' },
  channel_ids: { ...strings, maxItems: 10, description: 'Restrict matches to these channel or thread IDs.' },
  author_ids: { ...strings, maxItems: 10, description: 'Restrict matches to these author IDs.' },
  after: { ...str, description: 'Lower time bound as an ISO timestamp or Discord message ID.' },
  before: { ...str, description: 'Upper time bound as an ISO timestamp or Discord message ID.' },
  max_pages: { ...int(1, 12), description: 'Total page budget across all keywords.' },
  limit: { ...int(1, 50), description: 'Maximum unique messages returned.' },
};

export const tools = [
  tool('discord_list_guilds', 'List guilds visible to the configured Discord account. Read-only.', { limit: { ...int(1, 200), description: 'Guilds per page; defaults to 100.' }, pages: { ...int(1, 20), description: 'Maximum pages to fetch; defaults to 5.' }, before: { ...str, description: 'Continue before this guild ID.' } }),
  tool('discord_list_channels', 'List channels returned by the Discord guild channels endpoint. Read-only.', { guild_id: { ...str, description: 'Required numeric Discord guild ID.' } }, ['guild_id']),
  tool('discord_search_messages', 'Search messages in a Discord guild with channel, author, date, and offset filters. Read-only.', { query: { ...str, description: 'Required message-text query.' }, guild_id: { ...str, description: 'Required numeric Discord guild ID.' }, channel_id: { ...str, description: 'Optional numeric channel ID filter.' }, author_id: { ...str, description: 'Optional numeric author ID filter.' }, has: { ...str, description: 'Optional Discord has filter passed upstream without local value validation.' }, after: { ...str, description: 'Optional inclusive lower bound: ISO date/time or Discord message ID.' }, before: { ...str, description: 'Optional inclusive upper bound: ISO date/time or Discord message ID.' }, offset: { ...int(0, 10000), description: 'Result offset; defaults to 0.' }, limit: { ...int(1, 25), description: 'Maximum results; defaults to 25.' } }, ['query', 'guild_id']),
  tool('discord_get_messages', 'Fetch one page of channel or thread messages. Omit all position fields to use the endpoint default page; provide at most one message ID in before, after, or around. Read-only.', { channel_id: { ...str, description: 'Required numeric Discord channel ID.' }, guild_id: { ...str, description: 'Required numeric Discord guild ID.' }, before: { ...str, description: 'Optional numeric message ID; use alone to position the page before a message.' }, after: { ...str, description: 'Optional numeric message ID; use alone to position the page after a message.' }, around: { ...str, description: 'Optional numeric message ID; use alone to position the page around a message.' }, limit: { ...int(1, 100), description: 'Messages per page; defaults to 50 and is capped at 100.' } }, ['guild_id', 'channel_id']),
  tool('discord_get_message_context', 'Fetch a target Discord message with surrounding channel messages. Read-only.', { guild_id: { ...str, description: 'Required numeric Discord guild ID.' }, channel_id: { ...str, description: 'Required numeric Discord channel ID.' }, message_id: { ...str, description: 'Required numeric target message ID.' }, before_count: { ...int(0, 25), description: 'Requested context count before the target; defaults to 5.' }, after_count: { ...int(0, 25), description: 'Requested context count after the target; defaults to 5. Discord returns a combined around window, so exact directional counts are not guaranteed.' } }, ['guild_id', 'channel_id', 'message_id']),
  tool('discord_get_daily_summary', 'Summarize message activity in the last 24 hours or selected period (up to 7 days). Read-only.', { guild_id: { ...str, description: 'Required numeric Discord guild ID.' }, channel_ids: { ...strings, description: 'Optional channel IDs; empty or omitted scans eligible guild channels.' }, hours: { ...int(1, 168), description: 'Lookback period in hours; defaults to 24.' }, max_messages: { ...int(25, 1000), description: 'Maximum messages to inspect; defaults to 500.' } }, ['guild_id']),
  tool('discord_get_status', 'Check whether a Discord credential is configured and, if so, verify read access. Read-only.', {}),
  tool('discord_search_batch', 'Search several Discord keywords with bounded pagination, deduplication, and source message links. Read-only.', discordResearchQuery, ['guild_id', 'keywords']),
  tool('discord_list_threads', 'List accessible active or archived forum posts and discussion threads under a specified parent channel. Read-only.', {
    ...discordChannel,
    state: { type: 'string', enum: ['all', 'active', 'archived'] },
    pages: { ...int(1, 4), description: 'Maximum pages per state.' },
    limit: { ...int(1, 100), description: 'Maximum threads per requested state.' },
    active_offset: int(0, 10000),
    archived_offset: int(0, 10000),
  }, ['guild_id', 'channel_id']),
  tool('discord_get_channel', 'Read a server channel or thread and its parent metadata. Read-only.', discordChannel, ['guild_id', 'channel_id']),
  tool('discord_get_pinned_messages', 'Read pinned messages in a server channel or thread. Read-only.', {
    ...discordChannel,
    limit: int(1, 50), pages: int(1, 4), before: { ...str, description: 'ISO timestamp of the oldest pin already read.' },
  }, ['guild_id', 'channel_id']),
  tool('discord_get_attachments', 'Read supported attachments from specific messages in a server channel or thread. Read-only.', {
    ...discordChannel,
    message_ids: { ...strings, minItems: 1, maxItems: 5, description: 'Numeric IDs of the source messages.' },
    metadata_only: { type: 'boolean', description: 'Return metadata and source links without downloading file content.' },
  }, ['guild_id', 'channel_id', 'message_ids']),
  tool('discord_research_summary', 'Group source messages as self-reports, speculation, or other reported claims. Includes message links and observed Discord metadata. Read-only.', discordResearchQuery, ['guild_id', 'keywords']),
];

export function formatExperimentalToolResult(name, value) {
  if (name !== 'discord_get_attachments') return null;
  const media = [];
  const attachments = value.attachments.map(({ data_base64, ...item }) => {
    if (!data_base64) return item;
    if (item.content_type.startsWith('image/')) {
      media.push({ type: 'image', mimeType: item.content_type, data: data_base64 });
    } else {
      media.push({
        type: 'resource',
        resource: {
          uri: `${item.citation}#attachment-${encodeURIComponent(item.attachment_id)}`,
          mimeType: item.content_type,
          blob: data_base64,
        },
      });
    }
    return { ...item, content_index: media.length };
  });
  const data = { ...value, attachments };
  return { content: [{ type: 'text', text: JSON.stringify(data) }, ...media], structuredContent: data };
}
