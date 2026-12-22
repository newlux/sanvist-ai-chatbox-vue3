import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const temp = await mkdtemp(path.join(tmpdir(), 'sanvist-assistant-routing-'));
after(() => rm(temp, { recursive: true, force: true }));
await build({
  entryPoints: ['src/utils/ai-stream/dify.ts', 'src/utils/ai-stream/chatStreamParser.ts', 'src/utils/ai-stream/role-tag.ts', 'src/utils/ai-stream/voice-style-tag.ts', 'src/utils/ask-slot-query.ts'],
  outdir: temp, bundle: true, platform: 'node', format: 'esm', outExtension: { '.js': '.mjs' },
  define: { 'import.meta.env': '{}' },
});
const load = file => import(pathToFileURL(path.join(temp, file)));
const { createDifyEventNormalizer, extractDifyHistoryBlocks } = await load('ai-stream/dify.mjs');
const { applyEventToBlocks } = await load('ai-stream/chatStreamParser.mjs');
const { parseRoleTaggedAnswer } = await load('ai-stream/role-tag.mjs');
const { parseVoiceStyleTag } = await load('ai-stream/voice-style-tag.mjs');
const { buildAskSlotQuery } = await load('ask-slot-query.mjs');
function parse(component, split = false) {
  const normalize = createDifyEventNormalizer();
  const source = `<COMPONENT>${JSON.stringify(component)}</COMPONENT>`;
  const parts = split ? [...source] : [source];
  return parts.flatMap(answer => normalize({ event: 'message', conversation_id: 'session-1', message_id: 'message-1', answer }) || []);
}

