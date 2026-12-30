<script setup lang="ts">
import type { AskSlotOption, AskSlotPayload, AskSlotSubmitPayload, AskStepAnswer } from "@/api/chat/types";
import { computed, inject, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { stripOptionPrefix } from "@/utils/option-label";

/**
 * 追问卡（scene=ask / type=slot）。
 *
 * 两种形态：
 * 1. 选择题（如「请选择要查询的项目（可多选）」）：
 *    直接内联排在回答正文下方 —— 问题行 + 选项胶囊 + 可选输入框及确认按钮，不弹底部抽屉。
 *    顶层 ask 纯选项点中即发；带 input 时先作答，再通过「确认提交」发送。
 *    其他输入填完按键盘「发送」提交。选项不回显 default_value，不会一进来就有项被选中。
 * 2. 多步骤表单（作业协同，payload 带 slots / input_type）：气泡里排不下分页与输入框，仍交由页面弹抽屉。
 */
const props = defineProps({
  payload: {
    type: Object as () => AskSlotPayload,
    required: true,
  },
  /** 生成中：置灰不可点，避免一轮里连点重复提问 */
  disabled: {
    type: Boolean,
    default: false,
  },
});

const emit = defineEmits<{
  open: [slot: AskSlotPayload];
  pick: [payload: { slot: AskSlotPayload; option: AskSlotOption }];
  /** 多选确认提交：与底部抽屉 submit 同一份 payload，页面据此拼提问 */
  submit: [payload: AskSlotSubmitPayload];
}>();

const { t } = useI18n();

/** 深色：跟随 AI 气泡主题（与 GuideSuggestionBlock / TableBlock 同一套取法） */
const darkContainer = inject("ai-bubble-dark", computed(() => false));
const isDark = computed(() => Boolean(darkContainer?.value));

/**
 * 选项：文案先剥掉后端可能自带的「A |」序号。
 * 这里拼的是「字母 + 竖线 + 文案」，服务端再塞一个序号就会变成「A ｜ A | 老板」，
 * 用户选中后发出去的提问也会带着这个前缀，所以显示与回发统一用剥过的文案。
 */
const options = computed(() => (props.payload.options || []).map(option => ({
  ...option,
  label: stripOptionPrefix(option.label),
})));

/**
 * 多问题卡：整组 slots 直接在气泡里渲染（PDF 里的「问题 1/4」裸卡片），
 * 不再弹底部抽屉。含填空题的作业协同表单暂时仍走抽屉。
 */
const stepSlots = computed<AskSlotPayload[]>(() =>
  Array.isArray(props.payload.slots) ? props.payload.slots : [],
);
const isInlineStepCard = computed(() =>
  stepSlots.value.length > 0 && stepSlots.value.every(slot => slot.input_type !== "text"),
);
/**
 * 选择题才内联；多问题卡也内联，多选不再单独弹底部白板。
 */
const inline = computed(
  () =>
    isInlineStepCard.value
    || (options.value.length > 0 && (!props.payload.input_type || props.payload.input_type === "choice")),
);

const isMultiple = computed(() => props.payload.selection === "multiple");

/** 问题行：优先 title，退化成 original_query（服务端两种都会带） */
const title = computed(() => String(props.payload.title || props.payload.original_query || "").trim());

/** 补充说明：排在问题行下面（可为空；初始化开场白这类文案会带一句身份差异说明） */
const description = computed(() => String(props.payload.description || "").trim());

function optionKey(option: AskSlotOption) {
  return String(option.value);
}

/** 选项序号：A / B / C…（与身份选择那组胶囊同一套写法） */
function optionLetter(index: number) {
  return String.fromCharCode(65 + index);
}

/** 「其他输入」填的内容 */
const remark = ref("");
const remarkEditing = ref(false);
/** 已经提交过：锁住卡片，避免重复发同一问 */
const submitted = ref(false);
/** 单题的待确认选项：多选时再点一次已选项即可取消 */
const inlineSelected = ref<string[]>([]);
const hasInlineSelection = computed(() => inlineSelected.value.length > 0);

const hasRemark = computed(() => Boolean(remark.value.trim()));
const otherInputPlaceholder = computed(
  () => String(props.payload.placeholder || props.payload.other_text || props.payload.other_placeholder || "").trim()
    || t("slot-other-input"),
);
/**
 * 作业协同场景（解析层透传的 scene：task / test）：老协议只允许在选项里作答，不给「其他输入」入口。
 * 与底部抽屉（AiSlotDrawer 的 scene 判定）同一套口径，两边不会一个有一个没有。
 * 其它场景（ai问问 / 作业指导 / 老协议没带 scene）保持原行为。
 */
const isTaskScene = computed(() => {
  const scene = String(props.payload?.scene || "").trim().toLowerCase();
  return scene === "task" || scene === "test";
});
/**
 * 顶层 event=ask 下发 data.input 时，单独渲染一个整行输入框（见模板 .ask-slot__input-box）；
 * 老协议的「其他输入」仍走选项里的胶囊展开，两者互斥避免重复。
 */
const isAskEvent = computed(() => Boolean(props.payload.ask_event));
const hasInput = computed(() => Boolean(props.payload.has_input));
const showInlineSubmit = computed(() => hasInput.value && !submitted.value);
const canInlineSubmit = computed(() =>
  !props.disabled && !submitted.value && (hasInlineSelection.value || hasRemark.value),
);
/** 单选时自定义输入和选项互斥，多选时允许补充文本。 */
const askInputValue = computed({
  get: () => remark.value,
  set: (value: string) => {
    if (props.disabled || submitted.value) return;
    remark.value = value;
    if (!isMultiple.value && value.trim()) inlineSelected.value = [];
  },
});
/** 老协议的「其他输入」胶囊：顶层 event=ask 只认 data.input，不带 input 就完全不给输入入口 */
const showOtherInput = computed(
  () => !hasInput.value && !isAskEvent.value && isMultiple.value && !isTaskScene.value,
);
/** event=ask 输入框占位只取 data.input.placeholder，为空就不显示，不套老协议的兜底文案 */
const askInputPlaceholder = computed(() => String(props.payload.placeholder || "").trim());

/**
 * 作业指导的多问题卡（`scene=guide`）：PDF 里步骤行是「左侧标签 …… n/m」，
 * 没有左右箭头，也没有确认按钮；末题单选后直接回发整组答案。
 * 通用多问 / 任务协同 mock 仍保留箭头与末题确认按钮。
 */
const isGuideStepCard = computed(() => {
  const scene = String(props.payload?.scene || "").trim().toLowerCase();
  return scene === "guide";
});

/**
 * 多问题卡（PDF 里的「问题 2/4」裸卡片）状态。
 * 选中态按 slot_name 存，切题不丢；作业指导末题单选即提交，其余场景由末题确认按钮提交。
 */
const stepIndex = ref(0);
const stepSelections = ref<Record<string, string[]>>({});
const currentStepSlot = computed(() => stepSlots.value[stepIndex.value] || null);
const isMultiStep = computed(() => stepSlots.value.length > 1);
const isLastStep = computed(() => stepIndex.value === stepSlots.value.length - 1);
const currentStepTitle = computed(() => String(currentStepSlot.value?.title || "").trim());
const currentStepOptions = computed(() => (currentStepSlot.value?.options || []).map(option => ({
  ...option,
  label: stripOptionPrefix(option.label),
})));
const currentStepIsMultiple = computed(() => currentStepSlot.value?.selection === "multiple");
const currentStepSelectedKeys = computed(() => {
  const name = String(currentStepSlot.value?.slot_name || "");
  return stepSelections.value[name] || [];
});
const stepMinSelect = computed(() => {
  const slot = currentStepSlot.value;
  if (!slot || slot.required === false) return 0;
  return Math.max(1, Number(slot.min_select) || 1);
});
const canAdvanceStep = computed(() => currentStepSelectedKeys.value.length >= stepMinSelect.value);
/** 提交按钮只跟「有没有选中」挂钩；min_select 留给提交时校验提示 */
const hasStepSelection = computed(() => currentStepSelectedKeys.value.length > 0);
/** 作业指导末题单选：PDF 里没有确认按钮，选中即提交 */
const isGuideAutoSubmit = computed(
  () => isGuideStepCard.value && isMultiStep.value && isLastStep.value && !currentStepIsMultiple.value,
);
/** 单题多选选中后出现按钮；多问题卡只在最后一题出现；作业指导末题单选例外 */
const showStepSubmit = computed(
  () => !isGuideAutoSubmit.value && hasStepSelection.value && (!isMultiStep.value || isLastStep.value),
);
const stepLabel = computed(() => String(stepSlots.value[0]?.description || "问题").trim() || "问题");
const stepCountLabel = computed(() => `${stepIndex.value + 1}/${stepSlots.value.length}`);
const stepProgressLabel = computed(() => `${stepLabel.value} ${stepCountLabel.value}`);
const stepProgressStyle = computed(() => ({
  width: `${((stepIndex.value + 1) / Math.max(1, stepSlots.value.length)) * 100}%`,
}));

let stepAdvanceTimer: ReturnType<typeof setTimeout> | null = null;

function clearStepAdvanceTimer() {
  if (!stepAdvanceTimer) return;
  clearTimeout(stepAdvanceTimer);
  stepAdvanceTimer = null;
}

onBeforeUnmount(clearStepAdvanceTimer);

function stepOptionKey(option: AskSlotOption) {
  return String(option.value);
}

function isStepOptionSelected(option: AskSlotOption) {
  return currentStepSelectedKeys.value.includes(stepOptionKey(option));
}

function onStepOptionTap(option: AskSlotOption) {
  const slot = currentStepSlot.value;
  if (!slot || props.disabled || submitted.value) return;
  const key = stepOptionKey(option);

  if (currentStepIsMultiple.value) {
    const next = isStepOptionSelected(option)
      ? currentStepSelectedKeys.value.filter(item => item !== key)
      : [...currentStepSelectedKeys.value, key];
    stepSelections.value = { ...stepSelections.value, [slot.slot_name]: next };
    return;
  }

  clearStepAdvanceTimer();
  stepSelections.value = { ...stepSelections.value, [slot.slot_name]: [key] };
  // 作业指导末题没有确认按钮，选中态亮一下就把整组答案发出去
  if (isGuideAutoSubmit.value) {
    stepAdvanceTimer = setTimeout(() => {
      stepAdvanceTimer = null;
      submitStep();
    }, 180);
    return;
  }
  // 多问题卡的中间单选：选中态亮一下就进下一题；最后一题留给确认按钮
  if (isMultiStep.value && !isLastStep.value) {
    stepAdvanceTimer = setTimeout(() => {
      stepAdvanceTimer = null;
      if (!submitted.value && stepIndex.value < stepSlots.value.length - 1) stepIndex.value += 1;
    }, 180);
  }
}

function previousStep() {
  clearStepAdvanceTimer();
  if (stepIndex.value > 0) stepIndex.value -= 1;
}

function nextStep() {
  clearStepAdvanceTimer();
  if (!canAdvanceStep.value || isLastStep.value) return;
  stepIndex.value += 1;
}

/** 多问题卡的答案：严格按题目顺序输出，多选内部用「，」拼接 */
function buildStepAnswers(): AskStepAnswer[] {
  return stepSlots.value
    .map((slot) => {
      const chosen = stepSelections.value[String(slot.slot_name)] || [];
      const labels = slot.options
        .filter(option => chosen.includes(stepOptionKey(option)))
        .map(option => stripOptionPrefix(option.label || option.value));
      return { question: String(slot.title || "").trim(), answer: labels.join("，") };
    })
    .filter(item => item.answer);
}

function collectStepSelectedOptions(): AskSlotOption[] {
  return stepSlots.value.reduce<AskSlotOption[]>((all, slot) => {
    const chosen = stepSelections.value[String(slot.slot_name)] || [];
    return all.concat(slot.options.filter(option => chosen.includes(stepOptionKey(option))));
  }, []);
}

function submitStep() {
  if (props.disabled || submitted.value || !hasStepSelection.value) return;
  clearStepAdvanceTimer();
  const invalidIndex = stepSlots.value.findIndex((slot) => {
    const minimum = slot.required === false ? 0 : Math.max(1, Number(slot.min_select) || 1);
    return (stepSelections.value[String(slot.slot_name)] || []).length < minimum;
  });
  if (invalidIndex >= 0) {
    stepIndex.value = invalidIndex;
    uni.showToast({ title: t("slot-complete-selection"), icon: "none" });
    return;
  }
  const answers = buildStepAnswers();
  if (!answers.length) return;
  submitted.value = true;
  emit("submit", {
    slot: currentStepSlot.value || props.payload,
    selectedOptions: collectStepSelectedOptions(),
    answers,
  });
}

onMounted(() => {
  // 非内联形态保持原行为：auto_open 时把 payload 抛给页面开抽屉
  if (!inline.value && props.payload.auto_open) emit("open", props.payload);
});

/**
 * 顶层 ask 纯选项直接发送；带输入框时等待确认。
 * 老协议保持单选直发、多选累加勾选。
 * 不回显 `default_value`，避免一进来第一项就像被选过。
 */
function onOptionTap(option: AskSlotOption) {
  if (props.disabled || submitted.value) return;
  if (!hasInput.value && (isAskEvent.value || !isMultiple.value)) {
    emit("pick", { slot: props.payload, option });
    return;
  }
  const key = optionKey(option);
  if (!isMultiple.value) {
    inlineSelected.value = [key];
    remark.value = "";
    return;
  }
  inlineSelected.value = inlineSelected.value.includes(key)
    ? inlineSelected.value.filter(item => item !== key)
    : [...inlineSelected.value, key];
}

function isInlineOptionSelected(option: AskSlotOption) {
  return inlineSelected.value.includes(optionKey(option));
}

/** 单题确认：选择项或自定义文本统一走 submit。 */
function submitInlineSelection() {
  if (!canInlineSubmit.value) return;
  if (!hasInput.value && (!isMultiple.value || !hasInlineSelection.value)) return;
  const selected = options.value.filter(option => inlineSelected.value.includes(optionKey(option)));
  if (hasInput.value) {
    submitted.value = true;
    remarkEditing.value = false;
    emit("submit", {
      slot: props.payload,
      selectedOptions: selected,
      remark: remark.value.trim(),
    });
    return;
  }
  const labels = selected.map(option => stripOptionPrefix(option.label || option.value));
  const remarkText = stripOptionPrefix(remark.value.trim());
  const answer = [...labels, remarkText].filter(Boolean).join("，");
  if (!answer) return;
  submitted.value = true;
  remarkEditing.value = false;
  emit("submit", {
    slot: props.payload,
    selectedOptions: selected,
    answers: [{ question: title.value, answer }],
  });
}

function openRemarkInput() {
  if (props.disabled || submitted.value) return;
  remarkEditing.value = true;
}

function closeRemarkInput() {
  remarkEditing.value = false;
}

/** 「其他输入」：单选填完按「发送」即提交；多选作为补充项走勾选确认 */
function submitRemark() {
  const text = remark.value.trim();
  if (!text || props.disabled || submitted.value) return;
  if (hasInput.value || isMultiple.value) {
    submitInlineSelection();
    return;
  }
  submitted.value = true;
  remarkEditing.value = false;
  emit("submit", { slot: props.payload, selectedOptions: [], remark: text });
}
</script>

<template>
  <!-- 多问题卡：PDF 里的裸布局，不在底部弹白板 -->
  <view v-if="isInlineStepCard" class="ask-step" :class="{ 'ask-step--dark': isDark }">
    <view
      v-if="isMultiStep"
      class="ask-step__nav"
      :class="{ 'ask-step__nav--guide': isGuideStepCard }"
    >
      <template v-if="isGuideStepCard">
        <text class="ask-step__guide-label">
          {{ stepLabel }}
        </text>
        <text class="ask-step__progress-label">
          {{ stepCountLabel }}
        </text>
      </template>
      <template v-else>
        <view
          class="ask-step__arrow ask-step__arrow--prev"
          :class="{ 'ask-step__arrow--disabled': stepIndex === 0 }"
          @tap.stop="previousStep"
        >
          <text class="ask-step__arrow-line ask-step__arrow-line--prev" />
        </view>
        <text class="ask-step__progress-label">
          {{ stepProgressLabel }}
        </text>
        <view
          class="ask-step__arrow ask-step__arrow--next"
          :class="{ 'ask-step__arrow--disabled': isLastStep }"
          @tap.stop="nextStep"
        >
          <text class="ask-step__arrow-line ask-step__arrow-line--next" />
        </view>
      </template>
    </view>
    <view v-if="isMultiStep" class="ask-step__bar">
      <view class="ask-step__bar-fill" :style="stepProgressStyle" />
    </view>

    <text class="ask-step__title">
      {{ currentStepTitle }}
    </text>

    <view class="ask-step__options">
      <view
        v-for="(option, index) in currentStepOptions"
        :key="stepOptionKey(option)"
        class="ask-step__option"
        :class="{ 'ask-step__option--selected': isStepOptionSelected(option) }"
        @tap.stop="onStepOptionTap(option)"
      >
        <text class="ask-step__option-letter">
          {{ optionLetter(index) }}
        </text>
        <view class="ask-step__option-divider" />
        <text class="ask-step__option-text">
          {{ option.label }}
        </text>
      </view>
    </view>

    <view
      v-if="showStepSubmit"
      class="ask-step__submit"
      @tap.stop="submitStep"
    >
      {{ t("slot-confirm-submit") }}
    </view>
  </view>

  <view v-else-if="inline" class="ask-slot" :class="{ 'ask-slot--dark': isDark }">
    <text v-if="title" class="ask-slot__title">
      {{ title }}
    </text>
    <text v-if="description" class="ask-slot__description">
      {{ description }}
    </text>
    <view class="ask-slot__options">
      <view
        v-for="(option, index) in options"
        :key="optionKey(option)"
        class="ask-slot__option"
        :class="{
          'ask-slot__option--selected': isInlineOptionSelected(option),
          'ask-slot__option--disabled': props.disabled || submitted,
        }"
        @tap.stop="onOptionTap(option)"
      >
        <!-- 与身份选择那组胶囊保持一致：A｜选项文案 -->
        <text class="ask-slot__option-letter">
          {{ optionLetter(index) }}
        </text>
        <view class="ask-slot__option-divider" />
        <text class="ask-slot__option-text">
          {{ option.label }}
        </text>
      </view>

      <!-- 老协议的多选「其他输入」：点胶囊展开，填完按键盘「发送」提交 -->
      <view
        v-if="showOtherInput"
        class="ask-slot__option ask-slot__option--remark"
        :class="{ 'ask-slot__option--disabled': props.disabled || submitted }"
        @tap.stop="openRemarkInput"
      >
        <textarea
          v-if="remarkEditing"
          v-model="remark"
          class="ask-slot__remark-input"
          :focus="remarkEditing"
          confirm-type="send"
          :placeholder="otherInputPlaceholder"
          placeholder-class="ask-slot__remark-placeholder"
          :maxlength="200"
          :auto-height="true"
          @confirm="submitRemark"
          @blur="closeRemarkInput"
        />
        <text
          v-else
          class="ask-slot__option-text"
          :class="hasRemark ? 'ask-slot__remark-filled' : 'ask-slot__remark-placeholder-text'"
        >
          {{ hasRemark ? remark : otherInputPlaceholder }}
        </text>
      </view>
    </view>

    <!-- 顶层 event=ask 的 input：输入或选择后统一确认提交 -->
    <view
      v-if="hasInput"
      class="ask-slot__input-box"
      :class="{ 'ask-slot__input-box--disabled': props.disabled || submitted }"
    >
      <textarea
        v-model="askInputValue"
        class="ask-slot__input"
        :disabled="props.disabled || submitted"
        confirm-type="send"
        :placeholder="askInputPlaceholder"
        placeholder-class="ask-slot__input-placeholder"
        :maxlength="200"
        :auto-height="true"
        @confirm="submitRemark"
      />
    </view>
    <view
      v-if="showInlineSubmit"
      class="ask-slot__submit"
      :class="{ 'ask-slot__submit--disabled': !canInlineSubmit }"
      @tap.stop="submitInlineSelection"
    >
      {{ t("slot-confirm-submit") }}
    </view>
  </view>
