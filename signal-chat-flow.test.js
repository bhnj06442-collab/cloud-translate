'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSignalChatFlow } = require('./src/signal-chat-flow.cjs');
const later = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise(r => setImmediate(r));
function harness(modify = {}) {
  const log = { calls: [], set: [], inserted: [], pressed: 0, ui: [] }; let time = 0;
  const flow = createSignalChatFlow({ tabId: 'signal-test', page: async (m, ...a) => { log.ui.push([m, ...a]); return true; },
    insertText: async t => { log.inserted.push(t); }, pressEnter: async () => { log.pressed++; },
    getConfig: () => ({ send: { target: 'en-US' }, receive: { target: 'zh-CN' } }),
    translate: async (p,k) => { log.calls.push(k); return { ok: true, text: k === 'send' ? 'Hello' : '你好', chargeToken: k }; },
    settle: async (t,a) => log.set.push([t,a]), now: () => time, sleep: async ms => { time += ms; }, observationMs: 10, ...modify });
  return { flow, log };
}
const draft = { requestId: 'req-1', text: '你好' };
test('翻译与回翻未发只预留，双确认仅一个发送与结算', async () => {
  const { flow, log } = harness(); await flow.compose(draft); assert.deepEqual(log.calls,['send','send-back']); assert.equal(log.set.length,0); assert.equal(log.inserted.length,0);
  await Promise.all([flow.commit(draft),flow.commit(draft)]); assert.deepEqual(log.inserted,['Hello']); assert.equal(log.pressed,1); assert.deepEqual(log.set,[['send','commit'],['send-back','commit']]);
});
test('取消后译文才返回，预留释放且不显示陈旧的确认条', async () => {
  const wait = later(); const { flow,log } = harness({translate: () => wait.promise});
  const inFlight = flow.compose(draft); await flow.cancel(draft.requestId); wait.resolve({ok:true,text:'Hi',chargeToken:'late'}); await inFlight;
  assert.deepEqual(log.set,[['late','cancel']]); assert.ok(!log.ui.some(x=>x[0]==='applyDraft'));
});
test('回翻失败不发送并退回正向翻译', async () => {
  const { flow,log } = harness({translate: async (_p,k) => k==='send' ? {ok:true,text:'Hi',chargeToken:'s'} : {ok:false,error:'回翻暂不可用'}});
  await flow.compose(draft); await flow.commit(draft); assert.equal(log.pressed,0); assert.deepEqual(log.set,[['s','cancel']]); assert.match(log.ui.at(-1)[2],/回翻/);
});
test('无出站证据：即使发送接口完成也不扣费、不补发', async () => {
  const {flow,log} = harness({page:async m=>m!=='sentEvidence'}); await flow.compose(draft); await flow.commit(draft); assert.equal(log.pressed,1); assert.deepEqual(log.set,[['send','cancel'],['send-back','cancel']]);
});
test('选区或译文校验失败时不发回车',async()=>{
  for(const barrier of ['prepareCommit','armSend']) { const {flow,log}=harness({page:async m=>m!==barrier}); await flow.compose(draft); await flow.commit(draft); assert.equal(log.pressed,0); assert.ok(log.set.every(x=>x[1]==='cancel')); }
});
test('历史消息按条返回，不因同批首条慢请求阻塞其余消息',async()=>{
  const wait=later(), calls=[], rows=[]; const {flow}=harness({translate:async p=>{calls.push(p); return p.text==='Slow' ? wait.promise : {ok:true,text:'快'};},page:async(m,list)=>{if(m==='applyTranslations')rows.push(...list);}});
  const pending=flow.incoming([{id:'a',text:'Slow',kind:'history'},{id:'b',text:'Fast',force:true}]); await tick(); assert.equal(rows[0].id,'b'); assert.equal(calls[0].kind,'history'); assert.equal(calls[1].force,true);
  wait.resolve({ok:false,error:'离线'}); await pending; assert.deepEqual(rows[1],{id:'a',sourceText:'Slow',error:'离线'});
});
test('关闭会话后不把迟到翻译写入任何聊天页',async()=>{
  const wait=later(); const {flow,log}=harness({translate:()=>wait.promise}); const p=flow.incoming([{id:'a',text:'Hi'}]); await flow.close(); wait.resolve({ok:true,text:'你好'}); await p; assert.equal(log.ui.length,0);
});
test('确认页收到生成本次回翻时的阅读语言',async()=>{
  const {flow,log}=harness({getConfig:()=>({send:{target:'en-US'},receive:{target:'ja'}})});
  await flow.compose(draft); assert.equal(log.ui.find(x=>x[0]==='applyDraft')[1].readTarget,'ja');
});
test('回车回执丢失或第一次观测异常时，只核对同一事务，不重发且只结算一次',async()=>{
  let enters=0, probes=0; const ui=[];
  const {flow,log}=harness({pressEnter:async()=>{enters++; throw Error('回执延迟');},page:async(m,id,error)=>{
    if(m==='sentEvidence' && ++probes===1) throw Error('读取暂不可用');
    if(m==='clearDraft') ui.push([id,error]); return true;
  }});
  await flow.compose(draft); assert.equal((await flow.commit(draft)).ok,true); assert.equal(enters,1); assert.equal(probes,2);
  assert.deepEqual(ui,[[draft.requestId,'']]); assert.deepEqual(log.set,[['send','commit'],['send-back','commit']]);
});
test('回车与气泡观测均失败时退回预留，不重发',async()=>{
  let enters=0; const {flow,log}=harness({pressEnter:async()=>{enters++; throw Error();},page:async m=>{if(m==='sentEvidence')throw Error();return true;}});
  await flow.compose(draft); assert.equal((await flow.commit(draft)).ok,false); assert.equal(enters,1);
  assert.deepEqual(log.set,[['send','cancel'],['send-back','cancel']]);
});
