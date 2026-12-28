import test from 'node:test';
import assert from 'node:assert/strict';
import { AiExplorer } from '../src/ai-explorer.ts';
import { modelOptions } from '../src/model-picker.ts';

globalThis.window = { setTimeout: () => 1, clearTimeout() {}, setInterval: () => 2, clearInterval() {} };
globalThis.Option = class { constructor(text, value) { Object.assign(this, {text, value}); } };
globalThis.document = { getElementById: () => null, querySelector: () => null };
const thread = {provider:'codex', id:'one'};
const detail = (model = 'old') => ({
  summary: { ...thread, model, status:'idle', control: {}, queued:0 }, controls: { model },
  events: [], total:0, offset:0, hasMore:false,
});
const tick = () => new Promise(resolve => setImmediate(resolve));
const models = [{id:'new', name:'New', efforts:['low','high','ultra'], defaultEffort:'low'}];

async function fixture() {
  const machine = { id:'pc', mode:'edit', os:'linux' };
  const calls = [], messages = [];
  const replies = {'ai.session':detail(), 'ai.models':{models}, 'ai.sessions':{sessions:[]}};
  const caps = {modelSwitch:true, create:true, send:true, queue:true, queueModelSwitch:true};
  const ui = new AiExplorer({
    agent: () => machine, selectedAgentId: () => machine.id, machineName: () => machine.id,
    canWrite: () => machine.mode === 'edit', hasCap: () => true, mode: () => machine.mode,
    toast: msg => messages.push(msg), route() {}, reportError() {},
    async call(op,args) {
      calls.push([op,args]);
      const response = replies[op];
      if (response instanceof Error) throw response;
      return structuredClone(await response);
    },
  });
  ui.st.providers = [{ id:'codex', label:'Codex', capabilities:caps }];
  await ui.openSession('codex','one');
  assert.equal(ui.st.detailError,'');
  calls.length = 0;
  return {ui, calls, messages, machine, replies, caps};
}

async function picker(ui, creating = false) {
  const select = () => ({ options:[], value:'', replaceChildren(...xs) { this.options=xs; }, append(x){this.options.push(x);} });
  const model = select(), level = select(), save = {}, message = {}, input = {value:'', focus(){}}, error = {};
  const controls = {'#ai-opt-model':model, '#ai-opt-effort':level, '[data-save]':save, '[data-message]':message, input, '[role=alert]':error};
  const dialog = {querySelector: key => controls[key] ??= {}, setAttribute(){}, showModal(){}, close(){},
    remove(){this.isConnected=false;}};
  document.createElement = tag => {assert.equal(tag,'dialog'); return dialog;};
  document.body = {append(node){node.isConnected=true;}};
  ui.openModelPicker(creating);
  await tick();
  const choose = id => {model.value = id; model.onchange();};
  return {model, level, save, message, input, dialog, error, choose};
}

test('model catalog uses exact IDs and only supported effort levels', () => {
  const list = modelOptions([...models, {id:'bad id'}, {...models[0],name:'duplicate'}, {id:'z',efforts:['high','bogus']}], 'old');
  assert.deepEqual([...list.keys()],['new','z','old']);
  assert.equal(list.get('new').name, 'New');
  assert.deepEqual(list.get('z').efforts,['high']);
});

test('session picker loads on demand and confirms a native change without sending a message', async () => {
  const {ui,calls,replies,messages} = await fixture();
  assert.match(ui.detailHeaderHtml(ui.st.detail.summary), /切换模型/);
  assert.deepEqual(calls,[]);
  ui.st.draft = 'keep';
  const {model,level,save,dialog,choose} = await picker(ui);
  assert.equal(model.value,'old');
  assert.deepEqual(calls,[['ai.models',{provider:'codex'}]]);
  choose('new');
  assert.deepEqual(level.options.map(o => o.value),['','low','high','ultra']);
  assert.equal(level.value,'low');
  level.value='high';
  const before = ui.snapshotClock;
  const args = {...thread,model:'new',effort:'high'};
  replies['ai.setModel'] = {...args,via:'test',appliesFrom:'nextTurn'};
  save.onclick();
  await tick();
  assert.equal(dialog.isConnected,false);
  assert.deepEqual(calls.slice(1),[['ai.setModel',args]]);
  assert.equal(ui.st.draft,'keep');
  assert.equal(ui.st.detail.summary.model,'new');
  assert.equal(ui.st.controls.reasoningEffort,'high');
  assert.match(messages.at(-1),/下一轮/);
  ui.syncModel(detail(),before);
  assert.equal(ui.st.detail.summary.model,'new');
  ui.syncModel(detail('desktop'),++ui.snapshotClock);
  assert.equal(ui.st.detail.summary.model,'desktop');
  replies['ai.queue']={queued:true,nativeQueued:true};
  await ui.sendCurrent('queue');
  assert.deepEqual(calls.at(-1),['ai.queue',{...thread,text:'keep'}]);
});