</template>

<style scoped>
/* ===== 多问题卡（PDF 里的裸卡片）=====
   无白底浮层：步骤行 / 进度条 / 问题 / 胶囊选项直接排在 AI 气泡正文下面。
   通用多问顶部是左右箭头 + 「问题 x/n」；作业指导是「标签 …… n/m」，两种都带进度条。 */
.ask-step {
  display: flex;
  flex-direction: column;
  width: 100%;
  margin-top: 32rpx;
}

.ask-step__nav {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 44rpx;
}

/* 作业指导：只有左标签和右计数，没有箭头 */
.ask-step__nav--guide {
  height: 40rpx;
}

.ask-step__arrow {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 44rpx;
  height: 44rpx;
}

.ask-step__arrow--disabled {
  opacity: 0.35;
  pointer-events: none;
}

.ask-step__arrow-line {
  display: block;
  width: 18rpx;
  height: 18rpx;
}

.ask-step__arrow-line--prev {
  margin-left: 4rpx;
  border-bottom: 1px solid #8f8f8f;
  border-left: 1px solid #8f8f8f;
  transform: rotate(45deg);
}

.ask-step__arrow-line--next {
  margin-right: 4rpx;
  border-top: 1px solid #8f8f8f;
  border-right: 1px solid #8f8f8f;
  transform: rotate(45deg);
}

