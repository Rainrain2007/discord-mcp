import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { persistent, closeStores } from './store.js';

const channel = {guild_id:'10', channel_id:'20'};
const q = {scopes:[{guild_id:'10'}],keywords:['fixture'],pages:1};
function context(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'discord-unit-'));
  t.after(() => { closeStores(); rmSync(dir,{recursive:true,force:true}); });
  const env = { DISCORD_RESEARCH_DIR:dir, owner:'11', rows:[{...channel,id:'100',content:'Fixture note'}],
    async get(path,p) {
      if (path === '/users/@me') return {id:this.owner};
      if (this.denied) throw Object.assign(Error(),{status:403});
      if (path === '/channels/20') return {guild_id:'10',id:'20'};
      if (path.endsWith('/search')) return {messages:p.offset ? [] : [this.rows],total_results:1};
      if (path.endsWith('/messages')) return this.rows.filter(m => !p.around || m.id === p.around);
      throw Error('unexpected');
    } };
  return { env, call:(name,a) => persistent(env,`discord_${name}`,a) };
}

test('index updates edits, filters revoked evidence, isolates identities',async t=>{
  const {env,call} = context(t);
  await call('index_sync',channel);
  const search = query => call('index_search',{...channel,query});
  assert.equal((await search('fixture')).returned,1);
  env.rows[0].content='changed';
  assert.equal((await search('fixture')).returned,0);
  assert.equal((await search('changed')).returned,1);
  env.owner='12';
  assert.equal((await search('changed')).cache_hits,0);
  env.owner='11'; env.denied=true;
  assert.equal((await search('changed')).returned,0);
  assert.equal((await search('changed')).cache_hits,0);
});

test('research can be resumed by a new process at the exact next offset',async t=>{
  const {env,call} = context(t);
  const {task_id} = await call('research_start',q);
  await wait(40);
  assert.equal((await call('research_status',{task_id})).state,'paused');
  closeStores();
  const script=`import {persistent} from './store.js';
    const env={DISCORD_RESEARCH_DIR:process.env.DIR,get:async(path,p)=>{
      if (path==='/users/@me') return {id:'11'};
      if (p.offset!==1) process.exit(3);
      return {messages:[],total_results:1};
    }};
    await persistent(env,'discord_research_continue',{task_id:process.env.TASK});`;
  const child=spawnSync(process.execPath,['--input-type=module','-e',script],{env:{DIR:env.DISCORD_RESEARCH_DIR,TASK:task_id},timeout:5000});
  assert.equal(child.status,0,child.stderr.toString());
  const r=await call('research_results',{task_id});
  assert.equal(r.state,'completed');
  assert.equal(r.pages,2);
  assert.equal(r.messages[0].id,'100');
  env.rows=[];
  assert.equal((await call('research_results',{task_id})).returned,0);
});

test('cancellation wins against a pending background checkpoint',async t=>{
  const {call}=context(t);
  const {task_id}=await call('research_start',q);
  await call('research_cancel',{task_id});
  await wait(30);
  assert.equal((await call('research_status',{task_id})).state,'cancelled');
});