for (const target of ['operations_assistant', 'work_guidance_assistant', 'task_coordination_assistant']) {
  test(`站内跳转 ${target} 支持分片，保留会话且不渲染 JSON`, () => {
    const events = parse({ scene: 'ask', type: 'navigation', data: { target, intent: 'ENTER_ASSISTANT' } }, true);
    const event = events.find(item => item.event === 'assistant_scene');
    assert.equal(event.data.target, target);
    assert.equal(event.conversationId, 'session-1');
    const snapshot = applyEventToBlocks([], event);
    assert.equal(snapshot.assistantScene, target);
    assert.deepEqual(snapshot.blocks, []);
  });
}
for (const target of ['maintenance_assistant', 'parts_assistant']) {
  test(`外部助手 ${target} 保留指令卡`, () => {
    const event = parse({ scene: 'ask', type: 'navigation', data: { target, intent: 'ENTER_ASSISTANT', context: { query: '进入助手' } } }).find(item => item.event === 'assistant_navigation');
    assert.equal(event.data.target, target);
    assert.equal(event.data.intent, 'ENTER_ASSISTANT');
    assert.equal(event.data.context.query, '进入助手');
  });
}
for (const slot_name of ['role_selection', 'voice_style', 'assistant_selection']) {
  test(`${slot_name} 正常解析并回传指令值`, () => {
    const option = { label: '显示名称', value: '我选择完整指令' };
    const event = parse({ scene: 'ask', type: 'slot', data: { slot_name, selection: 'single', options: [option] } }).find(item => item.event === 'ask_slot');
    assert.equal(event.data.slot_name, slot_name);
    assert.equal(buildAskSlotQuery({ slot: event.data, selectedOptions: [option] }), option.value);
  });
}
test('普通业务槽位仍提交可读 label，多步骤表单保持原协议', () => {
  assert.equal(buildAskSlotQuery({ slot: { slot_name: 'time' }, selectedOptions: [{ label: '昨天', value: 'yesterday' }] }), '昨天');
  assert.equal(buildAskSlotQuery({ answers: [{ question: '设备', answer: '泵车' }] }), 'Q1: 设备，A1: 泵车');
});
test('顶层 event=echarts 的 data 归一成 chart 块，老标签不再产出图表', () => {
  const normalize = createDifyEventNormalizer();
  const option = { series: [{ type: 'bar', data: [1, 2, 3] }], xAxis: { type: 'category', data: ['a', 'b', 'c'] } };
  const event = normalize({
    event: 'echarts',
    conversation_id: 'session-1',
    message_id: 'message-1',
    data: option,
  });
  assert.equal(event.event, 'chart');
  assert.equal(event.conversationId, 'session-1');
  assert.deepEqual(event.data.option, option);
  const snapshot = applyEventToBlocks([], event);
  assert.equal(snapshot.blocks.length, 1);
  assert.equal(snapshot.blocks[0].type, 'chart');
  assert.deepEqual(snapshot.blocks[0].payload.option, option);
  // 包装形态：data.option + data.layout
  const wrapped = normalize({
    event: 'echarts',
    conversation_id: 's',
    message_id: 'm',
    data: { option, layout: { width: 600 } },
  });
  assert.deepEqual(wrapped.data.option, option);
  assert.deepEqual(wrapped.data.layout, { width: 600 });
  // 老 <COMPONENT type=echarts> 标签在流式阶段不再产出图表，源码仍被吞掉
  assert.equal(parse({ scene: 'ask', type: 'echarts', data: option }).some(item => item.event === 'chart'), false);
});
test('顶层 event=emergency 归一成动作信号，带进快照且不落 block', () => {
  const normalize = createDifyEventNormalizer();
  const event = normalize({
    event: 'emergency',
    conversation_id: 'session-1',
    message_id: 'message-1',
    data: {},
  });
  assert.equal(event.event, 'emergency');
  assert.equal(event.conversationId, 'session-1');
  // 回执可能单独下发、不带会话引用
  assert.equal(normalize({ event: 'emergency', data: {} }).event, 'emergency');
  const snapshot = applyEventToBlocks([], event);
  assert.equal(snapshot.emergency, true);
  assert.equal(snapshot.blocks.length, 0);
});
test('顶层 event=slot 的 response_language 按 selection 单多选，label 展示 value 提交', () => {
  const normalize = createDifyEventNormalizer();
  const option = { label: '中文', value: 'zh_CN' };
  const single = normalize({
    event: 'slot',
    conversation_id: 'session-1',
    message_id: 'message-1',
    data: { slot_name: 'response_language', selection: 'single', options: [option] },
  });
  assert.equal(single.event, 'ask_slot');
  assert.equal(single.data.slot_name, 'response_language');
  assert.equal(single.data.selection, 'single');
  assert.deepEqual(single.data.options, [option]);
  assert.equal(buildAskSlotQuery({ slot: single.data, selectedOptions: [option] }), 'zh_CN');
  const multiple = normalize({
    event: 'slot',
    conversation_id: 's',
    message_id: 'm',
    data: { slot_name: 'response_language', selection: 'multiple', options: [option] },
  });
  assert.equal(multiple.data.selection, 'multiple');
  assert.equal(normalize({
    event: 'slot',
    conversation_id: 's',
    message_id: 'm',
    data: { slot_name: 'other', options: [option] },
  }), null);
});
test('顶层 event=ask 的 label 展示、value 提交，input 占位与选项一起落在 ask_slot', () => {
  const normalize = createDifyEventNormalizer();
  const option = { label: '显示文案', value: 'submit_me' };
  const event = normalize({
    event: 'ask',
    conversation_id: 'session-1',
    message_id: 'message-1',
    data: {
      title: '请选择处理方式',
      selectionMode: 'single',
      options: [option],
      input: { placeholder: '或输入自定义处理方式' },
    },
  });
  assert.equal(event.event, 'ask_slot');
  assert.equal(event.conversationId, 'session-1');
  assert.equal(event.data.slot_name, 'ask');
  assert.equal(event.data.selection, 'single');
  assert.equal(event.data.title, '请选择处理方式');
  assert.equal(event.data.has_input, true);
  assert.equal(event.data.placeholder, '或输入自定义处理方式');
  assert.deepEqual(event.data.options, [option]);
  // 选中项提交 value，而不是展示用的 label
  assert.equal(buildAskSlotQuery({ slot: event.data, selectedOptions: [option] }), 'submit_me');
  // 输入框确认走同一条 submit 链路：无选中项时只发 remark 文本
  assert.equal(buildAskSlotQuery({ slot: event.data, selectedOptions: [], remark: '自定义处理方式' }), '自定义处理方式');
  const snapshot = applyEventToBlocks([], event);
  assert.equal(snapshot.blocks.length, 1);
  assert.equal(snapshot.blocks[0].type, 'ask-slot');
  assert.equal(snapshot.blocks[0].payload.placeholder, '或输入自定义处理方式');
  assert.equal(snapshot.blocks[0].payload.has_input, true);
});
test('顶层 event=ask 按 selectionMode 判定单多选，input 也接受占位字符串', () => {
  const normalize = createDifyEventNormalizer();
  const data = { options: [{ label: '选项', value: 'value' }] };
  const single = normalize({
    event: 'ask', conversation_id: 's', message_id: 'm',
    data: { ...data, selectionMode: 'single', input: { placeholder: '填写编号为 17 位' } },
  });
  assert.equal(single.data.selection, 'single');
  assert.equal(single.data.has_input, true);
  assert.equal(single.data.placeholder, '填写编号为 17 位');
  const multiple = normalize({
    event: 'ask', conversation_id: 's', message_id: 'm',
    data: { ...data, selectionMode: 'multiple', input: '直接输入编号' },
  });
  assert.equal(multiple.data.selection, 'multiple');
  assert.equal(multiple.data.has_input, true);
  assert.equal(multiple.data.placeholder, '直接输入编号');
});
test('顶层 event=ask 没有 input 时不带任何输入入口标记', () => {
  const normalize = createDifyEventNormalizer();
  const event = normalize({
    event: 'ask',
    conversation_id: 's',
    message_id: 'm',
    data: { selectionMode: 'multiple', options: [{ label: '选项', value: 'value' }] },
  });
  assert.equal(event.event, 'ask_slot');
  assert.equal(event.data.ask_event, true);
  assert.equal(event.data.has_input, false);
  assert.equal(event.data.placeholder, '');
});
test('顶层 event=ask 无 options 时不产出空选择框', () => {
  const normalize = createDifyEventNormalizer();
  assert.equal(normalize({ event: 'ask', conversation_id: 's', message_id: 'm', data: { input: { placeholder: 'x' } } }), null);
});
for (const language of ['zh', 'en']) {
  test(`语言指令 ${language} 不产生空卡片`, () => {
    const normalize = createDifyEventNormalizer();
    const event = normalize({ event: 'language_switch', data: { language } });
    assert.equal(event.event, 'language_switch');
    const snapshot = applyEventToBlocks([], event);
    assert.equal(snapshot.languageSwitch, language);
    assert.deepEqual(snapshot.blocks, []);
    // 老 <COMPONENT type=language_switch> 标签不再触发切换，源码仍被协议层吞掉。
    assert.equal(parse({ scene: 'ask', type: 'language_switch', data: { language } })
      .some(item => item.event === 'language_switch'), false);
  });
}
test('角色和音色标签保留正文，历史跳转不执行', () => {
  for (const role of ['OWNER', 'OPERATOR', 'ADMIN']) {
    assert.deepEqual(parseRoleTaggedAnswer(`<${role}>切换成功</${role}>`), { role, text: '切换成功' });
  }
  assert.deepEqual(parseVoiceStyleTag('<VOICE_STYLE style="longanyang_v3.1">切换成功</VOICE_STYLE>'), { matched: true, style: 'longanyang_v3.1', text: '切换成功' });
  assert.deepEqual(extractDifyHistoryBlocks('<COMPONENT>{"scene":"ask","type":"navigation","data":{"target":"operations_assistant"}}</COMPONENT>'), []);
});

