import test from 'node:test';
import assert from 'node:assert/strict';
import { execute, respond } from './server.js';

const channel = { guild_id:'10', channel_id:'20' };
function msg(id, parent) {
  return { ...channel, id, timestamp:`2025-01-01T00:00:${id}Z`, content:'example term',
    author:{id:'99',username:'demo'}, embeds:[{title:'data'}], reactions:[{count:1}], sticker_items:[{name:'test'}],
    mentions:[{id:'80'}], message_reference:parent ? {message_id:parent, channel_id:parent === '30' ? '21':'20'} : undefined };
}
const rows = [msg('32','31'), msg('31','30'), { ...msg('30'), channel_id:'21' }];
function source() {
  const calls = [];
  return { calls, async get(path, p = {}) {
    calls.push([path,p]);
    if (path.includes('/11/')) throw Object.assign(Error(), {status:403});
    if (path.endsWith('/search')) return { total_results:1, messages:p.offset ? [] : [[rows[2], { ...rows[0], hit:true }]] };
    const id = path.split('/')[2];
    if (path === `/channels/${id}`) return {id,guild_id:'10',type:0,available_tags:[{name:'topic'}]};
    if (path.endsWith('/messages')) return rows.filter(m => m.channel_id === id && (p.limit > 1 || m.id === p.around));
    throw Error('unexpected_path');
  }};
}

test('batch merges overlapping windows, follows cross-channel chain and restricts URLs', async () => {
  const r = await execute(source(),'discord_batch_get',{...channel, targets:['32','https://discord.com/channels/10/20/31','https://example.invalid/30'],context:2,depth:3});
  assert.deepEqual(r.messages.map(m => m.id),['30','31','32']);
  assert.equal(r.items[0].chain.length,3);
  assert.equal(r.items[2].status,'invalid_discord_resource');
  assert.equal(r.messages[2].stickers[0].name,'test');
  assert.equal(r.messages[2].mentions[0].id,'80');
  assert.equal(r.messages[2].embeds[0].title,'data');
});

test('discussion selects direct replies, not every later message', async () => {
  const r = await execute(source(),'discord_discussion',{...channel,reply_to:'31'});
  assert.deepEqual(r.messages.map(m => m.id),['32']);
  assert.equal(r.channel.available_tags[0].name,'topic');
});

test('renew one expired attachment, send two native images and never forward credentials', async t=>{
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEA'+'AAABCAQAAAC1HAwCAAAAC0lEQVR42mNk'+'+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  let reads=0;
  const env={async get(path){
    if(path==='/channels/20') return {id:'20',guild_id:'10'};
    reads++;
    return [{...rows[0],attachments:['1','2'].map(id=>({id,filename:'img.png',content_type:'image/png',size:image.length,
      url:`https://cdn.discordapp.com/attachments/20/${id}/img.png?v=${reads}`}))}];
  }};
  const requests=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    requests.push([url.href,init]);
    if(requests.length===1)return new Response('',{status:403});
    return new Response(image,{headers:{'content-type':'image/png'}});
  });
  const {result}=await respond({id:1,jsonrpc:'2.0',method:'tools/call',params:{name:'discord_get_attachments',arguments:{...channel,message_ids:['32']}}},env);
  assert.equal(result.structuredContent.attachments[0].refreshed,true);
  assert.deepEqual(result.content.map(x=>x.type),['text','image','image']);
  assert.deepEqual(Buffer.from(result.content[1].data,'base64'),image);
  assert.ok(requests.every(([,init])=>init.credentials==='omit'&&!new Headers(init.headers).has('authorization')));
  assert.doesNotMatch(JSON.stringify(result),/cdn\.discordapp\.com/);
});

test('429 uses bounded retry; cross-guild access fails closed',async t=>{
  let requests=0;
  t.mock.method(globalThis,'fetch',async()=>++requests===1 ? new Response('{}',{status:429,headers:{'retry-after':'0'}}) : Response.json([]));
  assert.equal((await execute({DISCORD_USER_TOKEN:'synthetic'},'discord_list_guilds',{})).count,0);
  assert.equal(requests,2);
  await assert.rejects(execute(source(),'discord_get_messages',{guild_id:'15',channel_id:'20'}),/channel_mismatch/);
});

test('combined search resumes correct offsets, distinguishes hits and reports inaccessible scopes', async () => {
  const env=source();
  const r=await execute(env,'discord_deep_research',{scopes:[{guild_id:'10', channel_ids:['20']},{guild_id:'11'}], keywords:['example','term'],all:['term'],phrase:'example term',exclude:['noise'],pages:8,concurrency:2});
  assert.equal(r.returned,1);
  assert.equal(r.messages[0].id,'32');
  assert.deepEqual(r.messages[0].matched_keywords,['example','term']);
  assert.equal(r.messages[0].message_reference.message_id,'31');
  assert.equal(r.partial_coverage,true);
  assert.equal(r.coverage[2].status,'permission_denied');
  assert.equal(r.coverage[0].status,'exhausted');
  assert.equal(env.calls.filter(([,p])=>p.offset===1).length,2);
});
