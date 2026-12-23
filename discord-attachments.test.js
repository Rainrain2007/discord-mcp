import test from "node:test";
import assert from "node:assert/strict";
import { discordGetAttachments, discordAttachmentLimits } from "./discord-attachments.js";

const guildId = "100";
const channelId = "200";
const messageId = "300";
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);

function makeApi({ message = {}, channel = { id: channelId, guild_id: guildId }, nearby = null } = {}) {
  const calls = [];
  const api = async (path, env, params) => {
    calls.push({ path, env, params });
    if (path === `/channels/${channelId}`) return channel;
    if (path === `/channels/${channelId}/messages`) return nearby ?? [{ id: messageId, channel_id: channelId, ...message }];
    throw new Error("unexpected API path");
  };
  return { api, calls };
}

function msg(attachments = []) { return { id: messageId, channel_id: channelId, attachments }; }

test("loads only the exact selected message and returns verified image bytes without its CDN URL", async () => {
  const originalFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url, init = {}) => {
    fetched.push({ url: String(url), init });
    return new Response(png, { headers: { "content-type": "image/png" } });
  };
  try {
    const { api, calls } = makeApi({ message: msg([{ id: "400", filename: "image.png", content_type: "image/png", size: png.length, url: "https://cdn.discordapp.com/attachments/200/400/image.png?ex=abc&is=def&hm=secret" }]) });
    const result = await discordGetAttachments({ guild_id: guildId, channel_id: channelId, message_id: messageId }, { sentinel: true }, api);
    assert.deepEqual(calls.map(call => call.path), [`/channels/${channelId}`, `/channels/${channelId}/messages`]);
    assert.deepEqual(calls[1].params, { around: messageId, limit: 1 });
    assert.equal(result.attachments[0].status, "included");
    assert.equal(result.attachments[0].data_base64, btoa(String.fromCharCode(...png)));
    assert.equal(JSON.stringify(result).includes("cdn.discordapp.com"), false);
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0].init.redirect, "manual");
    assert.equal(fetched[0].init.credentials, "omit");
    assert.equal(new Headers(fetched[0].init.headers).has("authorization"), false);
    assert.equal(discordAttachmentLimits.maxOutputBytes, 768 * 1024);
  } finally { globalThis.fetch = originalFetch; }
});

test("requires channel and exact message scope before making any CDN request", async () => {
  const originalFetch = globalThis.fetch;
  let cdnCalls = 0;
  globalThis.fetch = async () => { cdnCalls += 1; throw new Error("unexpected CDN request"); };
  try {
    const foreignChannel = makeApi({ channel: { id: channelId, guild_id: "999" } });
    await assert.rejects(() => discordGetAttachments({ guild_id: guildId, channel_id: channelId, message_id: messageId }, {}, foreignChannel.api), /does not belong/);
    const foreignMessage = makeApi({ message: { ...msg([]), guild_id: "999" } });
    await assert.rejects(() => discordGetAttachments({ guild_id: guildId, channel_id: channelId, message_id: messageId }, {}, foreignMessage.api), /outside the requested/);
    const neighboring = makeApi({ nearby: [{ id: "301", channel_id: channelId, attachments: [{ id: "401", url: "https://cdn.discordapp.com/attachments/200/401/x.png" }] }] });
    await assert.rejects(() => discordGetAttachments({ guild_id: guildId, channel_id: channelId, message_id: messageId }, {}, neighboring.api), /outside the requested/);
    assert.equal(cdnCalls, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("rejects non-Discord hosts and redirects without exposing signed URLs", async () => {
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), init });
    return new Response(null, { status: 302, headers: { location: "https://elsewhere.invalid/secret" } });
  };
  try {
    const { api } = makeApi({ message: msg([
      { id: "401", filename: "bad.png", content_type: "image/png", size: 8, url: "https://evil.invalid/attachments/200/401/bad.png?hm=not-output" },
      { id: "402", filename: "redirect.png", content_type: "image/png", size: 8, url: "https://media.discordapp.net/attachments/200/402/redirect.png?hm=also-not-output" },
    ]) });
    const result = await discordGetAttachments({ guild_id: guildId, channel_id: channelId, message_id: messageId }, {}, api);
    assert.equal(result.attachments[0].reason, "cdn_host_rejected");
    assert.equal(result.attachments[1].reason, "redirect_rejected");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].init.redirect, "manual");
    assert.equal(JSON.stringify(result).includes("hm="), false);
    assert.equal(JSON.stringify(result).includes("elsewhere.invalid"), false);
  } finally { globalThis.fetch = originalFetch; }
});

test("supports bounded UTF-8 text and verified PDF content", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async raw => {
    const path = new URL(raw).pathname;
    if (path.endsWith("/notes.txt")) return new Response("hello private-token 世界", { headers: { "content-type": "text/plain; charset=utf-8" } });
    return new Response("%PDF-1.7\n", { headers: { "content-type": "application/pdf" } });
  };
  try {
    const attachments = [
      { id: "501", filename: "private-token-notes.txt", content_type: "text/plain", size: 12, url: "https://cdn.discordapp.com/attachments/200/501/notes.txt" },
      { id: "502", filename: "brief.pdf", content_type: "application/pdf", size: 9, url: "https://cdn.discordapp.com/attachments/200/502/brief.pdf" },
    ];
    const { api } = makeApi({ message: msg(attachments) });
    const result = await discordGetAttachments({ guild_id: guildId, channel_id: channelId, message_id: messageId }, { DISCORD_USER_TOKEN: "private-token" }, api);
    assert.equal(result.attachments[0].text, "hello [redacted credential] 世界");
    assert.equal(result.attachments[0].filename.includes("private-token"), false);
    assert.equal(result.attachments[1].data_base64, btoa("%PDF-1.7\n"));
  } finally { globalThis.fetch = originalFetch; }
});
