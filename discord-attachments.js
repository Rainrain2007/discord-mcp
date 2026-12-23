const ID = /^\d{1,24}$/;
const API_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const MAX_MESSAGES = 5;
const MAX_ATTACHMENTS = 10;
const MAX_BINARY_BYTES = 384 * 1024; // 512 KiB once base64 encoded.
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 768 * 1024;

function validateId(value, label) {
  if (typeof value !== "string" || !ID.test(value)) throw new Error(`${label} must be a Discord numeric ID`);
  return value;
}

function redactKnownSecret(value, secret) {
  let text = String(value ?? "");
  if (typeof secret === "string" && secret.length >= 6) text = text.split(secret).join("[redacted credential]");
  return text;
}

function safeFilename(value, secret) {
  const name = typeof value === "string" ? value : "attachment";
  return redactKnownSecret(name.split(/[\\/]/).at(-1), secret).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 180) || "attachment";
}

function normalizeMime(value) {
  return String(value ?? "").split(";", 1)[0].trim().toLowerCase();
}

function byteLength(value) {
  return new TextEncoder().encode(value).byteLength;
}

function encodeBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}

function validateCdnUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Attachment URL is invalid"); }
  if (url.protocol !== "https:" || !API_HOSTS.has(url.hostname.toLowerCase()) || (url.port && url.port !== "443") || url.username || url.password || !url.pathname.startsWith("/attachments/")) {
    throw new Error("Attachment URL is outside the Discord CDN allowlist");
  }
  return url;
}

async function readBounded(response, maxBytes) {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    try { await response.body?.cancel(); } catch {}
    return null;
  }
  if (!response.body?.getReader) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

function hasBytes(bytes, signature, offset = 0) {
  return signature.every((value, index) => bytes[offset + index] === value);
}

function verifyMime(mime, bytes) {
  if (mime === "image/png") return hasBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (mime === "image/jpeg") return hasBytes(bytes, [0xff, 0xd8, 0xff]);
  if (mime === "image/gif") return hasBytes(bytes, [0x47, 0x49, 0x46, 0x38]) && (hasBytes(bytes, [0x37, 0x61], 4) || hasBytes(bytes, [0x39, 0x61], 4));
  if (mime === "image/webp") return hasBytes(bytes, [0x52, 0x49, 0x46, 0x46]) && hasBytes(bytes, [0x57, 0x45, 0x42, 0x50], 8);
  if (mime === "application/pdf") return new TextDecoder("ascii").decode(bytes.subarray(0, 5)) === "%PDF-";
  if (mime === "text/plain") {
    if (bytes.includes(0)) return false;
    try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); return true; } catch { return false; }
  }
  return false;
}

function statusItem(message, attachment, status, reason, secret) {
  return {
    message_id: String(message.id),
    channel_id: String(message.channel_id),
    guild_id: String(message.guild_id ?? ""),
    citation: `https://discord.com/channels/${message.guild_id}/${message.channel_id}/${message.id}`,
    attachment_id: String(attachment.id ?? ""),
    filename: safeFilename(attachment.filename, secret),
    content_type: normalizeMime(attachment.content_type) || null,
    size: Number.isFinite(Number(attachment.size)) ? Number(attachment.size) : null,
    status,
    ...(reason ? { reason } : {}),
  };
}

function outputFits(value) {
  return byteLength(JSON.stringify(value)) <= MAX_OUTPUT_BYTES;
}

async function downloadAttachment(attachment) {
  const url = validateCdnUrl(attachment.url);
  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { accept: "image/png,image/jpeg,image/gif,image/webp,application/pdf,text/plain" },
      redirect: "manual",
      credentials: "omit",
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return { error: "download_failed" };
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) return { error: "redirect_rejected" };
  if (!response.ok) return { error: "download_failed" };
  const mime = normalizeMime(response.headers.get("content-type"));
  const maxBytes = mime === "text/plain" ? MAX_TEXT_BYTES : MAX_BINARY_BYTES;
  if (!["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", "text/plain"].includes(mime)) return { error: "unsupported_content_type" };
  let bytes;
  try { bytes = await readBounded(response, maxBytes); }
  catch { return { error: "download_failed" }; }
  if (!bytes) return { error: "size_limit_exceeded" };
  if (!verifyMime(mime, bytes)) return { error: "content_type_mismatch" };
  if (mime === "text/plain") return { mime, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), bytes: bytes.byteLength };
  return { mime, data_base64: encodeBase64(bytes), bytes: bytes.byteLength };
}

/**
 * Fetch explicitly selected messages through the caller's authenticated Discord
 * transport, then return only bounded, signature-checked attachment content.
 * `api(path, env, params)` must be the existing authenticated JSON transport.
 */