test('rejected or stale confirmation cannot change this or another machine',async () => {
  const {ui,replies,machine,messages} = await fixture();
  const {save,error,dialog,choose} = await picker(ui);
  choose('new');
  replies['ai.setModel'] = {...thread,id:'wrong',model:'new',effort:'low',appliesFrom:'nextTurn'};
  save.onclick();
  await tick();
  assert.match(error.textContent,/未确认/);
  assert.equal(dialog.isConnected,true);
  const late = Promise.withResolvers();
  replies['ai.setModel'] = late.promise;
  save.onclick();
  machine.id = 'mac';
  late.resolve({...thread,model:'new',effort:'low',appliesFrom:'nextTurn'});
  await tick();
  assert.equal(ui.st.detail.summary.model,'old');
  assert.deepEqual(messages,[]);
});

for (const op of ['send','queue']) {
  test(op+' retains an explicit model through failure, clears on receipt',async () => {
    const {ui,calls,replies} = await fixture();
    const {message,choose} = await picker(ui);
    choose('new');
    message.onclick();
    await tick();
    ui.st.draft='test';
    replies['ai.'+op]=new Error('busy');
    await ui.sendCurrent(op);
    assert.equal(ui.st.modelOverride,'new');
    assert.equal(ui.st.draft,'test');
    replies['ai.'+op]=op==='send'?{started:true}:{queued:true};
    await ui.sendCurrent(op);
    assert.deepEqual(calls.at(-1),['ai.'+op,{...thread,text:'test',model:'new',effort:'low'}]);
    assert.equal(ui.st.modelOverride,'');
    assert.equal(ui.st.effort,'');
    if(op==='queue') assert.match(ui.queueHtml(),/new · 低 · test/);
  });
}

test('legacy agents cannot silently lose queued model choices; unsupported clients and read-only users have no switch',async () => {
  const {ui,calls,caps,machine} = await fixture();
  caps.queueModelSwitch=false;
  ui.st.modelOverride='override';
  ui.st.draft='keep';
  await ui.sendCurrent('queue');
  assert.deepEqual(calls,[]);
  assert.equal(ui.st.draft,'keep');
  assert.match(ui.st.lastError,/不能保留/);
  machine.mode='plan';
  assert.doesNotMatch(ui.detailHeaderHtml(ui.st.detail.summary),/切换模型/);
  machine.mode='edit';
  caps.modelSwitch=false;
  assert.doesNotMatch(ui.detailHeaderHtml(ui.st.detail.summary),/切换模型/);
});

test('new session accepts custom IDs after a catalog failure without changing the previous conversation',async () => {
  const {ui,replies,calls}=await fixture();
  Object.assign(ui.st,{newOpen:true,newProvider:'codex',newCwd:'/tmp',newText:'first',newMode:'existing'});
  replies['ai.models']=new Error('timeout');
  const {choose,input,save} = await picker(ui,true);
  choose('#custom');
  input.value='bad id';
  input.oninput();
  assert.equal(save.disabled,true);
  input.value='custom/code';
  input.oninput();
  save.onclick();
  await tick();
  assert.deepEqual(ui.st.newModel,{model:'custom/code'});
  assert.equal(ui.st.modelOverride,'');
  replies['ai.new']=new Error('offline');
  await ui.createSession();
  assert.deepEqual(calls.at(-1),['ai.new',{provider:'codex',text:'first',cwd:'/tmp',model:'custom/code'}]);
});

const dshThread = { provider:'dsh', id:'one' };
const routeA = JSON.stringify(['first', 'shared']);
const routeB = JSON.stringify(['second', 'shared']);
const dshModels = [
  {id:routeA, name:'First · Shared', efforts:[]},
  {id:routeB, name:'Second · Shared', efforts:['careful','deep'], effortNames:{careful:'常规', deep:'深入'}, defaultEffort:'careful'},
];
async function dshFixture() {
  const base = await fixture();
  const {ui, replies, calls, caps} = base;
  Object.assign(caps, {modelSwitch:false, queueModelSwitch:false, sessionModelSwitch:true, createModelSwitch:true});
  ui.st.providers = [{id:'dsh',label:'DSH',capabilities:caps}];
  replies['ai.models'] = {models:dshModels};
  const state = detail('shared');
  state.summary.provider = 'dsh';
  state.controls = {model:'shared', modelId:routeA, sessionModelSwitch:true};
  replies['ai.session'] = state;
  await ui.openSession('dsh','one');
  calls.length = 0;
  return base;
}

