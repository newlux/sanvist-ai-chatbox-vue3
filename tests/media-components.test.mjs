import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const temp = await mkdtemp(path.join(tmpdir(), 'sanvist-media-'));
after(() => rm(temp, { recursive: true, force: true }));
const outfile = path.join(temp, 'media.mjs');
await build({
  stdin: {
    contents: `export { createDifyEventNormalizer, extractDifyHistoryBlocks } from './src/utils/ai-stream/dify';
      export { applyEventToBlocks } from './src/utils/ai-stream/chatStreamParser';
      export { createSseSession } from './src/utils/ai-stream/sseSession';
      export { useSessionStore } from './src/stores/modules/session';
      export { useUserStore } from './src/stores/modules/user';
      export { setRequestBaseURL, setRequestUserId } from './src/utils/request';
      export { createPinia, setActivePinia } from 'pinia';
      export { reactive } from 'vue';`,
    resolveDir: process.cwd(),
  },
  outfile, bundle: true, platform: 'node', format: 'esm', define: { 'import.meta.env': '{}' },
  plugins: [{ name: 'read-local-ts', setup(builder) {
    builder.onResolve({ filter: /^(pinia|vue)$/ }, args => ({
      path: fileURLToPath(import.meta.resolve(args.path)), external: true,
    }));
    builder.onResolve({ filter: /^@\/i18n$/ }, () => ({ path: 'i18n', namespace: 'mock-i18n' }));
    builder.onLoad({ filter: /.*/, namespace: 'mock-i18n' }, () => ({
      contents: 'export const i18n = { global: { t: key => key } };',
    }));
    builder.onResolve({ filter: /^(\.|@\/)/ }, args => {
      const resolved = args.path.startsWith('@/') ? path.resolve('src', args.path.slice(2)) : path.resolve(args.resolveDir, args.path);
      const file = [resolved, resolved + '.ts', path.join(resolved, 'index.ts')]
        .find(candidate => candidate.endsWith('.ts') && existsSync(candidate));
      return file ? { path: file, namespace: 'local-ts' } : undefined;
    });
    builder.onLoad({ filter: /.*/, namespace: 'local-ts' }, async args => ({
      contents: await readFile(args.path, 'utf8'), loader: 'ts', resolveDir: path.dirname(args.path),
    }));
  } }],
});
const {
  createDifyEventNormalizer, extractDifyHistoryBlocks, applyEventToBlocks, createSseSession,
  useSessionStore, useUserStore, setRequestBaseURL, setRequestUserId, createPinia, setActivePinia, reactive,
} = await import(pathToFileURL(outfile));

const refs = { conversation_id: 'c1', message_id: 'm1' };
const message = answer => ({ event: 'message', ...refs, answer });
const media = (type, extension) => ({ type, data: { items: [{
  id: '001-3', name: '金滩项目', url: ['https://example.com/a.' + extension, 'https://example.com/b.' + extension],
  objectKey: ['a.' + extension, 'b.' + extension], dynamic: { operationTime: '2026-12-16 11:25:30', actionType: 'UPDATE_PROGRESS', contentText: '55555' },
}] } });
const image = media('image', 'png'), video = media('video', 'mp4');

test('SSE 命名帧跨 chunk、无引用 ID，图视频按正文插入位置依次渲染', () => {
  const normalize = createDifyEventNormalizer();
  let blocks = [];
  const session = createSseSession({ onEvent(payload) {
    const result = normalize(payload);
    for (const event of Array.isArray(result) ? result : result ? [result] : []) {
      blocks = applyEventToBlocks(blocks, event).blocks;
    }
  } });
  const frames = [message('前文'), image, message('中间'), video, image, message('后文')];
  const body = frames.map(frame => (frame.type ? 'event: sanvist/component\r\n' : '') + 'data: ' + JSON.stringify(frame) + '\r\n\r\n').join('');
  for (let i = 0; i < body.length; i += 17) session.consumeText(body.slice(i, i + 17));
  session.finalize();
  assert.deepEqual(blocks.map(b => b.type), ['answer', 'image', 'answer', 'video', 'image', 'answer']);
  assert.deepEqual(blocks[1].payload, image.data);
  assert.deepEqual(blocks[3].payload, video.data);
  assert.notEqual(blocks[1].id, blocks[4].id);
  const end = normalize({ event: 'workflow_finished', ...refs, data: { status: 'succeeded', outputs: { answer: '前文中间后文<TIPS>完成</TIPS>' } } });
  assert.ok(!end.some(event => event.event === 'answer_layout'));
});

test('历史 events 兼容两种媒体事件结构与无 event 字段的载荷', () => {
  const blocks = extractDifyHistoryBlocks('', [
    message('前文'), { event: 'sanvist/component', ...image }, message('中间'),
    { event: 'sanvist/component', data: video }, image, message('后文'),
  ]);
  assert.deepEqual(blocks.map(b => b.type), ['answer', 'image', 'answer', 'video', 'image', 'answer']);
  assert.deepEqual(blocks[1].payload, image.data);
  assert.deepEqual(blocks[3].payload, video.data);
});