.ask-step__progress-label {
  font-size: 28rpx;
  line-height: 40rpx;
  color: #333333;
}

.ask-step__guide-label {
  font-size: 28rpx;
  font-weight: 400;
  line-height: 40rpx;
  color: #0d0d0d;
}

.ask-step__nav--guide .ask-step__progress-label {
  color: #666666;
}

.ask-step__bar {
  height: 4rpx;
  margin: 8rpx 0 24rpx;
  border-radius: 999rpx;
  background: #e5e5e5;
  overflow: hidden;
}

.ask-step__bar-fill {
  height: 100%;
  border-radius: 999rpx;
  background: #0088ff;
  transition: width 0.18s ease;
}

.ask-step__title {
  font-size: 28rpx;
  font-weight: 500;
  line-height: 40rpx;
  color: #0d0d0d;
}

.ask-step__options {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 12rpx;
  margin-top: 24rpx;
}

.ask-step__option {
  display: flex;
  align-items: center;
  box-sizing: border-box;
  height: 76rpx;
  max-width: 100%;
  padding: 0 40rpx;
  border: 1px solid #d9d9d9;
  border-radius: 999rpx;
  background: #ffffff;
}

.ask-step__option:active,
.ask-step__submit:active {
  opacity: 0.7;
}

.ask-step__option--selected {
  border-color: #0088ff;
}

