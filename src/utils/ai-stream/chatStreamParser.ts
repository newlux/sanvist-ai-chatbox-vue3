import type {
  ChatStreamEvent,
  Identifier,
  MessageEndEvent,
} from "@/api/chat/types";

export type AiBlockType = "answer" | "tips" | "think" | "suggestion" | "ask-slot" | "guide-step" | "guide-suggestion"
  | "guide-check" | "guide-lead" | "chart" | "table" | "metric" | "image" | "video" | "source" | "status" | "tool_call" | "error"
  // assistant-navigation 解析层一直在产出（历史/流式都走它），之前漏在联合类型里导致两处 TS 报错；
  // gantt 是调度视图入口卡（scene=task / type=gantt）；
  // report-card 是听汇报入口卡（<WORK_REPORT> 标签命中后由 useChatSend 追加，不再自动跳播报页）；
  // attachment 是任务协同的任务附件卡（scene=task / type=attachment）；
  // multi-question 是任务协同的多问卡片（scene=task / type=multi_question）。
  | "assistant-navigation" | "gantt" | "voice" | "report-card" | "attachment" | "multi-question";

/** 深度思考步骤：由 status 事件按 node 聚合而来 */
export interface ThinkStep {
  node: string;
  message: string;
  complete: boolean;
}

export interface AiBlock {
  id: string;
  type: AiBlockType;
  payload: Record<string, unknown>;
  complete: boolean;
}

export interface StreamBlockUpdate {
  blocks: AiBlock[];
  conversationId?: Identifier;
  messageId?: Identifier;
  taskId?: Identifier;
  metadata?: MessageEndEvent["metadata"];
  /**
   * 本轮流中出现的「直接切页」目标（assistant_scene 事件）：
   * operations_assistant / work_guidance_assistant / task_coordination_assistant，由 useChatSend 映射成路由。
   */
  assistantScene?: string;
  /**
   * 本轮流中出现的「语言切换」指令（language_switch 事件）：`zh` / `en`，
   * 不落 block、不占位，由 useChatSend 切界面语言并落 `/settings`。
   */
  languageSwitch?: string;
  /**
   * 本轮流中出现的「外观切换」指令（color_switch 事件）：`dark` / `light`，
   * 同样不落 block、不占位，由 useChatSend 切深浅色并落 `/settings`。
   */
  colorSwitch?: "dark" | "light";
  /**
   * 本轮流中出现的「播报稿」（speech 事件 / COMPONENT type=voice 的 data.text）：
   * 有值时这一轮只播它，标签外的正文不参与播报。
   */
  speechText?: string;
  /**
   * 本轮流中下发的「已切换好」音色值（voice_style 事件的 data.style）：
   * 不落 block、不占位，由 useChatSend 落存储并供后续 TTS 使用。
   */
  voiceStyle?: string;
  /**
   * 本轮下发的二维码回执（qrcode 事件）：不落 block，只把触发信号带进快照，
   * 由 useChatSend 走既有的跳二维码页逻辑。text = 气泡文案，content = 二维码编码内容。
   */
  qrcode?: { text?: string; content?: string };
  /**
   * 本轮下发的「异常全部加急」回执（emergency 事件）：不落 block，只把触发信号带进快照，
   * 由 useChatSend 走既有的批量加急逻辑。
   */
  emergency?: boolean;
  processSubtitle?: string | null;
  processStatus?: {
    phase: "thinking" | "succeeded" | "failed" | "stopped";
    title?: string;
    elapsedSeconds?: number;
  };
  receivedContent: boolean;
}

function completeBlocks(blocks: AiBlock[]) {
  return blocks.map(block => ({ ...block, complete: true }));
}

function upsertBlock(
  blocks: AiBlock[],
  id: string,
  type: AiBlockType,
  payload: Record<string, unknown>,
  complete?: boolean,
) {
  const index = blocks.findIndex(block => block.id === id);
  if (index < 0) return [...blocks, { id, type, payload, complete: Boolean(complete) }];

  const nextBlocks = [...blocks];
  nextBlocks[index] = {
    ...nextBlocks[index],
    payload: { ...nextBlocks[index].payload, ...payload },
    complete: complete ?? nextBlocks[index].complete,
  };
  return nextBlocks;
}

