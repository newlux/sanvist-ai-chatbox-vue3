<script setup lang="ts">
import type { GuideCheckPayload, GuideStepSelectEvent } from "@/api/chat/types";
import { computed, onMounted, provide, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import iconCopy from "@/assets/img/icon-action-copy.svg";
import iconRadioOn from "@/assets/img/icon-action-radio-on.svg";
import iconShare from "@/assets/img/icon-action-share.svg";
import saniIcon from "@/assets/img/icon-sani.png";
import { i18n } from "@/i18n";
import { useSettingsStore } from "@/stores";
import { isEnglishChatText } from "@/utils/chat-text";
import { normalizeGuideUrl } from "@/utils/guide-content";
import { consumeStepTtsSwitch, consumeSummaryTts, requestStepTtsSwitch } from "@/utils/guide-step-tts";
import { stripOptionPrefix } from "@/utils/option-label";
import MarkdownRenderer from "../../markdown-renderer/index.vue";
import GuideImageBlock from "./GuideImageBlock.vue";
import GuideSourceBlock from "./GuideSourceBlock.vue";

/**
 * 核对任务与资料卡片（设计稿 2667:4520）。
 *
 * 独立白卡（白底 + #EFEFEF 边框 + 圆角 20 + 阴影 + 内边距 20），不套在回答气泡里，
 * 由消息列表在气泡下方单独渲染。
 * 结构：标题 + 右上角红色「步骤i/n」→ 步骤条（按步骤数切分，高亮当前步）→ 核对清单正文
 * → 参考来源（步骤卡回答气泡正文隐藏时，由消息列表注入同一条回答的 source 组件）→ 状态行
 * → 底部动作区（播报 / 复制 / 分享）。
 */
defineOptions({ name: "GuideCheckBlock" });

const props = defineProps({
  payload: { type: Object as () => GuideCheckPayload, required: true },
  /** 动作区是否展示：生成中 / 被中断的那一轮不展示（与气泡操作栏一致） */
  showActions: { type: Boolean, default: true },
  /** 这一轮是否支持语音播报：由消息的 ttsEnabled 决定，不支持时不画播报按钮 */
  ttsEnabled: { type: Boolean, default: false },
  ttsLoading: { type: Boolean, default: false },
  ttsPlaying: { type: Boolean, default: false },
  /**
   * 精简版（作业协同 / 作业指导页要的效果，和首页步骤卡对齐）：
   * 只留标题、步骤条、正文、参考图、确认问题与选项，
   * 不画底部动作区（复制/分享）、状态行和参考来源。
   */
  compact: { type: Boolean, default: false },
  /**
   * 深色：这张卡由消息列表在气泡外独立渲染，拿不到气泡 provide 的 ai-bubble-dark，
   * 需要外层显式传下来（与 GanttBlock 的 dark 同一套）。
   */
  dark: { type: Boolean, default: false },
  /** PC 车机版：用 px 覆盖字号 / 圆角 / 内边距（由消息列表在 pcLayout 时显式传） */
  pc: { type: Boolean, default: false },
  /**
   * PC 车机版完成态耗时（毫秒）：由消息列表从这条消息的 durationMs 传入，
   * 卡片顶部显示「√ 已完成 耗时 X 秒」。仅 PC 版有效，默认关。
   */
  durationMs: { type: Number, default: null },
});

/**
 * 卡片的动作全部上抛，由页面复用现成能力：
 * - select-step → 页面切步骤并打开底部白板；
 * - tts-click   → 页面 useChatTts / 实时 TTS（按消息下标）；
 * - copy-click  → 页面 useChatShare 的复制（带卡片自身文案，这条消息气泡正文是隐藏的）；
 * - share-click → 页面 useChatShare 把这张卡片截成海报（带的是卡片根节点，不是未渲染的正文）。
 */
const emit = defineEmits<{
  (e: "select-step", payload: GuideStepSelectEvent): void;
  /** 非「下一步」的选项：文案原样上抛，由页面当成下一轮提问发出去 */
  (e: "pick", text: string): void;
  /** 最后一步确认完：上抛给消息列表，进入「小结 + 推荐问题」完成态 */
  (e: "finish"): void;
  /** 这张卡真正挂到 DOM 上了：外层据此把它滚到对话区顶部（切步骤时卡会整块重挂载） */
  (e: "card-ready"): void;
  /** 播报：summary 模式带小结文本，普通模式不带（由消息列表按 step action 兜底） */
  (e: "tts-click", text?: string): void;
  (e: "copy-click", payload: { text: string }): void;
  (e: "share-click", payload: { element: HTMLElement | null }): void;
}>();

/**
 * 深色：这张卡独立于回答气泡渲染（见 ai-bubble-v2 的 STANDALONE_BLOCK_TYPES），
 * 拿不到气泡 provide 的 ai-bubble-dark，需要自己按 props.dark 提供，
 * MarkdownRenderer 才能排出深色正文（加粗 strong / 正文 p 的颜色跟随主题）。
 */
provide("ai-bubble-dark", computed(() => props.dark));
// PC 车机版：独立卡也 provide 下去，让卡内 MarkdownRenderer 走 px 正文（默认关）
provide("ai-bubble-pc", computed(() => props.pc));

/** 语音播报总开关（ai-chat-header 喇叭）只掐「自动播报」链路：关掉时自动续播不再出声，手动按钮照常 */
const settingsStore = useSettingsStore();
const { t, locale } = useI18n();

/** 卡片根节点：分享时整卡截图用（uni 的 view 在部分端会包一层组件实例） */
const rootRef = ref<HTMLElement | { $el?: HTMLElement } | null>(null);

const title = computed(() => String(props.payload?.title || "").trim() || "核对任务与资料");
/** 顶部标题行：优先用步骤卡带下来的 note（如「随车教练 — 司机上岗」），老数据退回 title */
const headerTitle = computed(() => String(props.payload?.note || "").trim() || title.value);
/** 这一小步的标题（加粗那一行），与顶部标题行分开 */
const stepTitle = computed(() => String(props.payload?.title || "").trim());
const showStepTitle = computed(() => Boolean(stepTitle.value) && stepTitle.value !== headerTitle.value);
const content = computed(() => String(props.payload?.content || ""));
/** 确认问题（「请确认当前步骤是否学会？」） */
const question = computed(() => String(props.payload?.confirmation_question || "").trim());
/**
 * 这一步的选项文案，序号按顺序补 A/B/C。
 * 文案自带的「A |」前缀要剥掉（后端有时会带），否则会显示成「A ｜ A | 已学会，下一步」。
 */
const options = computed(() => (Array.isArray(props.payload?.options) ? props.payload.options : [])
  .map(item => stripOptionPrefix(item))
  .filter(Boolean));
/** 这一步的参考图（steps[].images）：渲染在「参考来源」上方，交由 GuideImageBlock 展示（多图堆叠滑动 / 单图自适应） */
const images = computed(() => (Array.isArray(props.payload?.images) ? props.payload.images : [])
  .map(item => ({
    url: normalizeGuideUrl(String(item?.url || "")),
    caption: String(item?.caption || ""),
  }))
  .filter(item => item.url));
/** 参考来源：由消息列表从同一条回答的 source 组件注入，卡片内沿用「参考来源」样式展示 */
const sources = computed(() => (Array.isArray(props.payload?.sources) ? props.payload.sources : []));

const status = computed(() => String(props.payload?.status || "").trim());
/**
 * 全部步骤确认完后的步骤小结（payload.summary，由消息列表从 guide-step 的 step_summary 注入）。
 * 非空 = 完成态：确认区被替换成小结，卡片正文 / 图片 / 进度条保留在位。
 */
const summary = computed(() => String(props.payload?.summary || "").trim());
/** 小结标题（payload.summary_title，如「步骤小结」）：渲染在小结正文上方 */
const summaryTitle = computed(() => String(props.payload?.summary_title || "").trim());
const isSummaryMode = computed(() => Boolean(summary.value));

/**
 * PC 车机版完成态耗时（秒）：卡片顶部替代品牌署名，显示「√ 已完成 耗时 X 秒」。
 * 耗时数据来自这条回答消息的 durationMs（workflow_finished.elapsed_time，毫秒），
 * 仅 PC 版且已收尾（有耗时）时展示；没有耗时（生成中 / 历史消息）不占行。
 */
const doneSeconds = computed(() => {
  const fromMs = Number(props.durationMs);
  return Number.isFinite(fromMs) && fromMs > 0 ? Math.round(fromMs / 1000) : 0;
});
const showDoneStatus = computed(() => props.pc && doneSeconds.value > 0);
const doneStatusText = computed(() =>
  showDoneStatus.value
    ? `${t("process-status-succeeded")} ${t("process-duration", { seconds: doneSeconds.value })}`
    : ""
);
const stepIndex = computed(() => Math.max(0, Number(props.payload?.step_index) || 0));
const stepTotal = computed(() => Math.max(0, Number(props.payload?.step_total) || 0));
const showStep = computed(() => stepTotal.value > 0 && stepIndex.value > 0);
/** 「步骤 i/n」计数标签：界面英文或卡片正文英文时显示 Step i/n（见 isEnglishChatText） */
const stepCounterText = computed(() => {
  const index = stepIndex.value;
  const total = stepTotal.value;
  const english = String(locale.value || "").toLowerCase().startsWith("en")
    || isEnglishChatText([
      String(props.payload?.note || ""),
      String(props.payload?.title || ""),
      content.value,
      question.value,
    ]);
  return english
    ? i18n.global.t("guide-step-counter", { index, total }, { locale: "en_US" })
    : t("guide-step-counter", { index, total });
});
/**
 * 进度：轨道按步等分，只亮「当前这一步」，不累积已完成的步。
 * 只显示当前步是为了让「我在第几步」一眼可见（累积填充读起来像总进度条，
 * 视觉上会把已经走过的步也算成正在做的事）。
 */
const progressStyle = computed(() => {
  const total = stepTotal.value;
  if (!total) return {};
  const ratio = 100 / total;
  const offset = ratio * Math.max(stepIndex.value - 1, 0);
  // 段首尾各内缩 2rpx，相邻段之间留出缝隙，看得出是分段而不是一根整线
  return {
    width: `calc(${ratio}% - 4rpx)`,
    marginLeft: `calc(${offset}% + 2rpx)`,
  };
});

/** 选项序号：A / B / C… */
function optionLetter(index: number) {
  return String.fromCharCode(65 + index);
}

/** 点进度条某一段 → 切到该步（越界不响应）；切步同样要停旧语音、播新的一步 */
function onSelectStep(index: number) {
  // 完成态也能切回中间步查看：确认区整体不渲染，小结固定在卡底部
  if (index < 1 || index > stepTotal.value) return;
  if (index === stepIndex.value) return;
  // 完成态切回前面步骤：期望播报「该步正文 + 步骤小结」，把小结文本随翻页信号带上，
  // 新卡认领后拼进播报文本（普通步骤间切换没有小结，保持原来的 stepId 兜底）。
  requestStepTtsSwitch(index, summary.value);
  emit("select-step", { index, stepId: String(props.payload?.step_id || "") });
}

const isLast = computed(() => Boolean(props.payload?.is_last) || (stepTotal.value > 0 && stepIndex.value >= stepTotal.value));

/**
 * 选项点击：
 * - 第一项（「确认学会，下一步」）：没到最后一步就翻页（只切卡片，不发对话）；
 *   最后一步则上抛 finish，由消息列表切换到「小结 + 推荐问题」完成态；
 * - 其余项（「换个方式再讲解」/「我有其他问题」）：文案原样当下一轮提问发出去，
 *   与追问卡、开场引导卡的交互一致。
 */
function onOptionTap(index: number) {
  const label = options.value[index];
  if (!label) return;
  if (index === 0) {
    if (stepIndex.value > 0 && stepIndex.value < stepTotal.value) {
      // 确认翻页：新卡片挂载后播下一步（旧语音由页面停掉）；标记带目标步序，只被那一步认领
      requestStepTtsSwitch(stepIndex.value + 1);
      emit("select-step", { index: stepIndex.value + 1, stepId: String(props.payload?.step_id || "") });
      return;
    }
    if (isLast.value) {
      emit("finish");
      return;
    }
  }
  emit("pick", label);
}

/**
 * 翻页续播：点「确认，进入下一步」后本卡被卸载、下一步卡片重新挂载，
 * 挂载时若认领到「翻页」标记，就把这一步的播报点一下
 * （页面会先停旧语音，再按新的 step_id 取文本播放）。
 *
 * 认领到小结文本（完成态切回前面步骤）：期望念「该步正文 + 步骤小结」，
 * 在这里把当前步（标题 + 正文）与小结拼成完整文本直接上抛，
 * 页面 togglePlay 用 textOverride 念组合文本，不再只按 step_id 取该步正文。
 *
 * 不再要求「翻页前正在播」：一步念完后再点确认（playing 已被置回 false）时，
 * 旧判断会直接 return，表现为「确认后不播下一步」。
 */
onMounted(() => {
  // 先告诉外层「卡已经在了」，让它把视图滚到这张卡（切步骤时新卡是重新挂载的，
  // 页面在改 stepCardStepId 那一下 nextTick 滚，滚的还是上一张卡，所以必须等挂载后再说）
  emit("card-ready");
  const summaryText = consumeStepTtsSwitch(stepIndex.value);
  if (summaryText === null) return;
  if (!props.ttsEnabled) return;
  // 语音播报总开关关掉：切步的自动续播不播（手动点播报按钮走 onTtsTap，不受开关影响）
  if (!settingsStore.autoTtsEnabled) return;
  if (summaryText) {
    // 完成态切回步骤：步骤正文（标题 + 当前步正文）+ 小结一起念
    emit("tts-click", [title.value, content.value, summaryText].filter(Boolean).join("\n"));
    return;
  }
  emit("tts-click");
});

/**
 * 最后一步确认完、小结注入到这张卡后要自动念小结。
 * 不能放 onMounted：finish 只是同一张卡 payload 里多了 summary，block.id 不变，
 * v-for 会复用组件实例、不重挂载，onMounted 不会第二次触发——用 watcher 认领信号。
 */
watch(() => String(props.payload?.summary || ""), (value) => {
  if (!value || !props.ttsEnabled) return;
  if (!consumeSummaryTts()) return;
  // 语音播报总开关关掉：小结的自动播报也不响（手动点播报按钮照常）
  if (!settingsStore.autoTtsEnabled) return;
  emit("tts-click", value);
}, { flush: "post" });

/** 复制卡片自身文案：这条消息的气泡正文是隐藏的，用户看到的就是卡内的标题 + 正文（完成态再带上小结） */
const copyText = computed(() => [title.value, content.value, summary.value].filter(Boolean).join("\n"));

function onCopyTap() {
  emit("copy-click", { text: copyText.value });
}

/** 播报：完成态念「当前步（标题 + 正文）+ 步骤小结」，普通步骤不带文本、由页面按 step action 兜底 */
function onTtsTap() {
  if (!props.ttsEnabled) return;
  if (isSummaryMode.value) {
    // 与切回步骤的自动播报同口径：完成态下无论当前停在哪一步，都念「这一步正文 + 小结」
    emit("tts-click", [title.value, content.value, summary.value].filter(Boolean).join("\n"));
    return;
  }
  emit("tts-click");
}

/** 分享：把卡片根节点交给页面的 useChatShare 截图（动作区带 data-share-poster-ignore，不会进海报） */
function onShareTap() {
  emit("share-click", { element: resolveRootElement() });
}

/** 取卡片根 DOM：H5 下 view 直接就是元素，部分端会包一层组件实例（取 $el） */
function resolveRootElement(): HTMLElement | null {
  const node = rootRef.value;
  if (!node) return null;
  const hasDom = typeof HTMLElement !== "undefined";
  if (hasDom && node instanceof HTMLElement) return node;
  const inner = (node as { $el?: HTMLElement }).$el;
  return hasDom && inner instanceof HTMLElement ? inner : null;
}
</script>

<template>
  <view ref="rootRef" class="guide-check-block" :class="{ 'guide-check-block--dark': dark, 'guide-check-block--pc': pc }">
    <!-- PC 车机版完成态顶部状态行：√ 已完成 耗时 X 秒。
         取代原卡片左上角的品牌署名（sani logo + Neo + 播报按钮）；
         仅 PC 版且已收尾（有时耗数据）时展示，生成中 / 历史消息不占行 -->
    <view v-if="showDoneStatus" class="guide-check-block__done-status">
      <text class="guide-check-block__done-check"> √ </text>
      <text class="guide-check-block__done-text">
        {{ doneStatusText }}
      </text>
    </view>
    <!-- 非 PC 版（或未收尾）：保留原卡片左上角品牌署名（sani logo + Neo + 语音播报控制） -->
    <view v-else class="guide-check-block__brand">
      <image class="guide-check-block__brand-icon" :src="saniIcon" mode="aspectFit" />
      <text class="guide-check-block__brand-text">
        Neo
      </text>
      <!-- PC 车机版顶部品牌行不再挂播报按钮：统一沉到卡片底部免责声明行，与回答气泡同款 -->
      <view
        v-if="ttsEnabled && !pc"
        class="guide-check-block__action-btn guide-check-block__brand-tts"
        data-share-poster-ignore
        @tap.stop="onTtsTap"
      >
        <view v-if="ttsLoading" class="guide-check-block__tts-spinner" />
        <view v-else-if="ttsPlaying" class="guide-check-block__tts-wave">
          <view
            v-for="index in 4"
            :key="index"
            class="guide-check-block__tts-wave-bar"
            :class="`guide-check-block__tts-wave-bar--${index}`"
          />
        </view>
        <image v-else :src="iconRadioOn" mode="aspectFit" class="guide-check-block__action-icon" />
      </view>
    </view>

    <view class="guide-check-block__header">
      <text class="guide-check-block__title">
        {{ headerTitle }}
      </text>
      <text v-if="showStep" class="guide-check-block__step">
        {{ stepCounterText }}
      </text>
    </view>

    <!-- 进度：一根细线按步等分，只亮当前这一步（步骤1/4 → 第 1 段高亮），每段可点切步骤 -->
    <view v-if="showStep" class="guide-check-block__progress-wrap">
      <view class="guide-check-block__progress">
        <view class="guide-check-block__progress-fill" :style="progressStyle" />
      </view>
      <!-- 透明命中层：细线只有 4rpx，这里上下各撑开 24rpx 做可点区域 -->
      <view class="guide-check-block__progress-hits">
        <view
          v-for="index in stepTotal"
          :key="`hit-${index}`"
          class="guide-check-block__progress-hit"
          @tap.stop="onSelectStep(index)"
        />
      </view>
    </view>

    <!-- 这一小步的标题：设计稿里是加粗的一行，与顶部标题行分开 -->
    <text v-if="showStepTitle" class="guide-check-block__step-title">
      {{ stepTitle }}
    </text>

    <!-- 步骤正文（steps[].action，来自模型输出，可能带 ** 加粗等 markdown）：
         用 MarkdownRenderer 解析渲染，与回答气泡同一套 markdown 能力，
         深色由上面 provide 的 ai-bubble-dark 接管 -->
    <view v-if="content" class="guide-check-block__content">
      <MarkdownRenderer :content="content" />
    </view>

    <!-- 这一步的参考图：渲染在「参考来源」上方。
         复用 GuideImageBlock：多张图片用 swiper 左右滑动切换（堆叠显示），单图保持简单样式，
         图片名称 / 圆点指示 / 深色主题都由它自己接管 -->
    <GuideImageBlock
      v-if="images.length"
      class="guide-check-block__images"
      :payload="{ items: images }"
    />

    <!-- 确认问题 + 选项：作业指导一步做完之后的三个出口（下一步 / 换个方式 / 其他问题）。
         最后一步确认完会 emit finish，消息列表把步骤小结注入 payload.summary，
         完成态下确认区被小结替换（见下方 summary 区块）。 -->
    <template v-if="!isSummaryMode">
      <text v-if="question" class="guide-check-block__question">
        {{ question }}
      </text>
      <view v-if="options.length" class="guide-check-block__options">
        <view
          v-for="(label, index) in options"
          :key="label"
          class="guide-check-block__option"
          @tap.stop="onOptionTap(index)"
        >
          <text class="guide-check-block__option-letter">
            {{ optionLetter(index) }}
          </text>
          <view class="guide-check-block__option-divider" />
          <text class="guide-check-block__option-label">
            {{ label }}
          </text>
        </view>
      </view>
    </template>

    <!-- 全部步骤确认完后的步骤小结：替换确认区渲染在卡片底部，正文 / 图片保留在上方。
         标题行取 payload.summary_title（如「步骤小结」），正文来自 payload.summary（模型可能带
         ** 加粗等 markdown），与步骤正文同一套 MarkdownRenderer 解析，深色由上面 provide 的
         ai-bubble-dark 接管。 -->
    <view v-if="isSummaryMode" class="guide-check-block__summary">
      <text v-if="summaryTitle" class="guide-check-block__summary-title">
        {{ summaryTitle }}
      </text>
      <MarkdownRenderer :content="summary" />
    </view>

    <!-- 参考来源：与回答气泡里的参考资料同款（标题 + 条目）；精简版不展示 -->
    <GuideSourceBlock
      v-if="!compact && sources.length"
      class="guide-check-block__sources"
      :dark="dark"
      :payload="{ evidence: sources }"
    />

    <text v-if="!compact && status" class="guide-check-block__status">
      {{ status }}
    </text>

    <!-- 动作区：复制 / 分享，与回答气泡的操作栏同一套图标与观感；精简版整块不画。
         播报按钮已上移到卡片左上角的 Neo 后面（与气泡完成态一致）；
         data-share-poster-ignore 让分享截图时把这一行摘掉，海报里只有卡片内容 -->
    <view v-if="showActions && !compact" class="guide-check-block__actions" data-share-poster-ignore>
      <view class="guide-check-block__action-btn" @tap.stop="onCopyTap">
        <image :src="iconCopy" mode="aspectFit" class="guide-check-block__action-icon" />
      </view>
      <view class="guide-check-block__action-btn" @tap.stop="onShareTap">
        <image :src="iconShare" mode="aspectFit" class="guide-check-block__action-icon" />
      </view>
    </view>

    <!-- PC 车机版底部页脚行：最左侧语音播报按钮 + 右侧「内容由AI生成，请核实重要信息」，
         与回答气泡底部免责声明行（ai-bubble-v2__disclaimer-row）同款，补齐分步骤卡片底部缺的
         播放入口与免责声明。仅 PC 版展示（历史消息 / 完成态 / 生成中都保留这行），
         播放按钮仅在收尾可播报（showActions && ttsEnabled）时出现，生成中不占按钮位 -->
    <view v-if="pc" class="guide-check-block__disclaimer-row">
      <view
        v-if="showActions && ttsEnabled"
        class="guide-check-block__action-btn guide-check-block__disclaimer-tts"
        @tap.stop="onTtsTap"
      >
        <view v-if="ttsLoading" class="guide-check-block__tts-spinner" />
        <view v-else-if="ttsPlaying" class="guide-check-block__tts-wave">
          <view
            v-for="index in 4"
            :key="index"
            class="guide-check-block__tts-wave-bar"
            :class="`guide-check-block__tts-wave-bar--${index}`"
          />
        </view>
        <image v-else :src="iconRadioOn" mode="aspectFit" class="guide-check-block__action-icon" />
      </view>
      <text class="guide-check-block__disclaimer">
        {{ t("ai-content-disclaimer") }}
      </text>
    </view>
  </view>
</template>

<style lang="scss" scoped>
/* 这一步的参考图：宽高自适应（widthFix），与对话框里的参考图同一套观感 */
/* 这一步的参考图区：复用 GuideImageBlock（自带上边距由自身管理），这里只留上方间距 */
.guide-check-block__images {
  margin-top: 24rpx;
}

.guide-check-block__sources {
  margin-top: 24rpx;
}

/* 设计稿：这张卡不画白框，直接铺在对话背景上（与回答正文同一套字号 / 行距） */
.guide-check-block {
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: 100%;
}

/* PC 车机版完成态顶部状态行：√ 已完成 耗时 X 秒（取代品牌署名，见模板） */
.guide-check-block__done-status {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 20rpx;
}

.guide-check-block__done-check {
  flex-shrink: 0;
  color: #1a1a1a;
  font-size: 26rpx;
  line-height: 36rpx;
  letter-spacing: 2px;
  font-family: "Source Han Sans CN", sans-serif, "PingFang SC";
}

.guide-check-block__done-text {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: clip;
  color: #1a1a1a;
  font-size: 26rpx;
  line-height: 36rpx;
}

/* 左上角品牌署名：sani logo + Neo + 播报按钮（与气泡完成态同一套观感） */
.guide-check-block__brand {
  display: flex;
  align-items: center;
  margin-bottom: 20rpx;
}

.guide-check-block__brand-icon {
  flex-shrink: 0;
  width: 52rpx;
  height: 52rpx;
}

.guide-check-block__brand-text {
  margin-left: 12rpx;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 26rpx;
  font-weight: 500;
  line-height: 36rpx;
  color: #1a1a1a;
}

.guide-check-block__brand-tts {
  margin-left: 12rpx;
}

.guide-check-block__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.guide-check-block__title {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 30rpx;
  font-weight: 500;
  line-height: 42rpx;
  color: #1a1a1a;
}

.guide-check-block__step {
  flex-shrink: 0;
  margin-left: 16rpx;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 26rpx;
  font-weight: 400;
  line-height: 42rpx;
  color: #999999;
}

/* 进度：4rpx 实线轨道，按已完成步数连续填充（设计稿「步骤1/4」→ 填到 1/4，蓝色） */
.guide-check-block__progress-wrap {
  position: relative;
  width: 100%;
  margin-top: 16rpx;
}

.guide-check-block__progress {
  width: 100%;
  height: 4rpx;
  overflow: hidden;
  border-radius: 2rpx;
  background: #ededed;
}

.guide-check-block__progress-fill {
  height: 100%;
  border-radius: 2rpx;
  background: #0088ff;
  transition: margin-left 0.24s ease;
}

/* 进度条的透明命中层：视觉仍是 4rpx 细条，可点区域上下各扩 24rpx；每段等宽 = 一步 */
.guide-check-block__progress-hits {
  position: absolute;
  top: -24rpx;
  right: 0;
  bottom: -24rpx;
  left: 0;
  display: flex;
}

.guide-check-block__progress-hit {
  flex: 1 1 0;
  min-width: 0;
}

/* 这一小步的标题：加粗一行，压在讲解正文上方 */
.guide-check-block__step-title {
  display: block;
  margin-top: 28rpx;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 34rpx;
  font-weight: 600;
  line-height: 50rpx;
  color: #1a1a1a;
}

/* 步骤正文容器：只留外边距，文字排版交给 MarkdownRenderer */
.guide-check-block__content {
  display: block;
  margin-top: 16rpx;
  word-break: break-word;
  font-family: "PingFang SC", "Inter", sans-serif;
  color: #1a1a1a;
}

/*
 * markdown-renderer 通过 mp-html 把 tagStyle 写进行内样式，scoped 样式压不住；
 * 这里用 :deep + !important 对齐卡片原有正文排版（30rpx / 52rpx），
 * 覆盖 p / li / strong 的字号、行高、颜色，不破坏加粗等 markdown 语义。
 */
.guide-check-block__content :deep(p),
.guide-check-block__content :deep(li) {
  margin-bottom: 0 !important;
  color: #1a1a1a !important;
  font-size: 30rpx !important;
  font-weight: 400;
  line-height: 52rpx !important;
  word-break: break-word;
}
.guide-check-block__content :deep(strong) {
  color: #1a1a1a;
  font-weight: 600;
}

/* 步骤小结容器：只留边距与字色，文字排版交给 MarkdownRenderer。排版与步骤正文
   同款（30rpx / 52rpx），180rpx 顶部间距对齐原确认区位置。 */
.guide-check-block__summary {
  display: block;
  margin-top: 40rpx;
  word-break: break-word;
  font-family: "PingFang SC", "Inter", sans-serif;
  color: #1a1a1a;
}

/* 小结标题：加粗一行，压在小结正文上方 */
.guide-check-block__summary-title {
  display: block;
  margin-bottom: 16rpx;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 32rpx;
  font-weight: 600;
  line-height: 48rpx;
  color: #1a1a1a;
}

/*
 * markdown-renderer 通过 mp-html 把 tagStyle 写进行内样式，scoped 样式压不住；
 * 这里用 :deep + !important 对齐小结排版，与步骤正文 / GuideStepFinishBlock 的小结同款处理。
 */
.guide-check-block__summary :deep(p),
.guide-check-block__summary :deep(li) {
  margin-bottom: 0 !important;
  color: #1a1a1a !important;
  font-size: 30rpx !important;
  font-weight: 400;
  line-height: 52rpx !important;
  word-break: break-word;
}
.guide-check-block__summary :deep(strong) {
  color: #1a1a1a;
  font-weight: 600;
}

/* 确认问题：「请确认当前步骤是否学会？」 */
.guide-check-block__question {
  display: block;
  margin-top: 40rpx;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 30rpx;
  font-weight: 500;
  line-height: 48rpx;
  color: #1a1a1a;
}

/* 选项组：纵向排列、左对齐，胶囊按内容宽度收缩，不铺满整行 */
.guide-check-block__options {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  margin-top: 24rpx;
}

.guide-check-block__option {
  display: flex;
  align-items: center;
  box-sizing: border-box;
  max-width: 100%;
  padding: 18rpx 28rpx;
  border: 1px solid #e6e6e6;
  border-radius: 999rpx; /* 真胶囊：左右两端半圆，不再用 32rpx 的圆角矩形 */
  background: #ffffff;
}

/* 段间距用 margin 而不是 flex gap：低端安卓 WebView 的 flex gap 支持不稳 */
.guide-check-block__option + .guide-check-block__option {
  margin-top: 20rpx;
}

.guide-check-block__option:active {
  opacity: 0.7;
}

.guide-check-block__option-letter {
  flex-shrink: 0;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 28rpx;
  font-weight: 600;
  line-height: 40rpx;
  color: #1a1a1a;
}

/* 字母与文案之间的细分隔线（设计稿里的「A|」） */
.guide-check-block__option-divider {
  flex-shrink: 0;
  width: 1px;
  height: 26rpx;
  margin: 0 16rpx;
  background: #dcdcdc;
}

.guide-check-block__option-label {
  min-width: 0;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 28rpx;
  font-weight: 400;
  line-height: 40rpx;
  color: #1a1a1a;
  white-space: normal;
  word-break: break-word;
}

.guide-check-block__status {
  display: block;
  margin-top: 24rpx;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 26rpx;
  font-weight: 400;
  line-height: 40rpx;
  color: #9e9e9e;
}

/* 动作区：与回答气泡的操作栏同款（上方 1px 分隔线 + 图标间距 8px） */
.guide-check-block__actions {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 16rpx;
  margin-top: 24rpx;
  padding-top: 24rpx;
  border-top: 1px solid #e8e8e8;
}

.guide-check-block__action-btn {
  display: flex;
  width: 32rpx;
  height: 32rpx;
  align-items: center;
  justify-content: center;
}

.guide-check-block__action-icon {
  width: 32rpx;
  height: 32rpx;
}

.guide-check-block__tts-spinner {
  box-sizing: border-box;
  width: 24rpx;
  height: 24rpx;
  border: 3rpx solid rgba(136, 136, 136, 0.22);
  border-top-color: #888888;
  border-radius: 50%;
  animation: guide-check-tts-spin 0.8s linear infinite;
}

/* 播放中的语音图标：蓝色声波，四根条错峰起伏，视觉上从左往右推进 */
.guide-check-block__tts-wave {
  display: flex;
  width: 32rpx;
  height: 32rpx;
  align-items: center;
  justify-content: center;
  gap: 4rpx;
}

.guide-check-block__tts-wave-bar {
  width: 4rpx;
  height: 24rpx;
  border-radius: 4rpx;
  background: #1a6dff;
  transform-origin: center center;
  animation: guide-check-tts-wave 0.9s ease-in-out infinite;
}

.guide-check-block__tts-wave-bar--1 { animation-delay: 0s; }
.guide-check-block__tts-wave-bar--2 { animation-delay: 0.12s; }
.guide-check-block__tts-wave-bar--3 { animation-delay: 0.24s; }
.guide-check-block__tts-wave-bar--4 { animation-delay: 0.36s; }

@keyframes guide-check-tts-spin {
  to { transform: rotate(360deg); }
}

@keyframes guide-check-tts-wave {
  0%,
  100% {
    transform: scaleY(0.35);
    opacity: 0.6;
  }

  50% {
    transform: scaleY(1);
    opacity: 1;
  }
}

/* ===== 深色：与气泡内其它块同一套材质（正文 #E5E5E5、次要 45% 白、块底 6% 白） ===== */
.guide-check-block--dark {
  .guide-check-block__brand-text {
    color: #fff;
  }

  .guide-check-block__title {
    color: #fff;
  }

  .guide-check-block__step {
    color: rgba(255, 255, 255, 0.45);
  }

  /* 进度轨道：浅色底改成 12% 白；高亮段用更亮的蓝，深底上不至于糊成一团 */
  .guide-check-block__progress {
    background: rgba(255, 255, 255, 0.12);
  }

  .guide-check-block__progress-fill {
    background: #0088ff;
  }

  .guide-check-block__step-title,
  .guide-check-block__content,
  .guide-check-block__question {
    color: #fff;
  }

  /* 深色正文：步骤 action 走 MarkdownRenderer，浅色覆盖会压过 tagStyle 的深色，
     这里再按 6% 白块材质对齐（正文 / 加粗都用 #e5e5e5） */
  .guide-check-block__content :deep(p),
  .guide-check-block__content :deep(li),
  .guide-check-block__content :deep(strong) {
    color: #fff !important;
  }

  /* 深色小结：与步骤正文同一套材质处理 */
  .guide-check-block__summary {
    color: #fff;
  }

  .guide-check-block__summary-title {
    color: #fff;
  }

  .guide-check-block__summary :deep(p),
  .guide-check-block__summary :deep(li),
  .guide-check-block__summary :deep(strong) {
    color: #fff !important;
  }

  /* 胶囊描边与追问卡同一套：1px 内描边线性渐变 #5A5A5A → #F7F7F7 → #5A5A5A，
     border 留作占位（透明），渐变环用「渐变底 + mask 挖掉内容区」画 */
  .guide-check-block__option {
    position: relative;
    border-color: transparent;
    background: rgba(255, 255, 255, 0.06);
  }

  .guide-check-block__option::before {
    position: absolute;
    inset: 0;
    box-sizing: border-box;
    padding: 1px;
    border-radius: 999rpx; /* 与胶囊半圆端一致 */
    background: linear-gradient(135deg, #5a5a5a 0%, #f7f7f7 50%, #5a5a5a 100%);
    content: "";
    pointer-events: none;
    -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    -webkit-mask-composite: xor;
    mask-composite: exclude;
  }

  .guide-check-block__option-letter,
  .guide-check-block__option-label {
    color: #fff;
  }

  .guide-check-block__option-divider {
    background: rgba(255, 255, 255, 0.2);
  }

  .guide-check-block__status {
    color: rgba(255, 255, 255, 0.45);
  }

  .guide-check-block__actions {
    border-top-color: rgba(255, 255, 255, 0.12);
  }

  /* 复制的 svg 在深底上接近隐形，整体提亮一档（与 GuideSourceBlock 同做法） */
  .guide-check-block__action-icon {
    filter: brightness(1.7);
  }

  .guide-check-block__tts-spinner {
    border-color: rgba(255, 255, 255, 0.22);
    border-top-color: rgba(255, 255, 255, 0.72);
  }

  .guide-check-block__tts-wave-bar {
    background: #4c8dff;
  }
}

/* ===== PC 车机版：px 覆盖（设计稿 Ardot 747340735267872）===== */
.guide-check-block--pc {
  /* 完成态顶部状态行：28px 白 80%（与气泡完成态 / 免责声明同一档材质） */
  .guide-check-block__done-status {
    gap: 8px;
    margin-bottom: 20px;
  }
  .guide-check-block__done-check,
  .guide-check-block__done-text {
    color: rgba(255, 255, 255, 0.8);
    font-size: 28px;
    line-height: 34px;
  }
  .guide-check-block__brand-icon {
    width: 26px;
    height: 26px;
  }
  .guide-check-block__brand-text {
    font-size: 26px;
    line-height: 34px;
  }
  .guide-check-block__title {
    font-size: 30px;
    line-height: 40px;
  }
  .guide-check-block__step {
    font-size: 26px;
    line-height: 34px;
  }
  .guide-check-block__content :deep(p),
  .guide-check-block__content :deep(li) {
    font-size: 32px !important;
    line-height: 44px !important;
  }
  /* PC 版小结：基础 `:deep(p/li)` 的 30rpx !important 会压过 markdown 行内 32px，
     这里补回与正文同尺寸的 px 覆盖，避免小结在车机上显得格外小 */
  .guide-check-block__summary :deep(p),
  .guide-check-block__summary :deep(li) {
    font-size: 32px !important;
    line-height: 44px !important;
  }
  .guide-check-block__summary-title {
    font-size: 32px;
    line-height: 44px;
  }
  .guide-check-block__step-title {
    font-size: 30px;
    line-height: 40px;
  }
  .guide-check-block__question {
    font-size: 28px;
    line-height: 38px;
  }
  .guide-check-block__option {
    padding: 14px 24px;
    border-radius: 24px;
  }
  .guide-check-block__option-letter,
  .guide-check-block__option-label {
    font-size: 28px;
    line-height: 38px;
  }
  .guide-check-block__status {
    font-size: 24px;
    line-height: 32px;
  }

  /* PC 版底部页脚行：最左侧播报按钮 + 右侧免责声明，与回答气泡（ai-bubble-v2__disclaimer-row）同款 */
  .guide-check-block__disclaimer-row {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
  }
  .guide-check-block__disclaimer-tts {
    width: 28px;
    height: 28px;
    flex: 0 0 28px;
  }
  .guide-check-block__disclaimer-tts .guide-check-block__action-icon {
    width: 28px;
    height: 28px;
  }
  .guide-check-block__disclaimer-tts .guide-check-block__tts-spinner {
    width: 24px;
    height: 24px;
    border-width: 3px;
  }
  .guide-check-block__disclaimer-tts .guide-check-block__tts-wave {
    width: 28px;
    height: 28px;
    gap: 3px;
  }
  .guide-check-block__disclaimer-tts .guide-check-block__tts-wave .guide-check-block__tts-wave-bar {
    width: 3px;
    height: 20px;
  }
  .guide-check-block__disclaimer {
    flex: 1;
    min-width: 0;
    color: rgba(255, 255, 255, 0.8);
    font-size: 28px;
    line-height: 34px;
    text-align: right;
    font-style: italic;
    font-family: Inter;
    font-weight: 400;
    text-decoration-line: none;
  }
}
</style>
