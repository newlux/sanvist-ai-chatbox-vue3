<script setup lang="ts">
import type {
  ChatInteraction,
  InteractionOption,
  MultiQuestionPayload,
  MultiQuestionStep,
  MultiQuestionSubmitPayload,
} from "@/api/chat/types";
import { computed, inject, nextTick, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { stripOptionPrefix } from "@/utils/option-label";

/**
 * 多问卡片（scene=task / type=multi_question）。
 *
 * data.steps 按数组顺序逐题展示：选项题（single / multiple + allowEmpty）或内联输入题，
 * 也可能两者同时存在。用户可翻页填写整张卡片，确认提交时把已作答的题目统一生成
 * interaction 数组（每道题一项，单题卡片也是数组）：
 * - 选项 -> action=select，selectedOptions / selectedOptionTexts / selectedOptionValues 三组等长数组；
 * - 输入框 -> action=submit，payload.answerText；
 * - target 同时带 componentId（data.id）与 stepId（当前问题 id）。
 * 同时根据选项文案 / 输入内容拼出 query 交给页面发送。
 * 提交前按接口文档 3.4 校验：单选最多一项、多选提交全部所选项、
 * 仅 allowEmpty=true 允许空选择（三组数组均为 []）、文本必须非空。
 */
defineOptions({ name: "MultiQuestionBlock" });

const props = defineProps({
  payload: {
    type: Object as () => MultiQuestionPayload,
    required: true,
  },
  /** 生成中 / 不可操作 */
  disabled: {
    type: Boolean,
    default: false,
  },
});

const emit = defineEmits<{
  submit: [payload: MultiQuestionSubmitPayload];
}>();

const { t } = useI18n();

/** 深色：跟随 AI 气泡主题（与 AskSlotBlock 同一套取法） */
const darkContainer = inject("ai-bubble-dark", computed(() => false));
const isDark = computed(() => Boolean(darkContainer?.value));

const steps = computed<MultiQuestionStep[]>(() =>
  Array.isArray(props.payload?.steps) ? props.payload.steps : [],
);

const stepIndex = ref(0);
watch(steps, (list) => {
  if (stepIndex.value > list.length - 1) stepIndex.value = Math.max(0, list.length - 1);
});

const currentStep = computed<MultiQuestionStep | null>(() => steps.value[stepIndex.value] || null);
const isMultiStep = computed(() => steps.value.length > 1);
const isFirstStep = computed(() => stepIndex.value <= 0);
const isLastStep = computed(() => stepIndex.value >= steps.value.length - 1);

const progressStyle = computed(() => ({
  width: `${((stepIndex.value + 1) / Math.max(1, steps.value.length)) * 100}%`,
}));

/** 按问题 id 保存选择 / 输入 / 本次操作方式，翻页不丢 */
const selections = ref<Record<string, string[]>>({});
const answers = ref<Record<string, string>>({});
const modes = ref<Record<string, "select" | "submit">>({});
/** 整张卡已提交：锁住所有操作，避免重复回传 */
const submitted = ref(false);
/** 选项与输入框同题时：默认收起为「+ 自定义输入」胶囊，点击后展开输入框 */
const customInputOpen = ref<Record<string, boolean>>({});
const inputFocused = ref(false);
const inputRef = ref<any>(null);

const currentOptions = computed<InteractionOption[]>(() => currentStep.value?.options || []);
const currentSelectedKeys = computed<string[]>(() => {
  const step = currentStep.value;
  return step ? selections.value[step.id] || [] : [];
});
const isLocked = computed(() => Boolean(props.disabled) || submitted.value);
const inputPlaceholder = computed(() => String(currentStep.value?.input?.placeholder || "").trim()
  || t("input-placeholder"));
/** 选项与输入框同在时，输入框默认折叠成胶囊；已输入过内容或用户点击后保持展开 */
const isCustomInputOpen = computed(() => {
  const step = currentStep.value;
  if (!step?.input) return false;
  if (!currentOptions.value.length) return true;
  return Boolean(customInputOpen.value[step.id] || String(answers.value[step.id] || "").trim());
});
const showCustomInputTrigger = computed(() => Boolean(currentStep.value?.input)
  && currentOptions.value.length > 0
  && !isCustomInputOpen.value);

/** 当前题输入框内容（可写 computed：写入时同时把操作方式切到 submit） */
const inputValue = computed<string>({
  get: () => {
    const step = currentStep.value;
    return step ? answers.value[step.id] || "" : "";
  },
  set: (value: string) => {
    const step = currentStep.value;
    if (!step || isLocked.value) return;
    const next = String(value ?? "");
    answers.value = { ...answers.value, [step.id]: next };
    if (next.trim()) {
      // 单选：输入内容与选项互斥，开始输入时清掉已选选项
      if (step.selectionMode === "single" && (selections.value[step.id] || []).length) {
        selections.value = { ...selections.value, [step.id]: [] };
      }
      modes.value = { ...modes.value, [step.id]: "submit" };
    }
  },
});

function optionKey(option: InteractionOption) {
  return String(option.value);
}

function optionLetter(index: number) {
  return String.fromCharCode(65 + index);
}

function isOptionSelected(option: InteractionOption) {
  return currentSelectedKeys.value.includes(optionKey(option));
}

function selectedOptionsOf(step: MultiQuestionStep): InteractionOption[] {
  const keys = selections.value[step.id] || [];
  if (!keys.length) return [];
  // 按 options 原始顺序取回原始对象；disabled 的选项不可选择
  return step.options.filter(option => !option.disabled && keys.includes(optionKey(option)));
}

function answerTextOf(step: MultiQuestionStep) {
  return String(answers.value[step.id] || "").trim();
}

function onOptionTap(option: InteractionOption) {
  const step = currentStep.value;
  if (!step || isLocked.value || option.disabled) return;
  const key = optionKey(option);
  const selected = selections.value[step.id] || [];
  if (step.selectionMode === "multiple") {
    const next = selected.includes(key)
      ? selected.filter(item => item !== key)
      : [...selected, key];
    selections.value = { ...selections.value, [step.id]: next };
    modes.value = { ...modes.value, [step.id]: "select" };
    return;
  }
  // 单选：选项之间以及选项与输入框都互斥
  if (selected.includes(key)) {
    // allowEmpty=true 时允许再点一次取消；否则保持选中
    if (step.allowEmpty) selections.value = { ...selections.value, [step.id]: [] };
  } else {
    selections.value = { ...selections.value, [step.id]: [key] };
  }
  if (String(answers.value[step.id] || "").trim() || customInputOpen.value[step.id]) {
    answers.value = { ...answers.value, [step.id]: "" };
    customInputOpen.value = { ...customInputOpen.value, [step.id]: false };
    inputFocused.value = false;
    blurInput();
  }
  modes.value = { ...modes.value, [step.id]: "select" };
}

function hasStepAnswer(step: MultiQuestionStep) {
  return selectedOptionsOf(step).length > 0 || Boolean(step.input && answerTextOf(step));
}

/** 必答题：未作答且（选项不允许留空 或 输入框必填）视为缺失 */
function isStepRequired(step: MultiQuestionStep) {
  if (hasStepAnswer(step)) return false;
  const selectionRequired = step.options.length > 0 && !step.allowEmpty;
  const inputRequired = Boolean(step.input?.required);
  return selectionRequired || inputRequired;
}

/** 该题是否需要回传：已作答，或对 allowEmpty 题目明确做过选择操作（含取消为空） */
function shouldSendStep(step: MultiQuestionStep) {
  if (hasStepAnswer(step)) return true;
  return shouldSendEmptySelection(step);
}

function shouldSendEmptySelection(step: MultiQuestionStep) {
  return modes.value[step.id] === 'select' && step.options.length > 0 && step.allowEmpty;
}

const missingStepIndex = computed(() => steps.value.findIndex(step => isStepRequired(step)));
const canSubmit = computed(() => !isLocked.value
  && steps.value.length > 0
  && missingStepIndex.value < 0
  && steps.value.some(shouldSendStep));

function previousStep() {
  if (isFirstStep.value) return;
  inputFocused.value = false;
  blurInput();
  stepIndex.value -= 1;
}

/** 顶部箭头切换题目，提交时再统一校验必答题 */
function nextStep() {
  if (isLastStep.value) return;
  inputFocused.value = false;
  blurInput();
  stepIndex.value += 1;
}

function openCustomInput() {
  const step = currentStep.value;
  if (!step?.input || isLocked.value) return;
  // 单选：打开自定义输入即视为放弃选项，清掉已选和 select 操作方式
  if (step.selectionMode === "single" && (selections.value[step.id] || []).length) {
    selections.value = { ...selections.value, [step.id]: [] };
    const nextModes = { ...modes.value };
    delete nextModes[step.id];
    modes.value = nextModes;
  }
  customInputOpen.value = { ...customInputOpen.value, [step.id]: true };
  void nextTick(() => {
    inputFocused.value = true;
  });
}

function clearInput() {
  const step = currentStep.value;
  if (!step || isLocked.value) return;
  inputValue.value = '';
  if (!currentOptions.value.length) return;
  customInputOpen.value = { ...customInputOpen.value, [step.id]: false };
  inputFocused.value = false;
  blurInput();
}

function blurInput() {
  const value = inputRef.value;
  const el = value?.$el || value;
  const target = el?.querySelector?.("textarea, input") || el;
  if (target && typeof target.blur === "function") target.blur();
  if (typeof document !== "undefined") {
    const active = document.activeElement as HTMLElement | null;
    if (active && (active.tagName === "TEXTAREA" || active.tagName === "INPUT")) active.blur();
  }
  try {
    uni.hideKeyboard();
  }
  catch {}
}

function onInputFocus() {
  inputFocused.value = true;
}

function onInputBlur() {
  inputFocused.value = false;
}

function buildSelectInteraction(step: MultiQuestionStep, componentId: string, selected: InteractionOption[]) {
  const selectedOptions = selected.map(option => ({ ...option }));
  const item: ChatInteraction = {
    target: { componentId, stepId: step.id },
    action: "select",
    payload: {
      selectedOptions,
      selectedOptionTexts: selectedOptions.map(option => option.label),
      selectedOptionValues: selectedOptions.map(option => option.value),
    },
    source: "user",
  };
  const text = selected.length
    ? selected.map(option => stripOptionPrefix(option.label) || option.value).join('、')
    : t("multi-question-empty-answer");
  return { item, text };
}

function buildSubmitInteraction(step: MultiQuestionStep, componentId: string, answerText: string) {
  const item: ChatInteraction = {
    target: { componentId, stepId: step.id },
    action: "submit",
    payload: { answerText },
    source: "user",
  };
  return { item, text: answerText };
}

function submitCurrentStep() {
  if (isLocked.value) return;
  const step = currentStep.value;
  if (!step) return;
  const componentId = String(props.payload?.id || "").trim();
  if (!componentId || !step.id) return;

  // 有必答题没作答：跳到第一道缺失题并提示
  if (missingStepIndex.value >= 0) {
    stepIndex.value = missingStepIndex.value;
    uni.showToast({ title: t("slot-complete-selection"), icon: "none" });
    return;
  }

  const interactions: ChatInteraction[] = [];
  const displayTexts: string[] = [];
  steps.value.forEach((item) => {
    const selected = selectedOptionsOf(item);
    const answerText = item.input ? answerTextOf(item) : '';
    if (selected.length || (!answerText && shouldSendEmptySelection(item))) {
      const built = buildSelectInteraction(item, componentId, selected);
      interactions.push(built.item);
      displayTexts.push(answerText ? `${built.text}、${answerText}` : built.text);
    } else if (answerText) {
      const built = buildSubmitInteraction(item, componentId, answerText);
      interactions.push(built.item);
      displayTexts.push(built.text);
    }
  });

  if (!interactions.length) {
    uni.showToast({ title: t("slot-complete-selection"), icon: "none" });
    return;
  }

  if (inputFocused.value) {
    inputFocused.value = false;
    blurInput();
  }
  submitted.value = true;
  emit("submit", {
    componentId,
    interaction: interactions,
    displayText: displayTexts.join("，"),
  });
}
</script>

<template>
  <view v-if="steps.length && currentStep" class="mq-card" :class="{ 'mq-card--dark': isDark }">
    <view v-if="isMultiStep" class="mq-card__nav">
      <view
        class="mq-card__arrow"
        :class="{ 'mq-card__arrow--disabled': isFirstStep }"
        @tap.stop="previousStep"
      >
        <text class="mq-card__arrow-line mq-card__arrow-line--prev" />
      </view>
      <text class="mq-card__progress">
        {{ t("multi-question-step-progress", { current: stepIndex + 1, total: steps.length }) }}
      </text>
      <view
        class="mq-card__arrow"
        :class="{ 'mq-card__arrow--disabled': isLastStep }"
        @tap.stop="nextStep"
      >
        <text class="mq-card__arrow-line mq-card__arrow-line--next" />
      </view>
    </view>
    <view v-if="isMultiStep" class="mq-card__bar">
      <view class="mq-card__bar-fill" :style="progressStyle" />
    </view>

    <text v-if="currentStep.confirmation_question" class="mq-card__question">
      {{ currentStep.confirmation_question }}
    </text>

    <view v-if="currentOptions.length" class="mq-card__options">
      <view
        v-for="(option, index) in currentOptions"
        :key="option.id || optionKey(option) || index"
        class="mq-card__option"
        :class="{
          'mq-card__option--selected': isOptionSelected(option),
          'mq-card__option--disabled': isLocked || option.disabled,
        }"
        @tap.stop="onOptionTap(option)"
      >
        <text class="mq-card__option-letter">
          {{ optionLetter(index) }}
        </text>
        <view class="mq-card__option-divider" />
        <text class="mq-card__option-text">
          {{ stripOptionPrefix(option.label) }}
        </text>
      </view>
      <view
        v-if="showCustomInputTrigger"
        class="mq-card__option"
        :class="{ 'mq-card__option--disabled': isLocked }"
        @tap.stop="openCustomInput"
      >
        <text class="mq-card__option-letter mq-card__option-plus">
          +
        </text>
        <view class="mq-card__option-divider" />
        <text class="mq-card__option-text">
          {{ t("multi-question-custom-input") }}
        </text>
      </view>
    </view>

    <view
      v-if="currentStep.input && isCustomInputOpen"
      class="mq-card__input-wrap"
      :class="{ 'mq-card__input-wrap--disabled': isLocked }"
    >
      <text class="mq-card__input-title">
        {{ t("multi-question-custom-input") }}
      </text>
      <view class="mq-card__input-row">
        <view class="mq-card__input-body">
          <textarea
            ref="inputRef"
            v-model="inputValue"
            class="mq-card__input"
            :disabled="isLocked"
            :focus="inputFocused"
            :placeholder="inputPlaceholder"
            placeholder-class="mq-card__input-placeholder"
            :maxlength="200"
            :auto-height="true"
            @focus="onInputFocus"
            @blur="onInputBlur"
          />
        </view>
        <text
          v-if="inputValue && !isLocked"
          class="mq-card__input-clear"
          @tap.stop="clearInput"
        >
          ×
        </text>
      </view>
    </view>

    <view
      v-if="!submitted && isLastStep"
      class="mq-card__submit"
      :class="{ 'mq-card__submit--disabled': !canSubmit }"
      @tap.stop="submitCurrentStep"
    >
      {{ t("slot-confirm-submit") }}
    </view>
  </view>
