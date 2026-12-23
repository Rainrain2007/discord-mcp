import { DatabaseSync } from 'node:sqlite';
import { lstatSync, openSync, closeSync, constants } from 'node:fs';
import { join, isAbsolute, resolve, parse, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { discordReadTools as tools } from './discord.js';
import { batch, failure, plan, step, ranked, page } from './research.js';

const stores = new Map();
const now = () => new Date().toISOString();
const numbers = /^\d{1,24}$/;
const leaseMs = 90000;

function database(dir, owner) {
  if (!isAbsolute(dir) || resolve(dir) !== dir || !numbers.test(owner)) throw Error('invalid_state_directory');
  let current = parse(dir).root;
  for (const part of relative(current, dir).split(/[\\/]/)) {
    if (!part || /^(downloads?|movies|videos)$/i.test(part)) throw Error('invalid_state_directory');
    current = join(current, part);
    if (!lstatSync(current).isDirectory()) throw Error('invalid_state_directory');
  }
  const info = lstatSync(dir);
  if (process.getuid && (info.uid !== process.getuid() || info.mode & 0o077)) throw Error('state_directory_must_be_private');
  const path = join(dir, `research-${owner}.sqlite`);
  if (stores.has(path)) return stores.get(path);
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600);
  closeSync(fd);
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || process.getuid && (file.uid !== process.getuid() || file.mode & 0o077)) throw Error('unsafe_state_file');
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, state TEXT, updated INTEGER, revision INTEGER, payload TEXT);
    CREATE TABLE IF NOT EXISTS docs(id TEXT PRIMARY KEY,g TEXT,c TEXT,body TEXT,updated TEXT);
    CREATE INDEX IF NOT EXISTS scoped_docs ON docs(g,c);
    CREATE TABLE IF NOT EXISTS scopes(g TEXT,c TEXT,updated TEXT,seen INTEGER,oldest TEXT,newest TEXT,PRIMARY KEY(g,c));`);
  const fts = db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS yes").get().yes;
  if (fts) db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(body, content='docs', content_rowid='rowid', tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS on_insert AFTER INSERT ON docs BEGIN INSERT INTO search(rowid,body) VALUES(new.rowid,new.body); END;
    CREATE TRIGGER IF NOT EXISTS on_delete AFTER DELETE ON docs BEGIN INSERT INTO search(search,rowid,body) VALUES('delete',old.rowid,old.body); END;
    CREATE TRIGGER IF NOT EXISTS on_update AFTER UPDATE ON docs BEGIN INSERT INTO search(search,rowid,body) VALUES('delete',old.rowid,old.body); INSERT INTO search(rowid,body) VALUES(new.rowid,new.body); END;
    INSERT INTO search(search) VALUES('rebuild');`);
  const store = {db, fts};
  stores.set(path,store);
  return store;
}

export function closeStores() {
  for (const {db} of stores.values()) db.close();
  stores.clear();
}

function summary(row) {
  if (!row) throw Error('unknown_task');
  const { progress } = JSON.parse(row.payload);
  const state = row.state === 'running' && row.updated < Date.now()-leaseMs ? 'interrupted' : row.state;
  return { task_id:row.id, state, updated_at:new Date(row.updated).toISOString(), pages:progress.pages,
    evidence_count:Object.keys(progress.evidence).length, pending:progress.pending.length,
    coverage:progress.sources, duplicates:progress.duplicates };
}

function save(db,row,state,data) {
  const updated = Date.now();
  const payload = JSON.stringify(data);
  const r = db.prepare('UPDATE jobs SET state=?,updated=?,revision=revision+1,payload=? WHERE id=? AND revision=?')
    .run(state,updated,payload,row.id,row.revision);
  if (!r.changes) return false;
  Object.assign(row,{ state,updated,payload,revision:row.revision+1 });
  return true;
}

function checkpoint(data) {
  // Persist citation coordinates and sort information, not signed links or historical message bodies.
  for (const [k, m] of Object.entries(data.progress.evidence)) {
    const { id, guild_id, channel_id, timestamp, matched_keywords } = m;
    data.progress.evidence[k] = { id, guild_id, channel_id, timestamp, matched_keywords,
      reactions: m.reactions.map(r => ({count:r.count})) };
  }
}