export async function discordGetAttachments(args = {}, env = {}, api) {
  if (typeof api !== "function") throw new Error("An authenticated Discord API transport is required");
  const guildId = validateId(args.guild_id, "guild_id");
  const channelId = validateId(args.channel_id, "channel_id");
  const secret = env?.DISCORD_USER_TOKEN;
  const messageIds = args.message_ids ?? (args.message_id ? [args.message_id] : []);
  if (!Array.isArray(messageIds) || messageIds.length < 1 || messageIds.length > MAX_MESSAGES) throw new Error(`message_ids must contain 1 to ${MAX_MESSAGES} message IDs`);
  const ids = [...new Set(messageIds.map(id => validateId(id, "message_id")))];
  if (ids.length !== messageIds.length) throw new Error("message_ids must not contain duplicates");

  const channel = await api(`/channels/${channelId}`, env);
  if (!channel || String(channel.id) !== channelId || String(channel.guild_id ?? "") !== guildId) throw new Error("Discord channel does not belong to the requested guild");

  const messages = [];
  for (const id of ids) {
    const nearby = await api(`/channels/${channelId}/messages`, env, { around: id, limit: 1 });
    const matches = Array.isArray(nearby) ? nearby.filter(candidate => String(candidate?.id ?? "") === id && String(candidate?.channel_id ?? "") === channelId) : [];
    const message = matches.length === 1 ? matches[0] : null;
    if (!message || String(message.id) !== id || String(message.channel_id) !== channelId || (message.guild_id != null && String(message.guild_id) !== guildId)) {
      throw new Error("Discord message is outside the requested channel or guild");
    }
    messages.push({ ...message, guild_id: guildId });
  }

  const items = [];
  let truncated = false;
  let count = 0;
  for (const message of messages) {
    for (const attachment of Array.isArray(message.attachments) ? message.attachments : []) {
      if (count >= MAX_ATTACHMENTS) { truncated = true; break; }
      count += 1;
      let item = statusItem(message, attachment, "metadata_only", undefined, secret);
      if (args.metadata_only === true) { items.push(item); continue; }
      const advertisedMime = normalizeMime(attachment.content_type);
      if (!Number.isFinite(Number(attachment.size)) || Number(attachment.size) < 0) {
        item = { ...item, status: "skipped", reason: "invalid_size_metadata" };
      } else if (Number(attachment.size) > (advertisedMime === "text/plain" ? MAX_TEXT_BYTES : MAX_BINARY_BYTES)) {
        item = { ...item, status: "too_large", reason: "attachment_size_limit" };
      } else {
        let downloaded;
        try { downloaded = await downloadAttachment(attachment); }
        catch (error) {
          const reason = error?.message === "Attachment URL is outside the Discord CDN allowlist" ? "cdn_host_rejected" : "invalid_attachment_url";
          downloaded = { error: reason };
        }
        if (downloaded.error) item = { ...item, status: downloaded.error === "size_limit_exceeded" ? "too_large" : "skipped", reason: downloaded.error };
        else {
          item = { ...item, status: "included", content_type: downloaded.mime, size: downloaded.bytes, ...(downloaded.text !== undefined ? { text: redactKnownSecret(downloaded.text, secret) } : { data_base64: downloaded.data_base64 }) };
        }
      }
      const candidate = { guild_id: guildId, channel_id: channelId, messages: ids, attachments: [...items, item], returned: items.length + 1, truncated };
      if (!outputFits(candidate) && item.status === "included") item = { ...statusItem(message, attachment, "too_large", "output_budget", secret) };
      items.push(item);
    }
  }
  const result = { guild_id: guildId, channel_id: channelId, messages: ids, attachments: items, returned: items.length, truncated, source: "discord_api", fetched_at: new Date().toISOString() };
  if (!outputFits(result)) {
    const metadataItems = items.map(item => ({ ...statusItem({ id: item.message_id, channel_id: channelId, guild_id: guildId }, { id: item.attachment_id, filename: item.filename, content_type: item.content_type, size: item.size }, "too_large", "output_budget", secret) }));
    return { guild_id: guildId, channel_id: channelId, messages: ids, attachments: metadataItems, returned: metadataItems.length, truncated, source: "discord_api", fetched_at: result.fetched_at };
  }
  return result;
}

export const discordAttachmentLimits = Object.freeze({ maxMessages: MAX_MESSAGES, maxAttachments: MAX_ATTACHMENTS, maxBinaryBytes: MAX_BINARY_BYTES, maxBase64BytesPerBinary: 512 * 1024, maxTextBytes: MAX_TEXT_BYTES, maxOutputBytes: MAX_OUTPUT_BYTES });