</template>

<style lang="scss" scoped>
.mq-card {
  display: flex;
  flex-direction: column;
  width: 100%;
  margin-top: 32rpx;
}

.mq-card__nav {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 44rpx;
}

.mq-card__arrow {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 44rpx;
  height: 44rpx;
}

.mq-card__arrow--disabled {
  opacity: 0.35;
  pointer-events: none;
}

.mq-card__arrow-line {
  display: block;
  width: 18rpx;
  height: 18rpx;
}

.mq-card__arrow-line--prev {
  margin-left: 4rpx;
  border-bottom: 1px solid #8f8f8f;
  border-left: 1px solid #8f8f8f;
  transform: rotate(45deg);
}

.mq-card__arrow-line--next {
  margin-right: 4rpx;
  border-top: 1px solid #8f8f8f;
  border-right: 1px solid #8f8f8f;
  transform: rotate(45deg);
}

.mq-card__progress {
  font-size: 28rpx;
  line-height: 40rpx;
  color: #333333;
}

.mq-card__bar {
  height: 4rpx;
  margin: 8rpx 0 24rpx;
  border-radius: 999rpx;
  background: #e5e5e5;
  overflow: hidden;
}

.mq-card__bar-fill {
  height: 100%;
  border-radius: 999rpx;
  background: #0088ff;
  transition: width 0.18s ease;
}