// 执行真实共享 hook，外部跳转、存储和发送全部替换为内存记录。
await build({
  entryPoints: ['src/hooks/useAssistantNavigation.ts'], outfile: path.join(temp, 'navigation.mjs'),
  bundle: true, platform: 'node', format: 'esm',
  plugins: [{ name: 'navigation-mocks', setup(build) {
    build.onResolve({ filter: /^@\/(stores|config|utils\/(parts-h5|repair-h5|repair-callback|repair-navigation))$/ }, args => ({ path: args.path, namespace: 'mock' }));
    build.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: `
      export const useUserStore = () => ({userId:'user-1'});
      export const REPAIR_NAV_INTENT_ENTER='ENTER_ASSISTANT', REPAIR_NAV_INTENT_FAULT_CODE='MAINT_FAULT_CODE';
      export const openPartsAssistant=(...args)=>globalThis.navCalls.push(['parts',...args]);
      export const openRepairAssistant=(...args)=>globalThis.navCalls.push(['repair',...args]);
      export const stashPendingRepairCallback=(...args)=>globalThis.navCalls.push(['callback',...args]);
      export const stashPendingRepairNavigationContext=(...args)=>globalThis.navCalls.push(['context',...args]);
    ` }));
  } }],
});
const { useAssistantNavigation } = await load('navigation.mjs');
test('共享执行：配件弹层及维修确认/直接进入都执行在当前助手', () => {
  globalThis.navCalls = [];
  const prompts = [];
  const nav = useAssistantNavigation(query => prompts.push(query));
  const parts = { target: 'parts_assistant', intent: 'ENTER_ASSISTANT' };
  nav.onAssistantNavigationOpen(parts);
  assert.equal(nav.assistantNavigationVisible.value, true);
  nav.onAssistantNavigationConfirm(parts);
  assert.equal(globalThis.navCalls[0][0], 'parts');
  const repair = { target: 'maintenance_assistant', intent: 'MAINT_FAULT_CODE' };
  nav.onAssistantNavigationConfirm(repair);
  assert.deepEqual(prompts, ['确认进入维修助理']);
  assert.equal(globalThis.navCalls.length, 1);
  nav.onAssistantNavigationConfirm({ ...repair, intent: 'ENTER_ASSISTANT', sessionId: 's1', conversationId: 'c1', context: { deviceid: 'd1', query: '设备无法启动' } });
  assert.equal(globalThis.navCalls[1][0], 'callback');
  const [kind, options] = globalThis.navCalls[2];
  assert.equal(kind, 'repair');
  assert.equal(options.sessionId, 's1');
  assert.equal(options.conversationId, 'c1');
  assert.equal(options.question, '设备无法启动');
  options.onFallback();
  assert.deepEqual(globalThis.navCalls[3], ['context', { deviceid: 'd1', query: '设备无法启动', userId: 'user-1', sessionId: 's1', conversationId: 'c1' }]);
  nav.onAssistantNavigationConfirm({ ...repair, intent: 'UNKNOWN' });
  assert.equal(globalThis.navCalls.length, 4);
  delete globalThis.navCalls;
});