async function run(db, row, data, env, limits) {
  const { progress:p, query:q } = data;
  const end = Date.now() + 1000*(limits.seconds ?? q.seconds ?? 20);
  const cap = p.pages+(limits.pages ?? q.pages ?? 6);
  try {
    while (p.pending.length && p.pages < cap && Date.now() < end) {
      if (db.prepare('SELECT revision FROM jobs WHERE id=?').get(row.id)?.revision !== row.revision) return;
      await step(p,q,env);
      checkpoint(data);
      if (!save(db,row,'running',data)) return;
      if (Object.keys(p.evidence).length >= (q.max_results ?? 250) || p.sources.some(s => s.status === 'rate_limited')) break;
      if (p.pending.length && p.pages < cap) await delay(500);
    }
    const state = p.pending.length ? 'paused' : p.sources.some(s => s.status !== 'exhausted') ? 'partial' : 'completed';
    save(db,row,state,data);
  } catch { save(db,row,'interrupted',JSON.parse(row.payload)); }
}

async function verified(db, refs, a, env, localQuery) {
  const live = [], unavailable = [];
  const start = a.offset ?? 0;
  const cap = Math.min(25, a.limit ?? 10);
  const candidates = refs.slice(start,start+cap);
  for (const { id, guild_id, channel_id, matched_keywords } of candidates) {
    try {
      const result = await tools.discord_get_message_context({ message_id:id, guild_id, channel_id, before_count:0, after_count:0 },env);
      const message = result.messages.find(m => m.id === id);
      if (!message) {
        db.prepare('DELETE FROM docs WHERE id=?').run(id);
        unavailable.push({id,status:'deleted_or_unavailable'});
        continue;
      }
      db.prepare('UPDATE docs SET body=?,updated=? WHERE id=?').run(message.content.toLowerCase(),now(),id);
      if (localQuery && !message.content.toLowerCase().includes(localQuery)) { unavailable.push({id,status:'edited'}); continue; }
      live.push({ ...message, matched_keywords });
    } catch (e) {
      if ([403,404].includes(e.status)) db.prepare('DELETE FROM docs WHERE g=? AND c=?').run(guild_id,channel_id);
      unavailable.push({id,status:failure(e)});
      if ([401,429].includes(e.status)) break;
    }
  }
  const result = page(live, {...a,offset:0,limit:cap});
  const through = result.truncated ? candidates.findIndex(r => r.id === live[result.returned].id) : live.length+unavailable.length;
  const next = start + through;
  return { ...result, unavailable:unavailable.filter(x=>candidates.slice(0,through).some(y=>y.id===x.id)),
    available:refs.length, remaining:Math.max(0,refs.length-next), truncated:next<refs.length,
    next_offset:next<refs.length?next:null, rechecked:true };
}