.mq-card__question {
  margin-top: 8rpx;
  font-size: 28rpx;
  font-weight: 600;
  line-height: 40rpx;
  color: #0d0d0d;
}

.mq-card__options {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  margin-top: 24rpx;
}

.mq-card__option + .mq-card__option {
  margin-top: 12rpx;
}

.mq-card__option {
  display: flex;
  align-items: center;
  box-sizing: border-box;
  min-height: 76rpx;
  max-width: 100%;
  padding: 16rpx 36rpx;
  border: 1px solid #d1cfd7;
  border-radius: 999rpx;
}

.mq-card__option:active,
.mq-card__submit:active {
  opacity: 0.7;
}

.mq-card__option--selected {
  border-color: #0088ff;
}

.mq-card__option--disabled {
  pointer-events: none;
  opacity: 0.55;
}

.mq-card__option-plus {
  min-width: 20rpx;
  text-align: center;
  font-weight: 500;
}

.mq-card__option-letter {
  flex-shrink: 0;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 28rpx;
  font-weight: 400;
  line-height: 40rpx;
  color: #0d0d0d;
}

.mq-card__option-divider {
  flex-shrink: 0;
  height: 28rpx;
  margin: 0 12rpx;
  border-left: 1px solid #666666;
}

.mq-card__option-text {
  min-width: 0;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 28rpx;
  line-height: 40rpx;
  color: #0d0d0d;
  white-space: normal;
  word-break: break-word;
}