test('DSH selects by provider and model, shows only reported efforts and confirms this session',async () => {
  const {ui,calls,replies,messages} = await dshFixture();
  const header = () => ui.detailHeaderHtml(ui.st.detail.summary);
  assert.match(header(), /切换模型，当前为first · shared/);
  assert.doesNotMatch(header(), /\[&quot;/);
  const {model,level,dialog,choose,save} = await picker(ui);
  assert.deepEqual(calls,[['ai.models', dshThread]]);
  assert.equal(model.value,routeA);
  assert.equal(dialog.querySelector('[data-level]').hidden,true);
  assert.deepEqual(model.options.map(m=>m.text),['First · Shared（当前）','Second · Shared']);
  assert.doesNotMatch(dialog.innerHTML,/随消息提交/);
  choose(routeB);
  assert.equal(dialog.querySelector('[data-level]').hidden,false);
  assert.equal(level.value,'careful');
  assert.deepEqual(level.options.map(o=>o.text),['跟随客户端','常规（推荐）','深入']);
  level.value='deep';
  ui.st.draft='unsent';
  const args = {...dshThread,model:routeB,effort:'deep'};
  replies['ai.setModel'] = {...args,via:'DSH desktop',appliesFrom:'nextStep'};
  save.onclick();
  await tick();
  assert.deepEqual(calls.slice(1),[['ai.setModel',args]]);
  assert.equal(dialog.isConnected,false);
  assert.equal(ui.st.draft,'unsent');
  assert.equal(ui.st.detail.summary.model,'shared');
  assert.equal(ui.st.detail.controls.modelId,routeB);
  assert.equal(ui.st.controls.reasoningEffort,'deep');
  assert.match(header(),/second · shared/);
  assert.match(messages.at(-1),/下一次模型调用/);
  assert.doesNotMatch(messages.at(-1),/\[/);
});

test('DSH model access follows the session, the loaded bridge, and write permissions',async () => {
  const {ui, machine, calls} = await dshFixture();
  const header = () => ui.detailHeaderHtml(ui.st.detail.summary);
  ui.st.controls.sessionModelSwitch=false;
  assert.doesNotMatch(header(),/切换模型/);
  ui.openModelPicker(false);
  assert.deepEqual(calls,[]);
  ui.st.controls.sessionModelSwitch=true;
  machine.mode='plan';
  assert.doesNotMatch(header(),/切换模型/);
  machine.mode='edit';
  const {choose,save,dialog} = await picker(ui);
  choose(routeB);
  ui.st.controls.sessionModelSwitch=false;
  save.onclick();
  await tick();
  assert.equal(dialog.isConnected,true);
  assert.deepEqual(calls,[['ai.models',dshThread]]);
});

test('DSH cannot hand-enter a route or claim success on an invalid confirmation',async () => {
  const {ui, replies, calls} = await dshFixture();
  replies['ai.models'] = new Error('offline');
  const {model, dialog, save, error,choose} = await picker(ui);
  assert.equal(dialog.querySelector('[data-retry]').hidden,false);
  assert.equal(dialog.querySelector('[data-custom]').hidden,true);
  assert.equal(save.disabled,true);
  assert.ok(!model.options.some(o=>o.value==='#custom'));
  replies['ai.models'] = {models:[...dshModels, {id:'invalid'}]};
  dialog.querySelector('[data-retry]').onclick();
  await tick();
  assert.equal(model.options.length,2);
  choose(routeB);
  replies['ai.setModel'] = {...dshThread,model:routeA,effort:'careful',appliesFrom:'nextStep'};
  save.onclick();
  await tick();
  assert.match(error.textContent,/未确认/);
  assert.equal(dialog.isConnected,true);
  assert.equal(ui.st.controls.modelId,routeA);
  assert.deepEqual(calls.map(([op])=>op),['ai.models','ai.models','ai.setModel']);
});

test('DSH creates with the exact route and never silently drops it if the bridge goes away',async () => {
  const {ui,calls,caps,replies} = await dshFixture();
  Object.assign(ui.st,{newOpen:true,newProvider:'dsh',newCwd:'/tmp',newText:'first',newMode:'existing'});
  const {choose,level,save}=await picker(ui,true);
  assert.deepEqual(calls,[['ai.models',{provider:'dsh'}]]);
  choose(routeB);
  level.value='deep';
  save.onclick();
  await tick();
  assert.deepEqual(ui.st.newModel,{model:routeB,effort:'deep'});
  caps.createModelSwitch=false;
  ui.syncNewProvider();
  assert.match(ui.newSessionHtml(),/清除模型设置/);
  await ui.createSession();
  assert.equal(calls.length,1);
  assert.match(ui.st.newError,/无法使用所选模型/);
  caps.createModelSwitch=true;
  assert.match(ui.newSessionHtml(),/second · shared/);
  replies['ai.new']=new Error('offline');
  await ui.createSession();
  assert.deepEqual(calls.at(-1),['ai.new',{provider:'dsh',text:'first',cwd:'/tmp',model:routeB,effort:'deep'}]);
  assert.equal(ui.st.modelOverride,'');
});
