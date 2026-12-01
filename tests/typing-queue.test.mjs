import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { parse, compileScript } from '@vue/compiler-sfc';
import { createRenderer, defineComponent, h, provide, ref } from 'vue';

const temp = await mkdtemp(path.join(tmpdir(), 'sanvist-typing-queue-'));
after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));

await build({
  entryPoints: {     
    queue: path.resolve('src/utils/ai-stream/typingQueue.ts'),
    answer: path.resolve('src/components/ai-bubble-v2/blocks/AnswerBlock.vue'),
  },
  outdir: temp,
  bundle: true,
  platform: 'node',
  format: 'esm',
  outExtension: { '.js': '.mjs' },
  plugins: [{
    name: 'typing-queue-fixture',
    setup(builder) {
      builder.onResolve({ filter: /^vue$/ }, () => ({ path: path.resolve('node_modules/vue/index.mjs'), external: true }));
      builder.onResolve({ filter: /^@\// }, (args) => {
        if (args.path === '@/hooks/useTypewriter') return { path: path.resolve('src/hooks/useTypewriter.ts') };
        if (args.path === '@/components/markdown-renderer/index.vue') return { path: 'markdown', namespace: 'fixture' };
        return { path: args.path, namespace: 'fixture' };
      });
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
        contents: args.path === 'markdown'
          ? 'import {h} from "vue";export default {props:["content"],setup:p=>()=>h("div",{},String(p.content||""))};'
          : 'export default {};',
      }));
      builder.onLoad({ filter: /\.vue$/ }, async (args) => {
        const { descriptor } = parse(await readFile(args.path, 'utf8'), { filename: args.path });
        const script = compileScript(descriptor, { id: args.path, inlineTemplate: true });
        return { contents: script.content, loader: 'ts', resolveDir: path.dirname(args.path) };
      });
    },
  }],
});

const { createTypingQueue } = await import(pathToFileURL(path.join(temp, 'queue.mjs')));
const { default: AnswerBlock } = await import(pathToFileURL(path.join(temp, 'answer.mjs')));

test('令牌队列：一次只放行一个块，前一块释放后交棒给队首', () => {
  const queue = createTypingQueue();
  assert.equal(queue.owner.value, '');
  assert.equal(queue.busy.value, false);

  queue.request('a1');
  queue.request('a2');
  queue.request('a1');
  queue.request('a3');
  assert.equal(queue.owner.value, 'a1', '第一个申请的块直接拿到令牌，重复申请不重复入队');
  assert.equal(queue.busy.value, true);

  queue.release('a1');
  assert.equal(queue.owner.value, 'a2');
  queue.release('a2');
  assert.equal(queue.owner.value, 'a3');
  queue.release('a3');
  assert.equal(queue.owner.value, '');
  assert.equal(queue.busy.value, false);
});

test('令牌队列：没拿到令牌的块释放时只把自己从等待队列摘掉', () => {
  const queue = createTypingQueue();
  queue.request('a1');
  queue.request('a2');
  queue.request('a3');
  queue.release('a2');
  queue.release('a1');
  assert.equal(queue.owner.value, 'a3', '被卸载的等待块不该占住交棒位置');
  queue.release('a3');
  assert.equal(queue.busy.value, false);
});

const renderer = createRenderer({
  createElement: tag => ({ tag, children: [], props: {} }),
  createText: text => ({ text }),
  createComment: text => ({ comment: text }),
  setText: (node, text) => { node.text = text; },
  setElementText: (node, text) => { node.text = text; node.children = []; },
  patchProp: (node, key, _old, value) => { node.props[key] = value; },
  insert(node, parent, anchor) {
    if (node.parent) {
      const index = node.parent.children.indexOf(node);
      if (index >= 0) node.parent.children.splice(index, 1);
    }
    node.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    if (index < 0) parent.children.push(node);
    else parent.children.splice(index, 0, node);
  },
  remove(node) {
    const index = node.parent?.children.indexOf(node);
    if (index >= 0) node.parent.children.splice(index, 1);
  },
  parentNode: node => node.parent,
  nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
});

function collectText(node, out = []) {
  if (!node) return out;
  if (typeof node.text === 'string') out.push(node.text);
  (node.children || []).forEach(child => collectText(child, out));
  return out;
}

/** 同一轮回答被图片切成两段正文：两段同时挂载，但只允许一段在逐字 */
test('图片上下的两段正文顺序逐字，任何时刻只有一段在打字', async (t) => {
  const first = '甲'.repeat(15);
  const second = '乙'.repeat(15);
  const count = ref(0);
  const samples = [];
  const root = { children: [] };
  const app = renderer.createApp(defineComponent({
    setup() {
      const queue = createTypingQueue();
      provide('ai-bubble-typewriter', ref(true));
      provide('ai-bubble-answer-typing', count);
      provide('ai-bubble-typing-gate', queue);
      return () => h('view', {}, [
        h(AnswerBlock, { blockId: 'a1', content: first }),
        h(AnswerBlock, { blockId: 'a2', content: second }),
      ]);
    },
  }));
  app.mount(root);

  const timer = setInterval(() => samples.push(count.value), 10);
  await new Promise(resolve => setTimeout(resolve, 1400));
  clearInterval(timer);

  assert.ok(samples.every(value => value <= 1), `同一时刻最多只能有一段在打字，实际采样：${samples.join(',')}`);

  await new Promise(resolve => setTimeout(resolve, 800));
  const text = collectText(root).join('');
  assert.equal(count.value, 0, '两段都该打完');
  assert.ok(text.includes(first), '第一段完整显示');
  assert.ok(text.includes(second), '第二段完整显示');
  app.unmount();
});