test('旧附件查询转换为图片组件，不再生成 attachment-query', () => {
  const normalize = createDifyEventNormalizer();
  const result = normalize({ ...refs, event: 'attachment_query', scene: 'task', data: {
    'task-id': 'task-1', 'task-name': '任务', files: [{ type: 'image', url: 'https://example.com/a.png', objectKey: 'a.png' }],
  } });
  assert.equal(result.event, 'image');
  assert.deepEqual(result.data.items[0].url, ['https://example.com/a.png']);
});

test('空 URL 被过滤时仍保留与 objectKey 的位置匹配', () => {
  const normalize = createDifyEventNormalizer();
  const result = normalize({ event: 'sanvist/component', type: 'image', data: { items: [
    { id: '1', name: '任务', url: ['', 'https://example.com/2.png'], objectKey: ['bad', 'valid'] },
  ] } });
  assert.deepEqual(result.data.items[0].objectKey, ['valid']);
});

test('历史重复媒体按正文位置展示，分组帧兼容旧 URL 别名', () => {
  const item = { url: ['https://example.com/a.png'], objectKey: ['a.png'] };
  const repeated = { type: 'image', data: { items: [item, { src: 'https://example.com/b.png' }] } };
  const blocks = extractDifyHistoryBlocks('', [repeated, message('中间'), repeated]);
  assert.deepEqual(blocks.map(block => block.type), ['image', 'answer', 'image']);
  assert.deepEqual(blocks[0].payload.items.map(media => media.url), [item.url, 'https://example.com/b.png']);
  const mixedVideo = createDifyEventNormalizer()({
    event: 'sanvist/component',
    type: 'video',
    data: { items: [{ url: ['https://example.com/a.mp4'] }, { video_url: 'https://example.com/b.mp4' }] },
  });
  assert.deepEqual(mixedVideo.data.items.map(media => media.url), [['https://example.com/a.mp4'], 'https://example.com/b.mp4']);
});

test('历史首屏和上翻按 COS 对象键批量重签，等待期间保留图片槽位', async () => {
  setActivePinia(createPinia());
  useUserStore().setUserId('visitor-1');
  setRequestBaseURL('https://example.com/api');
  const session = useSessionStore();
  const chat = reactive({ aiSessionId: 'c1', scope: 'task', messages: [], scrollToBottom() {} });
  const signing = [];
  const event = (url, objectKey) => ({ type: 'image', data: { items: [{ url, objectKey }] } });
  const reply = (request, data) => request.success({ statusCode: 200, data: { code: 200, data } });
  globalThis.uni = {
    request(request) {
      if (request.url.endsWith('/tools/cos/presigned/download/batch')) {
        signing.push(request);
        return;
      }
      const older = request.url.includes('first_id=');
      reply(request, {
        hasMore: !older,
        data: [{
          id: older ? 'old' : 'new',
          events: older
            ? { image: event(['https://example.com/older.jpg'], ['older.jpg']).data }
            : JSON.stringify([
                event(['expired', '', 'https://example.com/legacy.jpg'], ['审核/2026/a.jpg', 'b.jpg', '']),
                event(['expired-again'], ['审核/2026/a.jpg']),
              ]),
        }],
      });
    },
  };

  try {
    setRequestUserId('local-user-1');
    await session.loadHistory('c1', chat);
    const current = chat.messages[0].blocks;
    assert.deepEqual(current[0].payload.items[0].url, ['', '', 'https://example.com/legacy.jpg']);
    assert.equal(signing.length, 1);
    assert.equal(signing[0].method, 'POST');
    assert.equal(signing[0].header['Content-Type'], 'application/json');
    assert.equal(signing[0].header['X-User-Id'], 'local-user-1');
    assert.deepEqual(JSON.parse(signing[0].data), ['审核/2026/a.jpg', 'b.jpg']);

    reply(signing[0], [{ presignedUrl: 'https://example.com/signed-a.jpg' }, null]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(current[0].payload.items[0].url, ['https://example.com/signed-a.jpg', '', 'https://example.com/legacy.jpg']);
    assert.deepEqual(current[1].payload.items[0].url, ['https://example.com/signed-a.jpg']);

    setRequestUserId('host-user-1');
    assert.equal(await session.loadMoreHistory(chat), true);
    assert.equal(signing[1].header['X-User-Id'], 'host-user-1');
    const older = chat.messages[0].blocks[0].payload.items[0];
    assert.deepEqual(older.url, ['']);
    assert.deepEqual(JSON.parse(signing[1].data), ['older.jpg']);
    chat.aiSessionId = 'c2';
    reply(signing[1], [{ presignedUrl: 'https://example.com/signed-older.jpg' }]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(older.url, ['']);
  } finally {
    setRequestUserId('');
    delete globalThis.uni;
  }
});