.ask-step__option-letter {
  flex-shrink: 0;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 28rpx;
  font-weight: 600;
  line-height: 40rpx;
  color: #0d0d0d;
}

.ask-step__option-divider {
  flex-shrink: 0;
  width: 1px;
  height: 26rpx;
  margin: 0 16rpx;
  background: #dcdcdc;
}

.ask-step__option-text {
  min-width: 0;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 28rpx;
  line-height: 40rpx;
  color: #0d0d0d;
  white-space: nowrap;
}

.ask-step__submit,
.ask-slot__submit {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  align-self: flex-start;
  /* 94 × 38px 设计稿：1px = 2rpx，border 保持 1px */
  width: 188rpx;
  height: 76rpx;
  margin-top: 24rpx;
  padding: 16rpx 36rpx;
  gap: 20rpx;
  border: 1px solid #0088ff;
  border-radius: 40rpx;
  background: #ffffff;
  color: #0088ff;
  font-size: 28rpx;
  line-height: 40rpx;
  opacity: 1;
}

/* 单题卡父级已有 16rpx 列间距，补 8rpx 后与多问题卡的 24rpx 一致 */
.ask-slot__submit {
  margin-top: 8rpx;
}

.ask-slot__submit--disabled {
  opacity: 0.4;
  pointer-events: none;
}