.mq-card__input-wrap {
  position: relative;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: 100%;
  padding: 18rpx 36rpx;
  border: 1px solid #d1cfd7;
  border-radius: 44rpx;
}

.mq-card__options + .mq-card__input-wrap {
  margin-top: 12rpx;
}

.mq-card__question + .mq-card__input-wrap {
  margin-top: 24rpx;
}

@supports (inset: 0) and ((-webkit-mask-composite: xor) or (mask-composite: exclude)) {
  .mq-card:not(.mq-card--dark) .mq-card__option:not(.mq-card__option--selected),
  .mq-card:not(.mq-card--dark) .mq-card__input-wrap {
    position: relative;
    border-color: transparent;

    &::before {
      position: absolute;
      inset: -1px;
      padding: 1px;
      border-radius: inherit;
      background: linear-gradient(135deg, #ceccd5, #f1f0f2 50%, #ceccd5);
      content: '';
      pointer-events: none;
      -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      -webkit-mask-composite: xor;
      mask-composite: exclude;
    }
  }
}

.mq-card__input-wrap--disabled {
  pointer-events: none;
  opacity: 0.6;
}

/* 标题固定在输入框内左上侧，作为独立行占位，文本从下方开始，避免互相遮挡 */
.mq-card__input-title {
  flex-shrink: 0;
  margin-bottom: 8rpx;
  color: #666666;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 28rpx;
  line-height: 40rpx;
}

/* 输入内容与清除按钮同一行：清除按钮固定在右侧、与首行文字垂直对齐 */
.mq-card__input-row {
  display: flex;
  align-items: flex-start;
  width: 100%;
}

.mq-card__input-body {
  flex: 1 1 0;
  min-width: 0;
  /* 最高 4 行：4 * line-height 40 = 160rpx，内层 textarea 不再叠加 padding */
  max-height: 160rpx;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
}

.mq-card__input {
  display: block;
  box-sizing: border-box;
  width: 100%;
  min-height: 40rpx;
  padding: 0;
  border: none;
  outline: none;
  background: transparent;
  color: #0d0d0d;
  font-family: "PingFang SC", "Inter", sans-serif;
  font-size: 28rpx;
  line-height: 40rpx;
}

/* H5 原生 textarea 节点不再额外加 padding：上下留白由外层 .mq-card__input 承担，
   否则 auto-height 计算高度时不会算入内层 padding，文字会溢出容器导致首行被裁切 */
.mq-card__input-body :deep(textarea),
.mq-card__input-body :deep(.uni-textarea-textarea) {
  box-sizing: border-box;
  padding: 0 !important;
}

.mq-card__input-clear {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 44rpx;
  height: 40rpx;
  margin: 0 0 0 12rpx;
  color: #8c8c8c;
  font-size: 44rpx;
  line-height: 40rpx;
}

.mq-card__input-placeholder {
  color: #999999;
  font-size: 28rpx;
  line-height: 40rpx;
}

.mq-card__submit {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  align-self: flex-start;
  min-width: 188rpx;
  height: 76rpx;
  margin-top: 20rpx;
  padding: 16rpx 36rpx;
  border: 1px solid #0088ff;
  border-radius: 40rpx;
  color: #0088ff;
  font-size: 28rpx;
  line-height: 40rpx;
}

.mq-card__submit--disabled {
  border-color: #c9c9c9;
  color: #a6a6a6;
}

.mq-card--dark {
  .mq-card__question {
    color: #e5e5e5;
  }

  .mq-card__progress {
    color: #9a9a9a;
  }

  .mq-card__bar {
    background: rgba(255, 255, 255, 0.16);
  }

  .mq-card__bar-fill {
    background: #66b2ff;
  }

  .mq-card__option {
    border-color: rgba(255, 255, 255, 0.28);
    background: rgba(255, 255, 255, 0.06);
  }

  .mq-card__option--selected {
    border-color: #66b2ff;
  }

  .mq-card__option-letter,
  .mq-card__option-text {
    color: #e5e5e5;
  }

  .mq-card__option-divider {
    border-color: rgba(255, 255, 255, 0.35);
  }

  .mq-card__input-wrap {
    border-color: rgba(255, 255, 255, 0.28);
    background: rgba(255, 255, 255, 0.06);
  }

  .mq-card__input-title {
    color: #9a9a9a;
  }

  .mq-card__input {
    color: #e5e5e5;
  }

  .mq-card__input-clear {
    color: rgba(255, 255, 255, 0.55);
  }

  .mq-card__input-placeholder {
    color: rgba(255, 255, 255, 0.45);
  }

  .mq-card__submit {
    border-color: #66b2ff;
    background: transparent;
    color: #66b2ff;
  }

  .mq-card__submit--disabled {
    border-color: rgba(255, 255, 255, 0.24);
    color: rgba(255, 255, 255, 0.4);
  }
}
</style>