/**
 * 图片块的 upsert：命中已有块时把本次 items **合并**（去重），而不是像 upsertBlock 那样
 * 整体替换 payload——重放/合并的 image 事件可能带多张图，直接覆盖会丢掉流式阶段已有的图。
 * 未命中时按原样新建，位置落在数组末尾（与 upsertBlock 一致）。
 */
function upsertImageBlocks(
  blocks: AiBlock[],
  id: string,
  items: unknown[],
  _fallbackIndex: number,
): AiBlock[] {
  const index = blocks.findIndex(block => block.id === id);
  if (index < 0) {
    return [...blocks, { id, type: "image", payload: { items }, complete: true }];
  }

  const existing = blocks[index];
  const existingItems = Array.isArray(existing.payload.items) ? existing.payload.items : [];
  // 按 chunk_id 去重合并：已存在的 chunk_id 不再重复加入（重放会把图3-24、图3-25 都带来）
  const merged = [...existingItems];
  for (const item of items) {
    const chunkId = String((item as Record<string, unknown> | undefined)?.chunk_id || "").trim();
    // 只有带 chunk_id 的图才做去重；没有 chunk_id 时不能按空串误判为重复而丢图
    const already = chunkId && merged.some(
      it => String((it as Record<string, unknown> | undefined)?.chunk_id || "").trim() === chunkId,
    );
    if (!already) merged.push(item);
  }
  const nextBlocks = [...blocks];
  nextBlocks[index] = { ...existing, payload: { ...existing.payload, items: merged }, complete: true };
  return nextBlocks;
}

/**
 * 合并一段 answer 正文。
 *
 * 增量事件（delta）直接拼接；但同一条回答偶尔会被「整段重放」一次
 * （换了事件类型 / 换了通道，replace 标记却没带），拼上去正文就会变成两份。
 * 重放的识别方式：新内容以已有正文开头 —— 正常的 delta 不可能以整段已收内容开头。
 * 门槛放在 8 个字符，避免「你好」「好的」这类短前缀被误判成重放。
 */
function mergeAnswerContent(previous: string, chunk: string, replace: boolean) {
  if (replace) return chunk;
  const base = previous.trim();
  // 重放常常带一个前导换行（协议换行 / 段落分隔），先削掉再比
  if (base.length >= 8 && chunk.replace(/^\s+/, "").startsWith(base)) return chunk;
  return `${previous}${chunk}`;
}

function readThinkSteps(blocks: AiBlock[]): ThinkStep[] {
  const steps = blocks.find(block => block.id === "think-0")?.payload.steps;
  return Array.isArray(steps) ? steps as ThinkStep[] : [];
}

function stablePayloadId(prefix: string, values: unknown[], fallbackIndex: number) {
  const parts = values.map(value => String(value || "").trim()).filter(Boolean);
  return parts.length ? `${prefix}-${parts.join("-")}` : `${prefix}-${fallbackIndex}`;
}

/** 卡片载荷快照：用来判断「这张卡片是不是已经被收过了」 */
function payloadKey(payload: unknown) {
  try {
    return JSON.stringify(payload ?? null) || "";
  }
  catch {
    return String(payload);
  }
}

export function buildInitialBlocks(): AiBlock[] {
  return [];
}

const FINAL_REPLY_BLOCK_TYPES = new Set<AiBlockType>([
  "answer",
  "guide-lead",
  "guide-step",
  "guide-check",
  "guide-suggestion",
  "ask-slot",
  "multi-question",
  "attachment",
  "table",
  "chart",
  "gantt",
  "assistant-navigation",
  "image",
  "video",
  "voice",
]);

/**
 * 顶层 event 直接下发的富内容卡片类型。
 * `answer_layout` 只能从 `outputs.answer` 的标签快照重建正文顺序，新协议下这些卡片
 * 不再写进标签，重建后需要按 id / payload 比对补回，避免把顶层事件产出的卡片抹掉。
 */
const TOP_LEVEL_CARD_BLOCK_TYPES = new Set<AiBlockType>([
  "chart",
  "table",
  "gantt",
  "metric",
  "image",
  "video",
  "source",
  "suggestion",
  "guide-suggestion",
  "guide-step",
  "guide-check",
  "guide-lead",
  "ask-slot",
  "multi-question",
  "attachment",
  "assistant-navigation",
  "voice",
]);

