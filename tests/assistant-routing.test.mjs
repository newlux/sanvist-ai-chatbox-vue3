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
  entryPoints: ['src/utils/ai-stream/dify.ts', 'src/utils/ai-stream/chatStreamParser.ts', 'src/utils/ai-stream/role-tag.ts', 'src/utils/ai-stream/voice-style-tag.ts', 'src/utils/ask-slot-query.ts', 'src/utils/chat-text.ts'],
  outdir: temp, bundle: true, platform: 'node', format: 'esm', outExtension: { '.js': '.mjs' },
  define: { 'import.meta.env': '{}' },
});
const load = file => import(pathToFileURL(path.join(temp, file)));
const { createDifyEventNormalizer, extractDifyHistoryBlocks, extractDifyHistoryEventBlocks, extractDifyHistorySpeechText } = await load('ai-stream/dify.mjs');
const { applyEventToBlocks } = await load('ai-stream/chatStreamParser.mjs');
const { parseRoleTaggedAnswer } = await load('ai-stream/role-tag.mjs');
const { parseVoiceStyleTag } = await load('ai-stream/voice-style-tag.mjs');
const { buildAskSlotQuery } = await load('ask-slot-query.mjs');
const { normalizeUserTextBreaks, isEnglishChatText } = await load('chat-text.mjs');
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
test('顶层 event=source 归一成 source 块，老标签不再产出引用', () => {
  const normalize = createDifyEventNormalizer();
  const evidence = [
    { chunk_id: 'c1', url: 'https://example.com/a', title: '资料 A' },
    { chunk_id: 'c2', title: '无链接' },
  ];
  const event = normalize({
    event: 'source',
    conversation_id: 'session-1',
    message_id: 'message-1',
    data: { evidence },
  });
  assert.equal(event.event, 'source');
  assert.equal(event.conversationId, 'session-1');
  assert.deepEqual(event.data.evidence, [evidence[0]]);
  const snapshot = applyEventToBlocks([], event);
  assert.equal(snapshot.blocks.length, 1);
  assert.equal(snapshot.blocks[0].type, 'source');
  assert.deepEqual(snapshot.blocks[0].payload.evidence, [evidence[0]]);
  // evidence 里没有 url 时不产出空卡片
  assert.equal(normalize({
    event: 'source', conversation_id: 's', message_id: 'm',
    data: { evidence: [{ chunk_id: 'c2', title: '无链接' }] },
  }), null);
  // 老 <COMPONENT type=source> 标签在流式阶段不再产出，源码仍被吞掉
  assert.equal(parse({ scene: 'guide', type: 'source', data: { evidence } })
    .some(item => item.event === 'source'), false);
});
test('顶层 event=suggestion 按 data 形态归一成 guide_suggestion / suggestion，老标签不再产出', () => {
  const normalize = createDifyEventNormalizer();
  const guideData = {
    items: [{
      note: '继续了解',
      suggestion_question: '还想问什么？',
      other_text: '其他问题',
      options: [
        { id: 'o1', label: '怎么保养' },
        { id: 'o2', label: '多久检修' },
      ],
    }],
  };
  const guideEvent = normalize({
    event: 'suggestion',
    conversation_id: 'session-1',
    message_id: 'message-1',
    data: guideData,
  });
  assert.equal(guideEvent.event, 'guide_suggestion');
  assert.equal(guideEvent.data.auto_open, true);
  assert.equal(guideEvent.data.note, '继续了解');
  assert.equal(guideEvent.data.question, '还想问什么？');
  assert.deepEqual(guideEvent.data.options, [
    { id: 'o1', label: '怎么保养' },
    { id: 'o2', label: '多久检修' },
  ]);
  const guideSnapshot = applyEventToBlocks([], guideEvent);
  assert.equal(guideSnapshot.blocks.length, 1);
  assert.equal(guideSnapshot.blocks[0].type, 'guide-suggestion');

  const simpleData = { items: [{ label: '怎么保养' }, { label: '多久检修' }] };
  const simpleEvent = normalize({
    event: 'suggestion', conversation_id: 's', message_id: 'm', data: simpleData,
  });
  assert.equal(simpleEvent.event, 'suggestion');
  assert.equal(simpleEvent.data.title, '你还可以继续问');
  assert.equal(simpleEvent.data.items.length, 2);
  const simpleSnapshot = applyEventToBlocks([], simpleEvent);
  assert.equal(simpleSnapshot.blocks[0].type, 'suggestion');
  // 空 data 不产出空卡片
  assert.equal(normalize({ event: 'suggestion', conversation_id: 's', message_id: 'm', data: {} }), null);
  // 老标签在流式阶段不再产出，源码仍被吞掉
  assert.equal(parse({ scene: 'guide', type: 'suggestion', data: guideData })
    .some(item => item.event === 'guide_suggestion'), false);
  assert.equal(parse({ scene: 'guide', type: 'options', data: simpleData })
    .some(item => item.event === 'suggestion'), false);
});
test('历史消息仍解析老 suggestion/source 标签，仅供老会话还原', () => {
  const sourceAnswer = '<COMPONENT>{"scene":"guide","type":"source","data":{"evidence":[{"chunk_id":"c1","url":"https://example.com/a"}]}}</COMPONENT>';
  const sourceBlocks = extractDifyHistoryBlocks(sourceAnswer);
  assert.equal(sourceBlocks[0].type, 'source');
  const suggestionAnswer = '<COMPONENT>{"scene":"guide","type":"suggestion","data":{"items":[{"note":"继续","suggestion_question":"还想问什么？","options":[{"id":"o1","label":"怎么保养"}]}]}}</COMPONENT>';
  const suggestionBlocks = extractDifyHistoryBlocks(suggestionAnswer);
  assert.equal(suggestionBlocks[0].type, 'guide-suggestion');
});
test('历史消息 events 数组按 event=echarts 还原图表块，正文与卡片都从 events 还原，tips 不重放', () => {
  const option = { series: [{ type: 'line', data: [1, 2, 3] }], xAxis: { type: 'category', data: ['a', 'b', 'c'] } };
  const refs = { conversationId: 's', messageId: 'm' };
  // 历史 events 里的图表事件通常不带 conversation_id / message_id，靠外层消息补引用
  const events = [
    { event: 'message', answer: '正文' },
    { event: 'echarts', data: option },
    { event: 'tips', data: { text: '提示' } },
    { event: 'echarts', data: { option, layout: { width: 600 } } },
  ];
  const blocks = extractDifyHistoryEventBlocks(events, refs);
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks.map(block => block.type), ['answer', 'chart', 'chart']);
  assert.equal(blocks[0].payload.content, '正文');
  assert.deepEqual(blocks[1].payload.option, option);
  assert.deepEqual(blocks[2].payload.option, option);
  assert.deepEqual(blocks[2].payload.layout, { width: 600 });
  // data 为 JSON 字符串 / option 挂在顶层也能还原
  assert.deepEqual(extractDifyHistoryEventBlocks([{ event: 'echarts', data: JSON.stringify(option) }], refs)[0].payload.option, option);
  assert.deepEqual(extractDifyHistoryEventBlocks([{ event: 'echarts', option }], refs)[0].payload.option, option);
  // 事件自带 snake_case 引用时无需外层 references
  assert.deepEqual(extractDifyHistoryEventBlocks([{ event: 'echarts', conversation_id: 's', message_id: 'm', data: option }]).map(block => block.type), ['chart']);
  // 空 events / 只有 tips 不产出；外层没带引用也按占位引用还原，避免整条丢卡
  assert.deepEqual(extractDifyHistoryEventBlocks([], refs), []);
  assert.deepEqual(extractDifyHistoryEventBlocks([{ event: 'tips', data: { text: '提示' } }], refs), []);
  assert.deepEqual(extractDifyHistoryEventBlocks([{ event: 'echarts', data: option }]).map(block => block.type), ['chart']);
});
test('顶层 event=step 展开成步骤卡 + 每步详情卡，老标签不再产出', () => {
  const normalize = createDifyEventNormalizer();
  const data = {
    title: '更换滤芯',
    note: '随车教练 — 司机上岗',
    step_summary: '全部完成',
    steps: [
      { id: 's1', title: '停车熄火', action: '拉手刹', confirmation_question: '学会了吗？', confirm_text: '确认', question_text: '再讲一遍', photo_text: '拍照' },
      { id: 's2', title: '打开机舱', action: '找到滤芯', confirmation_question: '学会了吗？', confirm_text: '确认', question_text: '再讲一遍', photo_text: '拍照' },
    ],
  };
  const events = normalize({
    event: 'step', conversation_id: 'session-1', message_id: 'message-1', data,
  });
  assert.ok(Array.isArray(events));
  assert.equal(events.length, 3);
  assert.deepEqual(events.map(item => item.event), ['guide_step', 'guide_check', 'guide_check']);
  assert.equal(events[0].data.auto_open, true);
  assert.equal(events[0].data.steps.length, 2);
  assert.equal(events[0].data.step_summary, '全部完成');
  assert.equal(events[1].data.step_id, 's1');
  assert.equal(events[1].data.step_index, 1);
  assert.equal(events[1].data.step_total, 2);
  assert.deepEqual(events[2].data.options, ['确认', '再讲一遍', '拍照']);
  assert.equal(events[2].data.is_last, true);
  let snapshot = { blocks: [] };
  for (const item of events) {
    const next = applyEventToBlocks(snapshot.blocks, item);
    snapshot = { blocks: next.blocks };
  }
  assert.deepEqual(snapshot.blocks.map(block => block.type), ['guide-step', 'guide-check', 'guide-check']);
  // 老 <COMPONENT type=step> 标签在流式阶段不再产出（步骤卡与详情卡都不漏出）
  assert.equal(parse({ scene: 'guide', type: 'step', data }).some(item => item.event === 'guide_step'), false);
  assert.equal(parse({ scene: 'guide', type: 'step', data }).some(item => item.event === 'guide_check'), false);
  // 历史消息仍还原老标签
  const historyAnswer = `<COMPONENT>${JSON.stringify({ scene: 'guide', type: 'step', data })}</COMPONENT>`;
  const historyTypes = extractDifyHistoryBlocks(historyAnswer).map(block => block.type);
  assert.deepEqual(historyTypes, ['guide-step', 'guide-check', 'guide-check']);
});
test('顶层 event=image 归一成 image 块，相邻图片合并，老标签不再产出', () => {
  const normalize = createDifyEventNormalizer();
  const imageData = { items: [{ chunk_id: 'fig-1', url: 'https://example.com/1.png', caption: '图1' }] };
  const event = normalize({
    event: 'image', conversation_id: 'session-1', message_id: 'message-1', data: imageData,
  });
  assert.equal(event.event, 'image');
  assert.deepEqual(event.data.items, imageData.items);
  let blocks = applyEventToBlocks([], event).blocks;
  assert.equal(blocks[0].type, 'image');
  assert.equal(blocks.length, 1);
  // 第二张图按首张 chunk_id 合并进同一轮播块，不重复新建
  const second = normalize({
    event: 'image',
    data: { items: [{ chunk_id: 'fig-2', url: 'https://example.com/2.png' }] },
  });
  assert.equal(second.event, 'image');
  blocks = applyEventToBlocks(blocks, second).blocks;
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].payload.items.length, 2);
  // 无有效 url 不产出空卡片
  assert.equal(normalize({ event: 'image', conversation_id: 's', message_id: 'm', data: { items: [{}] } }), null);
  // 老标签在流式阶段不再产出
  assert.equal(parse({ scene: 'guide', type: 'image', data: imageData }).some(item => item.event === 'image'), false);
  // 历史消息仍还原老标签
  assert.equal(extractDifyHistoryBlocks(`<COMPONENT>${JSON.stringify({ scene: 'guide', type: 'image', data: imageData })}</COMPONENT>`)[0].type, 'image');
});
test('顶层 event=video 归一成 video 块，老标签不再产出', () => {
  const normalize = createDifyEventNormalizer();
  const videoData = { url: 'https://example.com/v.mp4', title: '操作演示' };
  const event = normalize({
    event: 'video', conversation_id: 'session-1', message_id: 'message-1', data: videoData,
  });
  assert.equal(event.event, 'video');
  assert.equal(event.data.url, videoData.url);
  assert.equal(event.data.title, '操作演示');
  const snapshot = applyEventToBlocks([], event);
  assert.equal(snapshot.blocks[0].type, 'video');
  // 不带 conversation_id / message_id 的独立视频事件同样能落块
  const noRefs = normalize({ event: 'video', data: videoData });
  assert.equal(noRefs.event, 'video');
  assert.equal(applyEventToBlocks([], noRefs).blocks[0].type, 'video');
  // 无 url 不产出空卡片
  assert.equal(normalize({ event: 'video', conversation_id: 's', message_id: 'm', data: {} }), null);
  // 老标签在流式阶段不再产出
  assert.equal(parse({ scene: 'guide', type: 'video', data: videoData }).some(item => item.event === 'video'), false);
  // 历史消息仍还原
  assert.equal(extractDifyHistoryBlocks(`<COMPONENT>${JSON.stringify({ scene: 'guide', type: 'video', data: videoData })}</COMPONENT>`)[0].type, 'video');
  // 字段别名 / data 为 JSON 字符串时也能展示视频预览
  const alias = normalize({ event: 'video', data: { video_url: 'https://example.com/v2.mp4', cover: 'https://example.com/cover.png', title: '演示二' } });
  assert.equal(alias.data.url, 'https://example.com/v2.mp4');
  assert.equal(alias.data.poster, 'https://example.com/cover.png');
  assert.equal(alias.data.caption, '演示二');
  const jsonData = normalize({ event: 'video', data: JSON.stringify({ url: 'https://example.com/v3.mp4' }) });
  assert.equal(jsonData.data.url, 'https://example.com/v3.mp4');
  assert.equal(applyEventToBlocks([], jsonData).blocks[0].type, 'video');
  // 与 image 一致的 items[] 下发形态：取首条视频摊平到 payload 顶层
  const itemsEvent = normalize({ event: 'video', data: { items: [{ chunk_id: 'v1', url: 'https://example.com/v4.mp4', caption: '后配重自装卸' }] } });
  assert.equal(itemsEvent.data.url, 'https://example.com/v4.mp4');
  assert.equal(itemsEvent.data.caption, '后配重自装卸');
  assert.equal(applyEventToBlocks([], itemsEvent).blocks[0].type, 'video');
});
test('顶层 event=table 归一成 table 块，markdown 按 content 解析，老标签不再产出', () => {
  const normalize = createDifyEventNormalizer();
  const markdown = '| 设备 | 状态 |\n| --- | --- |\n| 泵车 | 正常 |';
  const markdownEvent = normalize({
    event: 'table', conversation_id: 'session-1', message_id: 'message-1',
    data: { format: 'markdown', content: markdown },
  });
  assert.equal(markdownEvent.event, 'table');
  assert.deepEqual(markdownEvent.data, {
    columns: ['设备', '状态'],
    rows: [['泵车', '正常']],
  });
  assert.deepEqual(applyEventToBlocks([], markdownEvent).blocks[0].payload, {
    columns: ['设备', '状态'],
    rows: [['泵车', '正常']],
  });
  // 不带会话引用的独立表格事件同样生效
  const columnsData = { columns: ['项目'], rows: [['检查支腿']] };
  const columnsEvent = normalize({ event: 'table', data: columnsData });
  assert.equal(columnsEvent.event, 'table');
  assert.deepEqual(columnsEvent.data, columnsData);
  assert.equal(applyEventToBlocks([], columnsEvent).blocks[0].type, 'table');
  // 非法 markdown 不产出空卡片
  assert.equal(normalize({ event: 'table', data: { format: 'markdown', content: '不是表格' } }), null);
  // 老 <COMPONENT> / <ASK> 标签在流式阶段不再产出
  assert.equal(parse({ scene: 'ask', type: 'table', data: { format: 'markdown', content: markdown } }).some(item => item.event === 'table'), false);
  assert.equal(parse({ type: 'table', data: columnsData }).some(item => item.event === 'table'), false);
  // 历史消息仍还原老标签
  assert.deepEqual(
    extractDifyHistoryBlocks(`<COMPONENT>${JSON.stringify({ scene: 'ask', type: 'table', data: { format: 'markdown', content: markdown } })}</COMPONENT>`)[0].payload,
    { columns: ['设备', '状态'], rows: [['泵车', '正常']] },
  );
});
test('顶层 event=lead 归一成 guide_lead 块，老标签不再产出', () => {
  const normalize = createDifyEventNormalizer();
  const leadData = { text: '选择设备', lead_text: '请选择（单选）', options: [{ option: '泵车' }, '吊车'] };
  const event = normalize({
    event: 'lead', conversation_id: 'session-1', message_id: 'message-1', data: leadData,
  });
  assert.equal(event.event, 'guide_lead');
  assert.equal(event.data.text, '选择设备');
  assert.deepEqual(event.data.options, ['泵车', '吊车']);
  const snapshot = applyEventToBlocks([], event);
  assert.equal(snapshot.blocks[0].type, 'guide-lead');
  // 无 text 且无 options 不产出空卡片
  assert.equal(normalize({ event: 'lead', conversation_id: 's', message_id: 'm', data: {} }), null);
  // 老标签在流式阶段不再产出
  assert.equal(parse({ scene: 'guide', type: 'lead', data: leadData }).some(item => item.event === 'guide_lead'), false);
  // 历史消息仍还原
  assert.equal(extractDifyHistoryBlocks(`<COMPONENT>${JSON.stringify({ scene: 'guide', type: 'lead', data: leadData })}</COMPONENT>`)[0].type, 'guide-lead');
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
test('顶层 event=ask 的 label 展示、label 提交，input 占位与选项一起落在 ask_slot', () => {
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
  // 选中项提交展示用 label（如「确认」），而不是后端编码 value（如 confirm）
  assert.equal(buildAskSlotQuery({ slot: event.data, selectedOptions: [option] }), '显示文案');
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
test('共享执行：配件弹层及维修确认/直接进入都执行在当前助手', async () => {
  globalThis.navCalls = [];
  const prompts = [];
  const nav = useAssistantNavigation(query => prompts.push(query));
  const parts = { target: 'parts_assistant', intent: 'ENTER_ASSISTANT' };
  nav.onAssistantNavigationOpen(parts);
  assert.equal(nav.assistantNavigationVisible.value, true);
  await nav.onAssistantNavigationConfirm(parts);
  assert.equal(globalThis.navCalls[0][0], 'parts');
  const repair = { target: 'maintenance_assistant', intent: 'MAINT_FAULT_CODE' };
  await nav.onAssistantNavigationConfirm(repair);
  assert.deepEqual(prompts, ['确认进入维修助理']);
  assert.equal(globalThis.navCalls.length, 1);
  await nav.onAssistantNavigationConfirm({ ...repair, intent: 'ENTER_ASSISTANT', sessionId: 's1', conversationId: 'c1', context: { deviceid: 'd1', query: '设备无法启动' } });
  assert.equal(globalThis.navCalls[1][0], 'callback');
  const [kind, options] = globalThis.navCalls[2];
  assert.equal(kind, 'repair');
  assert.equal(options.sessionId, 's1');
  assert.equal(options.conversationId, 'c1');
  assert.equal(options.question, '设备无法启动');
  options.onFallback();
  assert.deepEqual(globalThis.navCalls[3], ['context', { deviceid: 'd1', query: '设备无法启动', userId: 'user-1', sessionId: 's1', conversationId: 'c1' }]);
  await nav.onAssistantNavigationConfirm({ ...repair, intent: 'UNKNOWN' });
  assert.equal(globalThis.navCalls.length, 4);
  delete globalThis.navCalls;
});

test('历史 events 按顶层 event 还原所有由标签迁移的卡片，瞬时事件不重放', () => {
  const refs = { conversationId: 'session-1', messageId: 'message-1' };
  const option = { series: [{ type: 'pie', data: [{ name: 'A', value: 1 }] }] };
  const events = [
    { event: 'tips', data: { text: '查询中' } },
    { event: 'emergency', data: {} },
    { event: 'voice', data: { text: '播报稿' } },
    { event: 'voice_style', data: { style: 'warm' } },
    { event: 'language_switch', data: { language: 'en' } },
    { event: 'color_switch', data: { mode: 'dark' } },
    { event: 'qrcode', data: { text: '扫码', content: 'https://example.com' } },
    { event: 'message', answer: '正文由 answer 负责' },
    { event: 'echarts', data: JSON.stringify(option) },
    { event: 'table', data: { format: 'markdown', content: '| 设备 |\n| --- |\n| 泵车 |' } },
    { event: 'image', data: { items: [{ chunk_id: 'fig-1', url: 'https://example.com/1.png' }] } },
    { event: 'slot', data: { slot_name: 'response_language', selection: 'single', options: [{ label: '中文', value: 'zh' }] } },
    { event: 'ask', data: { options: [{ label: '继续', value: 'yes' }], input: { placeholder: '补充说明' } } },
    { event: 'source', data: { evidence: [{ url: 'https://example.com/doc', title: '手册' }] } },
    { event: 'suggestion', data: { items: [{ label: '继续排查' }] } },
    { event: 'video', data: { url: 'https://example.com/v.mp4', title: '演示' } },
    { event: 'lead', data: { text: '请选择设备', options: ['设备A'] } },
    { event: 'step', data: { title: '更换滤芯', steps: [{ id: 's1', title: '停车熄火', action: '拉手刹' }] } },
  ];
  const blocks = extractDifyHistoryEventBlocks(events, refs);
  assert.deepEqual(blocks.map(block => block.type), [
    'answer', 'chart', 'table', 'image', 'ask-slot', 'ask-slot', 'source', 'suggestion', 'video', 'guide-lead', 'guide-step', 'guide-check',
  ]);
  assert.equal(blocks[0].payload.content, '正文由 answer 负责');
  assert.deepEqual(blocks[1].payload.option, option);
  assert.deepEqual(blocks[2].payload, { columns: ['设备'], rows: [['泵车']] });
  assert.equal(blocks[3].payload.items[0].url, 'https://example.com/1.png');
  assert.equal(blocks[4].payload.slot_name, 'response_language');
  assert.equal(blocks[5].payload.input.placeholder, '补充说明');
  assert.equal(blocks[6].payload.evidence[0].url, 'https://example.com/doc');
  assert.equal(blocks[8].payload.url, 'https://example.com/v.mp4');
  assert.equal(blocks[9].payload.text, '请选择设备');
  assert.equal(blocks[10].payload.auto_open, true);
  assert.equal(blocks[11].payload.step_id, 's1');
  // 多轮追问（guide-suggestion）也能从 events 还原
  const guideSuggestion = extractDifyHistoryEventBlocks([{
    event: 'suggestion',
    data: { items: [{ question: '接下来？', options: [{ label: '查看图表', value: 'chart' }] }] },
  }], refs);
  assert.deepEqual(guideSuggestion.map(block => block.type), ['guide-suggestion']);
});

test('历史 events 的 event=voice 还原播报稿，供历史消息点播报按钮调用 TTS', () => {
  const refs = { conversationId: 'session-1', messageId: 'message-1' };
  const events = [
    { event: 'tips', data: { text: '查询中' } },
    { event: 'voice', data: { text: '请先检查电源' } },
    { event: 'voice', data: { text: '请先检查电源' } },
    { event: 'echarts', data: { series: [] } },
  ];
  assert.equal(extractDifyHistorySpeechText(events, refs), '请先检查电源');
  assert.equal(extractDifyHistorySpeechText([{ event: 'voice', data: JSON.stringify({ text: '分片一' }) }], refs), '分片一');
  assert.equal(extractDifyHistorySpeechText([{ event: 'voice', data: { text: '分片一' } }, { event: 'voice', data: { text: '分片二' } }], refs), '分片一分片二');
  assert.equal(extractDifyHistorySpeechText([{ event: 'tips', data: { text: '无播报稿' } }], refs), '');
  assert.equal(extractDifyHistorySpeechText([], refs), '');
});

test('历史 events 兼容字符串化、大小写/驼峰命名与已归一化事件名', () => {
  const refs = { conversationId: 's1', messageId: 'm1' };
  const option = { series: [{ type: 'line', data: [1, 2] }] };
  const rawEvents = [
    { event: 'ECHARTS', data: option },
    { event: 'Image', data: { items: [{ chunk_id: 'c1', url: 'https://example.com/a.png' }] } },
    { event: 'table', data: JSON.stringify({ format: 'markdown', content: '| 项 |\n| --- |\n| 值 |' }) },
    { event: 'assistantNavigation', data: { target: 'maintenance_assistant', title: '维修助理' } },
    { event: 'chart', data: { option: { series: [{ type: 'bar', data: [3] }] } } },
    { event: 'guide_step', data: { title: '步骤', steps: [{ id: 's1', title: '停车' }] } },
    { event: 'speech', data: { text: '历史播报稿' } },
  ];
  // 整个 events 数组被序列化成字符串，或元素单独被序列化
  const blocks = extractDifyHistoryEventBlocks(JSON.stringify(rawEvents), refs);
  assert.deepEqual(blocks.map(block => block.type), [
    'chart', 'image', 'table', 'assistant-navigation', 'chart', 'guide-step', 'guide-check',
  ]);
  assert.deepEqual(blocks[0].payload.option, option);
  assert.equal(blocks[1].payload.items[0].chunk_id, 'c1');
  assert.deepEqual(blocks[2].payload, { columns: ['项'], rows: [['值']] });
  assert.equal(blocks[3].payload.target, 'maintenance_assistant');
  assert.equal(extractDifyHistorySpeechText(JSON.stringify(rawEvents), refs), '历史播报稿');
  // 单条事件字符串
  assert.equal(extractDifyHistoryEventBlocks([JSON.stringify({ event: 'ECHARTS', data: option })], refs)[0].type, 'chart');
});

test('历史 events 兼容 SSE 原始信封（data 内再套完整事件 JSON）与按事件名分组的对象', () => {
  const refs = { conversationId: 'session-1', messageId: 'message-1' };
  const option = { series: [{ type: 'bar', data: [1] }] };
  const events = [
    { event: 'image', data: JSON.stringify({ event: 'image', data: { items: [{ chunk_id: 'c1', url: 'https://example.com/1.png' }] } }) },
    { event: 'echarts', data: JSON.stringify({ event: 'echarts', data: option }) },
    { event: 'message', data: JSON.stringify({ event: 'message', answer: '信封正文' }) },
    { event: 'video', data: { event: 'video', data: JSON.stringify({ url: 'https://example.com/v.mp4' }) } },
  ];
  const blocks = extractDifyHistoryEventBlocks(events, refs);
  assert.deepEqual(blocks.map(block => block.type), ['image', 'chart', 'answer', 'video']);
  assert.equal(blocks[0].payload.items[0].url, 'https://example.com/1.png');
  assert.deepEqual(blocks[1].payload.option, option);
  assert.equal(blocks[2].payload.content, '信封正文');
  assert.equal(blocks[3].payload.url, 'https://example.com/v.mp4');
  // 按事件名分组的对象映射
  const mapped = extractDifyHistoryEventBlocks({
    echarts: option,
    image: { items: [{ url: 'https://example.com/2.png' }] },
  }, refs);
  assert.deepEqual(mapped.map(block => block.type), ['chart', 'image']);
  assert.deepEqual(mapped[0].payload.option, option);
  assert.equal(mapped[1].payload.items[0].url, 'https://example.com/2.png');
  // 未知事件名但载荷是常见卡片（图表 / 单图 URL）时兜底还原
  assert.deepEqual(extractDifyHistoryEventBlocks([
    { event: 'custom_chart', data: option },
    { event: 'custom_image', data: { url: 'https://example.com/3.png' } },
  ], refs).map(block => block.type), ['chart', 'image']);
});

test('历史对话按 /proxy/v1/messages 的 events 顺序还原正文、图文、视频、来源与追问，tips 不展示', () => {
  const refs = { conversationId: 'session-1', messageId: 'message-1' };
  const events = [
    { event: 'tips', scene: 'ask', data: { stage: 'understood', text: '提示一' } },
    { event: 'tips', scene: 'ask', data: { stage: 'querying', text: '提示二' } },
    { event: 'voice', scene: 'guide', data: { text: '播报稿' } },
    { event: 'message', answer: '第一段正文\n' },
    { event: 'image', scene: 'guide', data: { items: [{ chunk_id: 'fig-1', url: 'https://example.com/1.png', caption: '图1' }] } },
    { event: 'message', answer: '第二段正文\n' },
    { event: 'video', scene: 'guide', data: { items: [{ chunk_id: 'v-1', url: 'https://example.com/v.mp4', caption: '后配重自装卸' }] } },
    { event: 'message', answer: '第三段正文\n' },
    { event: 'source', scene: 'guide', data: { evidence: [{ chunk_id: 'doc-1', url: 'https://example.com/manual.pdf', file_name: '手册' }] } },
    { event: 'suggestion', scene: 'guide', data: { items: [{ note: '相关问题', suggestion_question: '还想了解什么？', options: [{ id: 'opt_1', label: '继续' }], other_text: '其他问题' }] } },
  ];
  const blocks = extractDifyHistoryEventBlocks(events, refs);
  assert.deepEqual(blocks.map(block => block.type), [
    'answer', 'image', 'answer', 'video', 'answer', 'source', 'guide-suggestion',
  ]);
  assert.deepEqual(blocks.filter(block => block.type === 'answer').map(block => block.payload.content), [
    '第一段正文\n', '第二段正文\n', '第三段正文\n',
  ]);
  assert.equal(blocks[1].payload.items[0].url, 'https://example.com/1.png');
  assert.equal(blocks[3].payload.url, 'https://example.com/v.mp4');
  assert.equal(blocks[3].payload.caption, '后配重自装卸');
  assert.equal(blocks[5].payload.evidence[0].url, 'https://example.com/manual.pdf');
  assert.equal(blocks[6].payload.options[0].label, '继续');
  assert.equal(extractDifyHistorySpeechText(events, refs), '播报稿');
});

test('用户提问换行清洗：统一 CRLF/CR 并去掉多余空行，只保留单次换行', () => {
  assert.equal(
    normalizeUserTextBreaks('后配重托盘和配重块怎么自己挂到端转台\r\n尾部？ 3200T.'),
    '后配重托盘和配重块怎么自己挂到端转台\n尾部？ 3200T.',
  );
  assert.equal(normalizeUserTextBreaks('第一行\r第二行'), '第一行\n第二行');
  assert.equal(normalizeUserTextBreaks('第一行\n\n第二行'), '第一行\n第二行');
  assert.equal(normalizeUserTextBreaks('第一行\n   \n第二行  \n'), '第一行\n第二行');
  assert.equal(normalizeUserTextBreaks('  \n第一行\n\n  '), '第一行');
});

test('步骤卡按正文语言识别英文，避免英文步骤里夹中文「步骤」', () => {
  assert.equal(isEnglishChatText(['Manual evidence', 'Read', 'Wind safety is not established yet']), true);
  assert.equal(isEnglishChatText(['SCC3200T-EV', '请确认当前步骤是否学会？']), false);
  assert.equal(isEnglishChatText(['核对任务与资料', '']), false);
  assert.equal(isEnglishChatText(['', undefined]), false);
});