.ask-slot__submit:active {
  opacity: 0.7;
}

.ask-step--dark {
  .ask-step__title,
  .ask-step__guide-label,
  .ask-step__progress-label,
  .ask-step__option-letter,
  .ask-step__option-text {
    color: #e5e5e5;
  }

  .ask-step__nav--guide .ask-step__progress-label {
    color: #9a9a9a;
  }

  .ask-step__bar {
    background: rgba(255, 255, 255, 0.16);
  }

  .ask-step__bar-fill {
    border-color: #66b2ff;
    background: #66b2ff;
  }

  .ask-step__option {
    border-color: rgba(255, 255, 255, 0.28);
    background: rgba(255, 255, 255, 0.06);
  }

  /* 必须放在普通选项之后：同为 0-2-0 优先级，后写的选中态才能覆盖灰边 */
  .ask-step__option--selected {
    border-color: #0088ff;
    background: rgba(255, 255, 255, 0.06);
  }

  .ask-step__option-divider {
    background: rgba(255, 255, 255, 0.2);
  }

  .ask-step__submit {
    border-color: #66b2ff;
    background: transparent;
    color: #66b2ff;
  }
}

/* ===== 追问卡（内联形态）=====
   问题行 14px / Medium；选项与「身份选择」那组胶囊（GuideSuggestionBlock）同一套材质：
   白底 + 1px #E6E6E6 描边 + 全圆角胶囊（999rpx），左侧 A｜文案，纵向排列、左对齐、间距 10px。
   单选 / 多选用同一套胶囊，不再有整行铺满的变体 */