function hasFinalReply(blocks: AiBlock[]) {
  return blocks.some(block => FINAL_REPLY_BLOCK_TYPES.has(block.type)
    && (block.type !== "answer" || Boolean(String(block.payload.content || "").trim())));
}

export function applyEventToBlocks(blocks: AiBlock[], event: ChatStreamEvent): StreamBlockUpdate {
  const update = reduceEventToBlocks(blocks, event);
  // 正式回复也可能由引导卡、表格等内容组成，收到可展示的回复后统一移除临时提示。
  if (update.receivedContent && blocks.some(block => block.type === "tips") && hasFinalReply(update.blocks)) {
    return { ...update, blocks: update.blocks.filter(block => block.type !== "tips"), processSubtitle: null };
  }
  return update;
}

function reduceEventToBlocks(
  blocks: AiBlock[],
  event: ChatStreamEvent,
): StreamBlockUpdate {
  const base = {
    blocks,
    conversationId: event.conversationId,
    messageId: event.messageId,
    taskId: event.taskId,
    receivedContent: false,
  };

  switch (event.event) {
    case "message_start":
      return base;
    case "status": {
      const { node, message } = event.data;
      if (!message) return base;
      return {
        ...base,
        processStatus: {
          // status.completed 只代表当前节点完成；整轮结束由 message_end 确认。
          phase: "thinking",
          title: node ? String(node) : undefined,
        },
      };
    }
    case "tips": {
      if (!event.text.trim() || hasFinalReply(blocks)) return base;
      /**
       * 提示固定占一个位置：后到的 TIPS **覆盖**当前这条，不再按条数新开块。
       *
       * 原来 id 取 `tips-${已有条数}`，后端在正文前连发几条「正在…」占位时，
       * 气泡里就是一行提示接一行提示地往外冒 —— 看着像文字还在流式输出（tips 本身是
       * 一次下发的完整短句，不该有这种增长过程）。覆盖之后始终只有一行，文案整句换掉。
       */
      const tipBlocks = blocks.filter(block => block.type === "tips");
      const tipId = tipBlocks[0]?.id || "tips-0";
      const nextBlocks = upsertBlock(blocks, tipId, "tips", { content: event.text }, true)
        // 旧快照里可能已经叠了多条占位：只留当前这条
        .filter(block => block.type !== "tips" || block.id === tipId);
      return {
        ...base,
        blocks: nextBlocks,
        receivedContent: true,
      };
    }
    case "message": {
      if (!event.answer) return base;
      if (!event.answer.trim() && blocks.some(block => block.type === "tips")) return base;
      const answerBlocks = blocks.filter(block => block.type === "answer");
      // 低端安卓 WebView 不支持 ES2022 的 Array.prototype.at
      const lastBlock = blocks[blocks.length - 1];
      /**
       * replace 只表示「这一段是完整正文，覆盖旧的」（Dify 的 message_replace /
       * Agent 收尾整段回包），不是「另起一段」。之前按 `!event.replace` 判断会新开
       * `answer-1`，于是流式正文和收尾整段同时存在 —— 气泡里同一条回复出现两份。
       *
       * 覆盖时从**第一段** answer 开始写：完整正文的第一段本来就该落在最前面的 answer 上，
       * 表格 / 图表之后的分段由后续分片自然接回末尾（见下面的清空逻辑）。
       */
      const answerId = event.replace
        ? (answerBlocks[0]?.id || "answer-0")
        : (lastBlock?.type === "answer" ? lastBlock.id : `answer-${answerBlocks.length}`);
      const answerIndex = blocks.findIndex(block => block.id === answerId);
      const previousContent = answerIndex < 0
        ? ""
        : String(blocks[answerIndex].payload.content || "");
      const content = mergeAnswerContent(previousContent, event.answer, Boolean(event.replace));
      let nextBlocks = upsertBlock(blocks, answerId, "answer", { content });
      if (event.replace) {
        /**
         * 整段正文替换要落回**第一段** answer：完整正文从第一段重新排起，后面表格 / 图表的
         * 位置才不会被推到最后。其余 answer 块里装的是已被覆盖的旧正文，先清空内容
         * （块保留占位），后续分片到达时自然写回末尾那一块。
         *
         * 之前写回「最后一个 answer 块」，等于把表格前的正文塞到表格之后：
         * 气泡里就成了「两段文字连在一起 + 表格在最下面」。
         */
        nextBlocks = nextBlocks.map(block => block.type === "answer" && block.id !== answerId
          ? { ...block, payload: { ...block.payload, content: "" } }
          : block);
      }
      return {
        ...base,
        blocks: nextBlocks,
        receivedContent: true,
      };
    }
    case "suggestion":
      return {
        ...base,
        blocks: upsertBlock(blocks, "suggestion-0", "suggestion", event.data),
      };
    case "ask_slot": {
      const slotName = String(event.data.slot_name || "").trim();
      const slotIndex = blocks.filter(block => block.type === "ask-slot").length;
      return {
        ...base,
        blocks: upsertBlock(blocks, stablePayloadId("ask-slot", [slotName], slotIndex), "ask-slot", event.data, true),
        receivedContent: true,
      };
    }
    case "multi_question": {
      const componentId = String(event.data.id || "").trim();
      if (!componentId) return base;
      const questionIndex = blocks.filter(block => block.type === "multi-question").length;
      return {
        ...base,
        blocks: upsertBlock(
          blocks,
          stablePayloadId("multi-question", [componentId], questionIndex),
          "multi-question",
          event.data,
          true,
        ),
        receivedContent: true,
      };
    }
    case "guide_step": {
      const steps = Array.isArray(event.data?.steps) ? event.data.steps : [];
      if (!steps.length) return base;
      const stepIndex = blocks.filter(block => block.type === "guide-step").length;
      const title = String(event.data?.title || "").trim();
      return {
        ...base,
        blocks: upsertBlock(blocks, stablePayloadId("guide-step", [title], stepIndex), "guide-step", event.data, true),
        receivedContent: true,
      };
    }
    case "guide_check": {
      const stepId = String(event.data?.step_id || "").trim();
      const checkIndex = blocks.filter(block => block.type === "guide-check").length;
      return {
        ...base,
        blocks: upsertBlock(blocks, stablePayloadId("guide-check", [stepId], checkIndex), "guide-check", event.data, true),
        receivedContent: true,
      };
    }
    case "guide_lead": {
      // 开场引导（COMPONENT scene=guide / type=lead）：正文 + 一轮单选，正文与选项都可能缺一项
      const text = String(event.data?.text || "").trim();
      const options = Array.isArray(event.data?.options) ? event.data.options : [];
      if (!text && !options.length) return base;
      const leadIndex = blocks.filter(block => block.type === "guide-lead").length;
      return {
        ...base,
        blocks: upsertBlock(blocks, stablePayloadId("guide-lead", [text], leadIndex), "guide-lead", event.data, true),
        receivedContent: true,
      };
    }
    case "voice": {
      // 老师傅导语文本（COMPONENT scene=guide / type=voice）：一句普通正文，渲染在回答顶部并参与播报。
      // 新手（分步骤）由消费侧按 operator_role 过滤，这里统一落 voice 块。
      const text = String(event.data?.text || "").trim();
      if (!text) return base;
      // 同一条回答只有一个导语，固定 voice-0：无论 agent_message / message / message_replace /
      // workflow_finished 重复解析多少次、messageId 是否变化、text 是否暂不完整，
      // 都 upsertBlock 覆盖同一块，不会累积出多个 voice 块（显示两次/三次的根因）。
      const voiceId = "voice-0";
      return {
        ...base,
        blocks: upsertBlock(blocks, voiceId, "voice", event.data, true),
        receivedContent: true,
      };
    }
    case "guide_suggestion": {
      const options = Array.isArray(event.data?.options) ? event.data.options : [];
      if (!options.length) return base;
      /**
       * 与表格 / 图表同理：同一张追问卡会被重复下发（流式正文里给过一次，
       * workflow_finished 的 outputs.answer 再回灌一次），不能每次新开一块。
       * 追问卡的 question 允许为空（协议只给 note / options），此时 id 无法按题目稳定，
       * 按「已有数量」递增就会把同一张卡拆成两块 —— 气泡里出现两份「可继续了解」。
       * 这里按整包内容去重：内容完全相同的卡写回原块，内容不同（新一轮追问）才新开。
       */
      const key = payloadKey(event.data);
      const duplicated = blocks.find(
        block => block.type === "guide-suggestion" && payloadKey(block.payload) === key,
      );
      const suggestionId = duplicated?.id
        || stablePayloadId(
          "guide-suggestion",
          [String(event.data?.question || "").trim()],
          blocks.filter(block => block.type === "guide-suggestion").length,
        );
      return {
        ...base,
        blocks: upsertBlock(blocks, suggestionId, "guide-suggestion", event.data, true),
        receivedContent: true,
      };
    }
    case "chart": {
      const chartData = event.data || {};
      const option = chartData.option;
      if (!option || typeof option !== "object") return base;
      const layout = chartData.layout && typeof chartData.layout === "object" ? chartData.layout : undefined;
      // 与表格同理：同一张图被重放时写回原来的块，别多画一张
      const key = payloadKey({ option, layout });
      const duplicated = blocks.find(block => block.type === "chart" && payloadKey(block.payload) === key);
      const chartId = duplicated?.id || `chart-${blocks.filter(block => block.type === "chart").length}`;
      return {
        ...base,
        blocks: upsertBlock(blocks, chartId, "chart", { option, layout }),
        receivedContent: true,
      };
    }
    case "answer_layout": {
      /**
       * workflow_finished 重放 outputs.answer 的整体重建（见 dify.ts 的 workflow_finished 分支）：
       * 流式正文已全部写进同一个 answer 块、协议卡片只能追加到末尾时，气泡会变成
       * 「先全部文本、后全部图片」。这里用携带的完整事件序列从空 blocks 重折叠一遍，
       * 产出按 outputs.answer 权威顺序图文交错的块序列后**整体替换**现有块：
       * - 重折叠走 applyEventToBlocks 的既有去重 / tips 移除逻辑，正文不会出现两份；
       * - answer-N 编号与流式正常场景一致，image / source / voice 的 id 本身按内容锚定，
       *   Vue 渲染 key 稳定，替换不会引起整卡重挂；
       * - 序列内嵌套的 assistant_scene / language_switch 指令原样上抛，由快照消费侧执行。
       */
      const sourceEvents = Array.isArray(event.data?.events)
        ? event.data.events as ChatStreamEvent[]
        : [];
      let rebuilt: AiBlock[] = buildInitialBlocks();
      let assistantScene: string | undefined;
      let languageSwitch: string | undefined;
      let speechText: string | undefined;
      for (const item of sourceEvents) {
        const update = applyEventToBlocks(rebuilt, item);
        if (update.assistantScene) assistantScene = update.assistantScene;
        if (update.languageSwitch) languageSwitch = update.languageSwitch;
        // 嵌套的 speech（voice 导语只在 outputs.answer 里出现时）要把播报稿带出重建，
        // 否则这一轮的快照丢了 speechText，导语只剩显示、不播报。
        // 多条导语按 streamConsumer 同一规则合稿（新稿以旧稿为前缀 → 覆盖，否则追加），
        // 只带最后一条会被外层「非前缀即追加」再拼一次，播报稿就多出一段。
        if (update.speechText) {
          speechText = speechText && !update.speechText.startsWith(speechText)
            ? speechText + update.speechText
            : update.speechText;
        }
        rebuilt = update.blocks;
      }
      // 重建序列没有任何可展示块（如 outputs.answer 只剩播报层）时保留原块，避免丢内容
      if (!rebuilt.length) return base;
      /**
       * 给重建出来的 answer 块打 `replayed` 标记：重放会把正文按 outputs.answer 的权威顺序
       * 重新分配（典型：流式时「正文含表格 + 表格块」被拆成「表格前正文 + 表格 + 表格后正文」），
       * 分出来的新块第一次挂载时 complete 已经为 true。渲染层据此不再从第一个字重打，
       * 否则上方正文会先整段消失、表格被顶上去，再逐字长回来把表格顶下去。
       * 只标 answer：其它块（表格 / 图表 / 追问卡）在后续去重里会用到 payloadKey，多一个键会让去重失配。
       */
      /**
       * 但**内容与流式期间一模一样**的块不打标：纯文本回答（没有图文重排）重放后正文往往
       * 逐字未变，这时打标会让 AnswerBlock 立刻关掉打字机，还没吐完的积压瞬间补全，
       * 表现就是「前半段逐字、后半段整段刷出」。只有内容真被重新分配过（拆分 / 覆盖）
       * 才需要挂载即完成，避免「文字先消失 → 表格上移 → 再逐字长回来」。
       * 旧块按 answer 出现顺序对齐（重放内外 id 都是 answer-N，顺序即编号）。
       */
      const previousAnswerContents = blocks
        .filter(block => block.type === "answer")
        .map(block => String(block.payload?.content || ""));
      let answerCursor = 0;
      const marked = rebuilt.map((block) => {
        if (block.type !== "answer") return block;
        const previousContent = previousAnswerContents[answerCursor];
        answerCursor += 1;
        if (previousContent !== undefined && previousContent === String(block.payload?.content || "")) {
          return block;
        }
        return { ...block, payload: { ...block.payload, replayed: true } };
      });
      // 顶层 event（image / video / echarts / source 等）没有写进 outputs.answer 标签，
      // 从空 blocks 重折叠时会被漏掉；重放序列里没有的卡片按原顺序补回，避免视频/图片消失。
      const rebuiltIds = new Set(marked.map(block => block.id));
      const rebuiltKeys = new Set(marked.map(block => payloadKey(block.payload)));
      const preservedCards = blocks.filter(block => TOP_LEVEL_CARD_BLOCK_TYPES.has(block.type)
        && !rebuiltIds.has(block.id)
        && !rebuiltKeys.has(payloadKey(block.payload)));
      return {
        ...base,
        blocks: preservedCards.length ? [...marked, ...preservedCards] : marked,
        receivedContent: true,
        ...(assistantScene ? { assistantScene } : {}),
        ...(languageSwitch ? { languageSwitch } : {}),
        ...(speechText ? { speechText } : {}),
      };
    }
    case "message_end":
      return {
        ...base,
        blocks: completeBlocks(blocks.filter(block => block.type !== "tips")),
        metadata: event.metadata,
        processSubtitle: null,
        processStatus: {
          phase: event.metadata.status === "failed"
            ? "failed"
            : event.metadata.status === "stopped"
              ? "stopped"
              : "succeeded",
          elapsedSeconds: Number.isFinite(Number(event.metadata.duration_ms))
            ? Number(event.metadata.duration_ms) / 1000
            : undefined,
        },
      };
    case "think": {
      const { node, message, phase, append } = event.data;
      if (!node || !message) return base;
      const previousSteps = readThinkSteps(blocks);
      const stepIndex = previousSteps.findIndex(item => item?.node === node);
      const steps = [...previousSteps];
      const previous = stepIndex < 0 ? undefined : steps[stepIndex];
      const step: ThinkStep = {
        node: String(node),
        message: append ? `${previous?.message || ""}${message}` : String(message),
        complete: phase === "completed",
      };
      if (stepIndex < 0) steps.push(step);
      else steps[stepIndex] = { ...previous, ...step };
      return {
        ...base,
        blocks: upsertBlock(blocks, "think-0", "think", { steps }),
        receivedContent: true,
      };
    }
    case "subtitle":
      return {
        ...base,
        processSubtitle: event.message,
      };
    case "table": {
      /**
       * 表格不能按「已有 table 块数量」生成 id：同一张表会被重放一次
       * （`<COMPONENT type="table">` 在正文里出现两遍，或者 workflow_finished 的
       * outputs.answer 把协议块再回灌一遍），每来一次就新开一块 —— 气泡里同一条回答
       * 出现两张一模一样的表，和之前正文重复是同一个成因。
       * 内容完全相同的表写回原来那一块，内容不同才新开。
       */
      const key = payloadKey(event.data);
      const duplicated = blocks.find(block => block.type === "table" && payloadKey(block.payload) === key);
      const tableId = duplicated?.id
        || `table-${blocks.filter(block => block.type === "table").length}`;
      return {
        ...base,
        blocks: upsertBlock(blocks, tableId, "table", event.data, true),
        receivedContent: true,
      };
    }
    case "gantt": {
      // 一张调度视图卡：同一 viewId（该视图「业务阶段 + 数据上下文」的唯一标识）重复下发时覆盖同一块，避免多张卡。
      // viewId 缺失时也必须稳定落在同一块（固定 gantt-0），不能按「已有 gantt 块数量」递增——
      // 否则同一视图在流式里被多次下发时会拆成多张卡，stage / rows 各散落一块，多轮里卡片数据串扰。
      const viewId = String(event.data?.viewId || "").trim();
      const ganttId = viewId ? `gantt-${viewId}` : "gantt-0";
      const ganttIndex = blocks.findIndex(block => block.id === ganttId);
      // gantt 是「整包快照」：每次下发都是该视图当前阶段的完整数据（viewType / card / rows / stage …），
      // 直接整包替换 payload，不做浅合并——浅合并会把「本次省略的字段」残留成上一阶段的数据，
      // 让卡片绑错业务阶段（例如执行中阶段还显示计划中的 rows）。
      const ganttBlock: AiBlock = { id: ganttId, type: "gantt", payload: event.data, complete: true };
      const nextBlocks = ganttIndex < 0
        ? [...blocks, ganttBlock]
        : blocks.map((block, index) => index === ganttIndex ? ganttBlock : block);
      return {
        ...base,
        blocks: nextBlocks,
        receivedContent: true,
      };
    }
    case "attachment": {
      const requirements = Array.isArray(event.data?.attachments) ? event.data.attachments : [];
      if (!requirements.length) return base;
      const componentId = String(event.data?.id || "").trim();
      const attachmentIndex = blocks.filter(block => block.type === "attachment").length;
      return {
        ...base,
        blocks: upsertBlock(
          blocks,
          stablePayloadId("attachment", componentId ? [componentId] : [], attachmentIndex),
          "attachment",
          event.data,
          true,
        ),
        receivedContent: true,
      };
    }
    case "assistant_navigation": {
      // 跳转确认（维修助理）：一条回复只保留一个确认块，重复下发时覆盖同一块。
      // SSE 顶层引用要映射进 payload（conversation_id → sessionId，message_id → conversationId），
      // 进入维修助理后靠这两个值轮询 summary；缺了它们回调存储会被整段跳过。
      const navigationPayload: Record<string, unknown> = {
        ...event.data,
        ...(event.conversationId ? { sessionId: event.conversationId } : {}),
        ...(event.messageId ? { conversationId: event.messageId } : {}),
      };
      return {
        ...base,
        blocks: upsertBlock(blocks, "assistant-navigation-0", "assistant-navigation", navigationPayload, true),
        receivedContent: true,
      };
    }
    case "assistant_scene": {
      // 直接切页的跳转指令（运营助手 / 作业指导 / 任务协同）：不落 block、不占位，
      // 只把目标带进快照，由 useChatSend 在整轮结束时切页，避免把 JSON / 空卡片留在气泡里。
      const target = String(event.data?.target || "").trim();
      if (!target) return base;
      return {
        ...base,
        assistantScene: target,
      };
    }
    case "language_switch": {
      /**
       * 语言切换指令：不落 block、不占位（同 assistant_scene），只把目标语言带进快照。
       * 落到气泡里就会多出一张空卡片 / 一段 JSON，正文那句「Sure, I've switched the interface…」
       * 才是给人看的。
       */
      const language = String(event.data?.language || "").trim().toLowerCase();
      if (!language) return base;
      return {
        ...base,
        languageSwitch: language,
      };
    }
    case "color_switch": {
      /**
       * 外观切换指令（顶层 `event=color_switch` 的 `data.mode = dark / light`）：
       * 与 language_switch 同一类「动作」，不落 block、不占位，只把目标外观带进快照。
       * 只认 dark / light，其它值（含 system）直接忽略，不当成一次切换。
       */
      const mode = String(event.data?.mode || "").trim().toLowerCase();
      if (mode !== "dark" && mode !== "light") return base;
      return {
        ...base,
        colorSwitch: mode,
      };
    }
    case "speech": {
      /**
       * 播报稿（`<COMPONENT>{"scene":"ask","type":"voice","data":{"text":"…"}}</COMPONENT>`）：
       * 与 language_switch 一样不落 block、不进正文，只把文本带进快照 ——
       * 这一轮的语音只念它，标签外的正文不参与播报（见 useChatSend 的 answer delta）。
       */
      const speechText = String(event.data?.text || "").trim();
      if (!speechText) return base;
      return {
        ...base,
        speechText,
        receivedContent: true,
      };
    }
    case "voice_style": {
      /**
       * 音色切换回执（顶层 event=voice_style 的 data.style）：与语言 / 外观切换同一类「动作」，
       * 不落 block、不进正文，只把值带进快照，由 useChatSend 落库并供 TTS 使用。
       */
      const style = String(event.data?.style || "").trim();
      if (!style) return base;
      return {
        ...base,
        voiceStyle: style,
      };
    }
    case "qrcode": {
      /**
       * 二维码回执（顶层 event=qrcode）：与播报稿 / 音色回执同一类「动作」，不落 block、不进正文，
       * 只把信号带进快照，由 useChatSend 触发原来靠 <QRCODE> 标签判断的跳页逻辑。
       */
      return {
        ...base,
        qrcode: {
          text: String(event.data?.text || "").trim(),
          content: String(event.data?.content || "").trim(),
        },
      };
    }
    case "emergency": {
      /**
       * 异常全部加急回执（顶层 event=emergency）：与播报稿 / 音色回执同一类「动作」，
       * 不落 block、不进正文，只把触发信号带进快照，由 useChatSend 走原来的批量加急逻辑。
       */
      return {
        ...base,
        emergency: true,
      };
    }
    case "image": {
      const items = Array.isArray(event.data?.items) ? event.data.items : [];
      const imageIndex = blocks.filter(block => block.type === "image").length;
      const isGrouped = items.some(item => Array.isArray((item as Record<string, unknown>)?.url));
      if (isGrouped) {
        // 分组媒体帧按到达位置展示，允许同一附件出现在不同段落。
        return { ...base, blocks: upsertBlock(blocks, `image-media-${imageIndex}`, "image", event.data, true), receivedContent: true };
      }
      const lastBlock = blocks[blocks.length - 1];
      if (lastBlock?.type === "image" && !lastBlock.id.startsWith("image-media-")) {
        return { ...base, blocks: upsertImageBlocks(blocks, lastBlock.id, items, imageIndex), receivedContent: true };
      }
      /**
       * 图片块的稳定 id 只按「首张图的 chunk_id」生成，而不是用全部 chunk_id 拼一串。
       *
       * 原因：流式阶段每张图是独立 image 事件（id=image-<图A>、image-<图B>）；而
       * workflow_finished 重放 outputs.answer 时，`extractSanvistEvents` 的相邻图片合并
       * 逻辑（dify.ts appendGuideEvent）会把相邻图片并成一个 image 事件（items 含多张）。
       * 若 id 用全部 chunk_id 拼接，合并后的 id（image-<图A>-<图B>）就与流式阶段各自独立的
       * id（image-<图A>）对不上，upsertBlock 找不到已有块、当成新块 append 到末尾——
       * 于是「参考来源（source）」之后又冒出一个重复的图片堆叠块。
       *
       * 这里只取首项 chunk_id 作 id 锚点，让重放/合并的 image 事件命中流式阶段已有的
       * 首图块；再在下方把本次 items 合并进去（去重），保持原块位置、不新增到 source 之后。
       */
      const firstChunkId = String((items[0] as Record<string, unknown> | undefined)?.chunk_id || "").trim();
      const baseImageId = stablePayloadId("image", firstChunkId ? [firstChunkId] : [], imageIndex);
      const imageId = blocks.some(block => block.id === baseImageId)
        ? `image-occurrence-${imageIndex}`
        : baseImageId;
      return {
        ...base,
        blocks: upsertImageBlocks(blocks, imageId, items, imageIndex),
        receivedContent: true,
      };
    }
    case "video": {
      const videoIndex = blocks.filter(block => block.type === "video").length;
      const videoId = Array.isArray(event.data?.items) ? `video-media-${videoIndex}` : stablePayloadId("video", [event.data?.chunk_id], videoIndex);
      return {
        ...base,
        blocks: upsertBlock(blocks, videoId, "video", event.data, true),
        receivedContent: true,
      };
    }
    case "source": {
      const sourceIndex = blocks.filter(block => block.type === "source").length;
      const evidence = Array.isArray(event.data?.evidence) ? event.data.evidence : [];
      const sourceId = stablePayloadId("source", evidence.map(item => (item as Record<string, unknown>)?.chunk_id), sourceIndex);
      return {
        ...base,
        blocks: upsertBlock(blocks, sourceId, "source", event.data, true),
        receivedContent: true,
      };
    }
    case "metric":
    case "tool_call":
      return base;
  }
}
