<script setup lang="ts">
import type { Ref } from "vue";
import type { TaskAttachmentPayload } from "@/api/chat/types";
import { computed, inject, unref } from "vue";

/**
 * 任务协同附件卡（COMPONENT scene=task / type=attachment）。
 *
 * 版式对齐设计稿「任务协同-上传任务附件」：
 * - 卡片展示标题、任务数；
 * - 未锁定：点卡去上传附件页；已上传但本轮尚未发消息时仍可点开编辑；
 *   上传完成后不在卡片上方回显图片轮播，图片轮播由独立 image 媒体事件渲染；
 * - 已发送任意聊天消息（locked=true）：卡片置灰且不可再点。
 *
 * payload 的 images / files / groupFiles / locked 是前端回显扩展：上传页确认后写回，
 * 用户发送任意 chat message 后把 locked 锁上。
 */
defineOptions({ name: "TaskAttachmentBlock" });

const props = defineProps({
  payload: { type: Object as () => TaskAttachmentPayload | null, default: () => ({}) },
  /** DOM 锚点：上传回来时页面按它把卡片滚进视野 */
  domId: { type: String, default: "" },
});

const emit = defineEmits<{
  open: [payload: TaskAttachmentPayload];
}>();

/** 气泡内跟随 ai-bubble-dark（与 GanttBlock / TableBlock 同一套） */
const bubbleDark = inject<Ref<boolean> | null>("ai-bubble-dark", null);
const isDark = computed(() => Boolean(bubbleDark ? unref(bubbleDark) : false));

const view = computed<TaskAttachmentPayload>(() => props.payload || ({} as TaskAttachmentPayload));
/** 任意聊天消息发送后锁定置灰；锁定前可点开编辑 */
const locked = computed(() => view.value.locked === true);
const taskCount = computed(() => {
  const count = Number(view.value.taskCount);
  return Number.isFinite(count) ? count : (view.value.attachments || []).length;
});
const title = computed(() => view.value.title || "上传任务附件（选填）");

function onOpen() {
  if (locked.value) return;
  emit("open", view.value);
}
</script>

<template>
  <view :id="domId || undefined" class="task-attachment" :class="{ 'task-attachment--dark': isDark }">
    <view
      class="task-attachment__card"
      :class="{ 'task-attachment__card--locked': locked }"
      :hover-class="locked ? 'none' : 'task-attachment__card--active'"
      @tap="onOpen"
    >
      <view class="task-attachment__head">
        <text class="task-attachment__title">
          {{ title }}
        </text>
        <view v-if="!locked" class="task-attachment__chevron" />
      </view>
      <view class="task-attachment__meta">
        <text class="task-attachment__meta-label">
          任务数
        </text>
        <text class="task-attachment__meta-value">
          {{ taskCount }}个
        </text>
      </view>
    </view>

    <text v-if="!locked" class="task-attachment__hint">
      确认好后可以和我说指派任务
    </text>
  </view>
</template>

<style lang="scss" scoped>
.task-attachment {
  width: 100%;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  margin-top: 12rpx;
}

.task-attachment__card {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  box-sizing: border-box;
  width: 632rpx;
  max-width: 100%;
  height: 164rpx;
  padding: 32rpx 36rpx 30rpx;
  border: 1px solid #d2d2d2;
  border-radius: 32rpx;
  background: transparent;
}

.task-attachment__card--active {
  opacity: 0.86;
}

/* 已发送聊天消息：不可点击、无按压反馈，整卡置灰 */
.task-attachment__card--locked {
  border-color: #f0f1f2;
  background: #f5f6f7;
  cursor: default;
}

.task-attachment__card--locked .task-attachment__title,
.task-attachment__card--locked .task-attachment__meta-value {
  color: #b5b8bd;
}

.task-attachment__card--locked .task-attachment__meta-label {
  color: #c5c7cb;
}

.task-attachment__head {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 16rpx;
}

.task-attachment__title {
  flex-shrink: 1;
  min-width: 0;
  overflow: hidden;
  font-size: 28rpx;
  font-weight: 600;
  line-height: 40rpx;
  color: #0d0d0d;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-attachment__chevron {
  flex-shrink: 0;
  width: 16rpx;
  height: 16rpx;
  margin-left: auto;
  margin-right: 12rpx;
  border-top: 1.5px solid #0d0d0d;
  border-right: 1.5px solid #0d0d0d;
  transform: rotate(45deg);
}

.task-attachment__meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.task-attachment__meta-label,
.task-attachment__meta-value {
  font-size: 24rpx;
  line-height: 34rpx;
}

.task-attachment__meta-label {
  color: #999999;
}

.task-attachment__meta-value {
  color: #0d0d0d;
}

.task-attachment__hint {
  margin-top: 18rpx;
  font-size: 28rpx;
  line-height: 44rpx;
  color: #0d0d0d;
}

/* ---- 深色：与气泡内其它内容块同一材质 ---- */
.task-attachment--dark .task-attachment__title,
.task-attachment--dark .task-attachment__meta-value,
.task-attachment--dark .task-attachment__hint {
  color: #ffffff;
}

.task-attachment--dark .task-attachment__card {
  border-color: #303030;
  background: #212121;
}

.task-attachment--dark .task-attachment__card--locked {
  border-color: #2a2a2a;
  background: #1a1a1a;
}

.task-attachment--dark .task-attachment__card--locked .task-attachment__title,
.task-attachment--dark .task-attachment__card--locked .task-attachment__meta-value {
  color: rgba(255, 255, 255, 0.35);
}

.task-attachment--dark .task-attachment__card--locked .task-attachment__meta-label {
  color: rgba(255, 255, 255, 0.25);
}

.task-attachment--dark .task-attachment__chevron {
  border-color: rgba(255, 255, 255, 0.6);
}

.task-attachment--dark .task-attachment__meta-label {
  color: rgba(255, 255, 255, 0.6);
}
</style>