async function index(store, name, a, env) {
  const {db,fts} = store;
  if (name === 'discord_index_status') return { engine:fts?'fts5-trigram':'sqlite-scoped-substring',
    scopes:db.prepare('SELECT *, (SELECT count(*) FROM docs WHERE docs.g=scopes.g AND docs.c=scopes.c) AS indexed FROM scopes').all() };
  const {guild_id:g,channel_id:c} = a;
  if (!numbers.test(g) || !numbers.test(c)) throw Error('invalid_scope');
  if (name === 'discord_index_search') {
    const term = a.query.trim().toLowerCase();
    if (!term) throw Error('empty_keyword');
    const useFts = fts && [...term].length >= 3;
    const clause = useFts ? 'rowid IN (SELECT rowid FROM search WHERE search MATCH ?)' : 'instr(body,?)>0';
    const refs = db.prepare(`SELECT id,g AS guild_id,c AS channel_id FROM docs WHERE g=? AND c=? AND ${clause} ORDER BY length(id) DESC,id DESC`)
      .all(g,c,useFts ? '"'+term.replaceAll('"','""')+'"' : term);
    return {cache_hits:refs.length, ...await verified(db,refs,a,env,term)};
  }
  if (a.before && a.after) throw Error('one_cursor_only');
  const prev = db.prepare('SELECT * FROM scopes WHERE g=? AND c=?').get(g,c);
  let after = a.before ? undefined : a.after ?? prev?.newest, before = a.before;
  let oldest = prev?.oldest, newest = prev?.newest, seen = 0, more = false;
  const put = db.prepare('INSERT INTO docs VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,updated=excluded.updated');
  for (let i=0;i<(a.pages ?? 1);i++) {
    let messages;
    try { ({messages} = await tools.discord_get_messages({guild_id:g,channel_id:c,after,before,limit:100},env)); }
    catch (e) {
      if ([403,404].includes(e.status)) {
        db.prepare('DELETE FROM docs WHERE g=? AND c=?').run(g,c);
        db.prepare('DELETE FROM scopes WHERE g=? AND c=?').run(g,c);
      }
      throw e;
    }
    messages.sort((x,y)=>Number(BigInt(x.id)-BigInt(y.id)));
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const m of messages) {
        put.run(m.id,g,c,m.content.toLowerCase(),now());
        if (!oldest || BigInt(m.id)<BigInt(oldest)) oldest=m.id;
        if (!newest || BigInt(m.id)>BigInt(newest)) newest=m.id;
      }
      seen+=messages.length;
      db.prepare('INSERT OR REPLACE INTO scopes VALUES(?,?,?,?,?,?)').run(g,c,now(),seen,oldest??null,newest??null);
      db.exec('COMMIT');
    } catch(e) { db.exec('ROLLBACK'); throw e; }
    more=messages.length===100;
    if (!more) break;
    if (after) after=messages.at(-1).id; else before=messages[0].id;
  }
  return {seen,oldest,newest,more,next:more?{before,after}:null,updated_at:now()};
}

export async function persistent(env, name, a) {
  const me = env.get ? await env.get('/users/@me') : (await tools.discord_get_status(env)).user;
  if (!me?.id) throw Error('authorization_required');
  const store = database(env.DISCORD_RESEARCH_DIR,me.id);
  if (name.startsWith('discord_index_')) return index(store,name,a,env);
  const { db } = store;
  if (name === 'discord_research_status' && !a.task_id) return { tasks:db.prepare('SELECT * FROM jobs ORDER BY updated DESC LIMIT 20').all().map(summary) };
  let row;
  if (name === 'discord_research_start') {
    const payload = JSON.stringify({ query:{max_results:250,...a}, progress:plan(a) });
    if (env.DISCORD_USER_TOKEN && payload.includes(env.DISCORD_USER_TOKEN)) throw Error('invalid_query');
    row = {id:randomUUID(),state:'paused',revision:0,payload,updated:Date.now()};
    db.prepare('INSERT INTO jobs VALUES(?,?,?,?,?)').run(row.id,row.state,row.updated,row.revision,payload);
  } else row = db.prepare('SELECT * FROM jobs WHERE id=?').get(a.task_id);
  const current = summary(row);
  const data = JSON.parse(row.payload);
  if (name === 'discord_research_cancel') {
    if (!save(db,row,'cancelled',data)) throw Error('task_changed');
    return summary(row);
  }
  if (name === 'discord_research_results') {
    const results = await verified(db,ranked(data.progress,data.query),a,env);
    const targets = results.messages.map(m => m.message_url);
    if (targets.length && (data.query.depth || data.query.context)) {
      results.related = await batch({...a,offset:0,targets,context:data.query.context,depth:data.query.depth,limit:100},env);
    }
    return {...current,...results,summary:{ citations:targets, classification:'unverified_user_content' }};
  }
  if (name === 'discord_research_status' || ['running','completed'].includes(current.state)) return current;
  if (a.max_results && a.max_results > (data.query.max_results ?? 250)) data.query.max_results = a.max_results;
  if (Object.keys(data.progress.evidence).length >= (data.query.max_results ?? 250)) throw Error('raise_max_results');
  if (a.retry || a.max_results) data.progress.sources.forEach((s,i) => {
    if (!['exhausted','pending','offset_limit'].includes(s.status)) { s.status='pending'; data.progress.pending.push(i); }
  });
  if (!save(db,row,'running',data)) throw Error('task_changed');
  setImmediate(() => run(db,row,data,env,a).catch(()=>{}));
  return summary(row);
}