.ask-slot {
  display: flex;
  flex-direction: column;
  gap: 16rpx; /* 8px：问题行与选项组 */
  width: 100%;
  /* 与 answer-group 内部的 32rpx 行距对齐：
     卡片固定追加在回答最底部，前面如果收在图表 / 表格上（那两块自身没有下外边距），
     不留这一档就会直接贴上坐标轴标签或表格最后一行 */
  margin-top: 32rpx;
}

.ask-slot__title {
  font-size: 28rpx; /* 14px */
  font-weight: 500;
  line-height: 40rpx; /* 20px */
  color: #0d0d0d;
}

/* 补充说明：紧跟问题行（负外边距抵掉卡片 8px 的列间距），比标题浅一档、字号小一号 */
.ask-slot__description {
  margin-top: -8rpx;
  font-size: 24rpx; /* 12px */
  line-height: 34rpx; /* 17px */
  color: #8e8e8e;
}

.ask-slot__options {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 20rpx; /* 10px：选项之间 */
}

.ask-slot__option {
  display: flex;
  align-items: center;
  box-sizing: border-box;
  max-width: 100%;
  padding: 18rpx 28rpx;
  border: 1px solid #e6e6e6;
  border-radius: 999rpx; /* 真胶囊：左右两端半圆，不再用 32rpx 的圆角矩形 */
  background: #ffffff;
}

