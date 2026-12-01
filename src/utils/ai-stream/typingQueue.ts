import type { ComputedRef, Ref } from "vue";
import { computed, ref } from "vue";

/**
 * 正文逐字揭示的「顺序令牌」队列。
 *
 * 一轮回答经常被拆成多个正文块：正文中间夹了图片 / 表格 / 图表 / 参考资料时，解析层会在断点后
 * 新开 `answer-1`、`answer-2`（见 chatStreamParser 的 message 分支）。每个块各自持有一个
 * useTypewriter，气泡级开关一打开就同时从第一个字开打 —— 观感是「图片上下两段各打各的」，
 * 而不是从头到尾连续的一整段。
 *
 * 队列用先进先出把同一轮的正文块串起来：拿到令牌的块逐字，其余块原地等着（见 AnswerBlock 的
 * typingTurn），前一块追平后交棒给下一个。排队顺序 = 组件挂载顺序 = 块在回复里的阅读顺序。
 */
export interface TypingQueue {
  /** 当前持有令牌的块 id；空串表示没人逐字 */
  owner: Ref<string>;
  /** 还有正文在逐字或排队：给参考资料 / 图片 / 选项的压制兜住交棒缝隙 */
  busy: ComputedRef<boolean>;
  request: (id: string) => void;
  release: (id: string) => void;
}

export function createTypingQueue(): TypingQueue {
  const owner = ref("");
  const waiting = ref<string[]>([]);
  const busy = computed(() => Boolean(owner.value) || waiting.value.length > 0);

  return {
    owner,
    busy,
    request(id: string) {
      if (!id || owner.value === id) return;
      if (!owner.value) {
        owner.value = id;
        return;
      }
      if (!waiting.value.includes(id)) waiting.value = [...waiting.value, id];
    },
    release(id: string) {
      if (!id) return;
      // 还没轮到自己就被卸载 / 关掉：直接从等待队列里摘掉
      if (owner.value !== id) {
        waiting.value = waiting.value.filter(item => item !== id);
        return;
      }
      const [next, ...rest] = waiting.value;
      waiting.value = rest;
      owner.value = next || "";
    },
  };
}