/* 按下反馈与 GuideSuggestionBlock 一致 */
.ask-slot__option:active {
  opacity: 0.7;
}

/* 多选勾选态：与多问题卡一致，蓝边白底 */
.ask-slot__option--selected {
  border-color: #0088ff;
}

/* 序号：A / B / C… 与 GuideSuggestionBlock 逐项对齐 */
.ask-slot__option-letter {
  flex-shrink: 0;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 28rpx; /* 14px */
  font-weight: 600;
  line-height: 40rpx;
  color: #1a1a1a;
}

/* 字母与文案之间的细分隔线（设计稿里的「A｜」） */
.ask-slot__option-divider {
  flex-shrink: 0;
  width: 1px;
  height: 26rpx;
  margin: 0 16rpx;
  background: #dcdcdc;
}

.ask-slot__option-text {
  min-width: 0;
  white-space: normal;
  word-break: break-word;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 28rpx; /* 14px */
  font-weight: 400;
  line-height: 40rpx; /* 20px */
  color: #1a1a1a;
}

/**
 * 生成中 / 已提交：只锁点击，不再整体压暗。
 *
 * 内联卡片是在流式回答里冒出来的，出现的那一刻 `loading` 还是 true，
 * 压暗后要先灰一截、等本轮回答结束才变回白底，看着像「先灰后白」的过渡动画。
 * 按钮就该一出现就是最终配色，所以这里只保留 pointer-events: none。
 */
.ask-slot__option--disabled {
  pointer-events: none;
}

/* 其他输入：未填写为灰字占位，填了用正文色 */
.ask-slot__remark-placeholder-text {
  color: #666666;
}

.ask-slot__remark-filled {
  color: #0d0d0d;
}

.ask-slot__remark-input {
  flex: 1 1 auto;
  width: 100%;
  min-height: 40rpx;
  color: #000000;
  font-size: 28rpx; /* 14px */
  line-height: 40rpx;
}

.ask-slot__remark-placeholder {
  color: #666666;
  font-size: 28rpx; /* 14px */
}

/* 顶层 event=ask 的 input：必须整行独立宽度；塞进内容自适应的选项胶囊会塌成空框 */
.ask-slot__input-box {
  display: flex;
  align-items: center;
  box-sizing: border-box;
  width: 100%;
  min-height: 76rpx;
  padding: 16rpx 28rpx;
  border: 1px solid #e6e6e6;
  border-radius: 32rpx;
  background: #ffffff;
}

.ask-slot__input {
  flex: 1 1 auto;
  width: 100%;
  min-height: 40rpx;
  color: #0d0d0d;
  font-size: 28rpx; /* 14px */
  line-height: 40rpx;
}

.ask-slot__input-placeholder {
  color: #8e8e8e;
  font-size: 28rpx; /* 14px */
}

.ask-slot__input-box--disabled {
  pointer-events: none;
}

/* ===== 深色：与身份选择胶囊（GuideSuggestionBlock）同一套材质 ===== */
.ask-slot--dark {
  .ask-slot__title {
    color: #e5e5e5;
  }

  .ask-slot__description {
    color: #9a9a9a;
  }

  /* 描边走 1px 内描边线性渐变 #5A5A5A → #F7F7F7 → #5A5A5A：
     原生 border 只能单色，这里把 border 留作占位（透明），再用「渐变底 + mask 挖掉内容区」画 1px 环 */
  .ask-slot__option {
    position: relative;
    border-color: transparent;
    background: rgba(255, 255, 255, 0.06);
  }

  .ask-slot__option::before {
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

  .ask-slot__option-letter,
  .ask-slot__option-text {
    color: #e5e5e5;
  }

  .ask-slot__option-divider {
    background: rgba(255, 255, 255, 0.2);
  }

  .ask-slot__option--selected {
    border-color: #66b2ff;
  }

  .ask-slot__option--selected::before {
    background: #66b2ff;
  }

  .ask-slot__submit {
    border-color: #66b2ff;
    background: transparent;
    color: #66b2ff;
  }

  /* 「其他输入」：占位走 45% 白，已填写走正文色 */
  .ask-slot__remark-placeholder-text {
    color: rgba(255, 255, 255, 0.45);
  }

  .ask-slot__remark-filled,
  .ask-slot__remark-input {
    color: #e5e5e5;
  }

  .ask-slot__remark-placeholder {
    color: rgba(255, 255, 255, 0.45);
  }

  .ask-slot__input-box {
    border-color: rgba(255, 255, 255, 0.2);
    background: rgba(255, 255, 255, 0.06);
  }

  .ask-slot__input {
    color: #e5e5e5;
  }

  .ask-slot__input-placeholder {
    color: rgba(255, 255, 255, 0.45);
  }
}
</style>
