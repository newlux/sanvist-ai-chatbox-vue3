<script setup lang="ts">
import type { TaskAttachmentFile, TaskAttachmentTaskGroup } from "@/api/chat/types";
import type { ComposerAttachment } from "@/hooks/useComposerAttachments";
import { onLoad, onUnload } from "@dcloudio/uni-app";
import { computed, reactive, ref } from "vue";
import { submitTaskAttachment } from "@/api/task-attachment";
import { MAX_TASK_ATTACHMENT_COUNT, useComposerAttachments } from "@/hooks/useComposerAttachments";
import { useSafeArea } from "@/hooks/useSafeArea";
import { openImagePreview } from "@/utils/image-preview";
import { backFromScene } from "@/utils/scene-navigation";
import { clearTaskAttachmentPending, getLatestTaskAttachmentPending, peekTaskAttachmentPending, saveTaskAttachmentResult } from "@/utils/task-attachment-flow";

/**
 * 上传附件页（ardot 439:20816「上传附件-满9张」，375 宽稿，1px = 2rpx）。
 *
 * 版面：
 * - 底 #FAFAFA；顶部导航 44 高：返回箭头 24 + 居中标题「上传附件」18px Medium #0D0D0D；
 * - 内容左右 30 边距，任务卡片白底、圆角 22、内边距 20，卡片之间 16；
 * - 卡片内：任务名 14px Medium #0D0D0D，下方 3×3 图片格（格 87、间距 7、圆角 6）；
 * - 空位「上传图片」：87 见方、圆角 6（与图片格一致）、底 rgba(243,243,243,.5)，
 *   加号 20（#8F8F8F）+ 文案 14px #8F8F8F；满 9 张不再出现；
 * - 图片右上角删除按钮 16 圆、rgba(13,13,13,.4)，白色叉 12，距边 4；
 * - 底部「确认上传」：315×46、圆角 22、透明底 + #0088FF 描边与同色文字 14px Medium。
 * - 行为：
 * - 选图 / 上传 / 重试沿用输入栏附件 hook，每个任务一份实例、上限 9 张；
 * - 任务上传类型取算法下发的 type：image 走相册/拍照入口并提示「上传图片」，
 *   photo 优先拍照并提示「上传照片」；
 * - 已上传图片可预览、可删除；再次进入时可反显上次结果继续编辑，
 *   未改动直接返回不弹退出确认；确认后按任务逐个提交，接口见 api/task-attachment。
 */
defineOptions({ name: "TaskAttachmentUploadPage" });

/** 任务列表先用 mock（对齐设计稿的两张任务卡），从附件卡进来时换成对话里下发的任务 */
const MOCK_TASKS: Array<{ id: string; title: string; type: "image" | "photo" }> = [
  { id: "TASK-20261204-001", title: "2026-08-21刘志军运输任务", type: "image" },
  { id: "TASK-20261204-002", title: "2026-08-21何志坚运输任务", type: "image" },
];

/**
 * setup 阶段先取一次待上传请求（onLoad 里已出 setup 上下文，不能再调 useComposerAttachments）。
 * 有 pending 说明是从对话里的任务附件卡跳进来的：用对话下发的任务 + 本地演示链路；
 * 没有就退回设计稿的两张 mock 任务，保持原来的真实提交逻辑。
 */
const initialPending = getLatestTaskAttachmentPending();
const requestId = ref(initialPending?.requestId || "");
const initialTasks = initialPending?.tasks.length ? initialPending.tasks : MOCK_TASKS;
/** 再次进入时反显上次已上传的图片（按任务分组；presignedUrl 展示，objectKey / fileUrl 留着提交） */
const initialFilesByTask = initialPending?.filesByTask || {};
const initialFiles = initialPending?.files || [];
const taskCards = reactive(initialTasks.map((task, index) => ({
  id: task.id,
  title: task.title,
  type: (task.type === "photo" ? "photo" : "image") as "image" | "photo",
  uploader: useComposerAttachments(MAX_TASK_ATTACHMENT_COUNT, {
    // 独立附件上传页的文件走 COS，不再用对话附件网关
    uploadPath: "/tools/cos/upload",
    // 优先按任务反显；老数据没有分组时兜底挂到第一张任务卡
    initialFiles: initialFilesByTask[task.id] || (index === 0 ? initialFiles : []),
  }),
})));

/** 用于判断编辑页是否有真实改动：新增 / 删除 / 上传状态变化都会让签名不同 */
function attachmentSignature(list: ComposerAttachment[]) {
  return list.map(item => `${item.localId}:${item.status}:${item.url || item.localPath || ""}`).join("|");
}
const baselineSignatures = taskCards.map(card => attachmentSignature(card.uploader.attachments));

onLoad((options) => {
  const requestedId = String(options?.requestId || "");
  const pending = requestedId ? peekTaskAttachmentPending(requestedId) : null;
  if (pending) {
    requestId.value = pending.requestId;
    return;
  }
  // 直接打开本页 / 请求已失效：按 mock 任务走真实提交
  requestId.value = "";
});

/** 离开本页（确认或取消）都清掉待办：下次直接打开不会被上一次的任务带偏 */
onUnload(() => {
  if (requestId.value) clearTaskAttachmentPending();
});

const { safeAreaStyle, safeBottomPx } = useSafeArea();

/** 底部安全区上限 34px：本地 H5 / 个别 WebView 会给出整屏高度，不能直接铺进 footer */
const footerStyle = computed(() => ({
  paddingBottom: `calc(6rpx + ${Math.min(safeBottomPx.value, 34)}px)`,
}));

const submitting = ref(false);

const totalCount = computed(() =>
  taskCards.reduce((sum, card) => sum + card.uploader.attachments.length, 0),
);

const canConfirm = computed(() =>
  !submitting.value
  && totalCount.value > 0
  && taskCards.every(card =>
    !card.uploader.hasIncompleteAttachments && !card.uploader.hasFailedAttachments),
);

function thumbSrc(attachment: ComposerAttachment) {
  return attachment.localPath || attachment.previewPath || attachment.url;
}

function toast(title: string) {
  uni.showToast({ title, icon: "none" });
}

function isFull(card: (typeof taskCards)[number]) {
  return card.uploader.attachments.length >= MAX_TASK_ATTACHMENT_COUNT;
}

function addLabel(card: (typeof taskCards)[number]) {
  return card.type === "photo" ? "上传照片" : "上传图片";
}

function itemUnit(card: (typeof taskCards)[number]) {
  return card.type === "photo" ? "张照片" : "张图片";
}

/** 有选图/删图但还没确认提交：点左上角返回时先弹二次确认（仅反显未改动直接返回） */
const hasUnsavedEdits = computed(() =>
  taskCards.some((card, index) => attachmentSignature(card.uploader.attachments) !== baselineSignatures[index]),
);
const leaveConfirmVisible = ref(false);

function leavePage() {
  leaveConfirmVisible.value = false;
  backFromScene("/pages/task/index");
}

function onBack() {
  if (submitting.value) return;
  if (hasUnsavedEdits.value) {
    leaveConfirmVisible.value = true;
    return;
  }
  leavePage();
}

/** 放弃此次调整：直接离开上传页，选中的图片随页面卸载丢弃 */
function onDiscardEdits() {
  leavePage();
}

/** 继续编辑：收起确认弹窗，留在本页 */
function onKeepEditing() {
  leaveConfirmVisible.value = false;
}

async function onAdd(card: (typeof taskCards)[number]) {
  if (submitting.value) return;
  const remaining = MAX_TASK_ATTACHMENT_COUNT - card.uploader.attachments.length;
  if (remaining <= 0) {
    toast(`最多上传 ${MAX_TASK_ATTACHMENT_COUNT}${itemUnit(card)}`);
    return;
  }
  // image：相册优先；photo：现场照片，拍照优先
  await card.uploader.chooseImages(card.type === "photo" ? ["camera", "album"] : ["album", "camera"], remaining);
}

function onPreview(card: (typeof taskCards)[number], attachment: ComposerAttachment) {
  if (attachment.status === "failed") {
    card.uploader.retryAttachment(attachment.localId);
    return;
  }
  if (attachment.status !== "uploaded" || attachment.type !== "image") return;

  const urls = card.uploader.attachments
    .filter(item => item.type === "image" && item.status === "uploaded")
    .map(thumbSrc)
    .filter(Boolean);
  const current = urls.indexOf(thumbSrc(attachment));
  if (!urls.length || current < 0) return;
  openImagePreview({ urls, current });
}

function onRemove(card: (typeof taskCards)[number], localId: string) {
  if (submitting.value) return;
  card.uploader.removeAttachment(localId);
}

async function onConfirm() {
  if (submitting.value) return;
  if (!totalCount.value) {
    toast("请先上传图片");
    return;
  }
  if (taskCards.some(card => card.uploader.hasIncompleteAttachments)) {
    toast("请等待图片上传完成");
    return;
  }
  if (taskCards.some(card => card.uploader.hasFailedAttachments)) {
    toast("请重试或移除上传失败的附件");
    return;
  }

  // 从任务附件卡进来的：图片已走 COS 上传，把展示地址 + 提交信息按顺序带回对话页
  if (requestId.value) {
    const pending = peekTaskAttachmentPending(requestId.value);
    if (!pending) {
      toast("任务信息已失效，请返回后重试");
      return;
    }
    const groups = taskCards
      .map<TaskAttachmentTaskGroup>(card => ({
        "task-id": card.id,
        "task-name": card.title,
        files: card.uploader.getUploadedTaskFiles(),
      }))
      .filter(group => group.files.length > 0);
    const files = groups.reduce<TaskAttachmentFile[]>(
      (list, group) => list.concat(group.files),
      [],
    );
    const images = files.map(item => item.url).filter(Boolean);
    if (!images.length) {
      toast("没有可提交的图片");
      return;
    }
    saveTaskAttachmentResult({
      requestId: pending.requestId,
      messageId: pending.messageId,
      blockId: pending.blockId,
      images,
      files,
      groups,
    });
    uni.showToast({ title: "上传成功", icon: "success" });
    setTimeout(leavePage, 600);
    return;
  }

  const targets = taskCards
    .map(card => ({ card, files: card.uploader.getUploadedTaskFiles() }))
    .filter(item => item.files.length);
  if (!targets.length) {
    toast("没有可提交的图片");
    return;
  }

  submitting.value = true;
  uni.showLoading({ title: "正在提交", mask: true });
  try {
    for (const target of targets) {
      await submitTaskAttachment({
        taskId: target.card.id,
        taskTitle: target.card.title,
        files: target.files,
      });
    }
    taskCards.forEach(card => card.uploader.clearAttachments());
    uni.hideLoading();
    uni.showToast({ title: "上传成功", icon: "success" });
    setTimeout(leavePage, 600);
  }
  catch (error) {
    uni.hideLoading();
    const message = error instanceof Error ? error.message : "上传失败，请重试";
    toast(message.slice(0, 28));
  }
  finally {
    submitting.value = false;
  }
}
</script>

<template>
  <view class="au" :style="safeAreaStyle">
    <view class="au__nav">
      <view class="au__back" @tap="onBack">
        <view class="au__back-arrow" />
      </view>
      <text class="au__nav-title">
        上传附件
      </text>
    </view>

    <scroll-view class="au__body" scroll-y :show-scrollbar="false">
      <view class="au__content">
        <view
          v-for="card in taskCards"
          :key="card.id"
          class="au__card"
        >
          <text class="au__card-title">
            {{ card.title }}
          </text>

          <view class="au__grid">
            <view
              v-for="attachment in card.uploader.attachments"
              :key="attachment.localId"
              class="au__tile"
              @tap="onPreview(card, attachment)"
            >
              <image
                class="au__image"
                mode="aspectFill"
                :src="thumbSrc(attachment)"
              />

              <view
                v-if="attachment.status !== 'uploaded'"
                class="au__status"
                :class="{ 'au__status--failed': attachment.status === 'failed' }"
              >
                <text class="au__status-text">
                  {{ attachment.status === 'failed' ? '点击重试' : '上传中' }}
                </text>
              </view>

              <view class="au__remove" @tap.stop="onRemove(card, attachment.localId)">
                <view class="au__remove-icon" />
              </view>
            </view>

            <view
              v-if="!isFull(card)"
              class="au__tile au__tile--add"
              @tap="onAdd(card)"
            >
              <view class="au__plus" />
              <text class="au__add-text">
                {{ addLabel(card) }}
              </text>
            </view>
          </view>
        </view>
      </view>
    </scroll-view>

    <view class="au__footer" :style="footerStyle">
      <view
        class="au__submit"
        :class="{ 'au__submit--disabled': !canConfirm }"
        @tap="onConfirm"
      >
        <text class="au__submit-text">
          {{ submitting ? '提交中...' : '确认附件并上传' }}
        </text>
      </view>
    </view>

    <!-- 有选图未确认时点返回：二次确认，避免误触丢掉这次调整 -->
    <view v-if="leaveConfirmVisible" class="au-confirm" @tap="onKeepEditing">
      <view class="au-confirm__panel" @tap.stop>
        <text class="au-confirm__title">
          确认退出此次编辑
        </text>
        <view class="au-confirm__actions">
          <view class="au-confirm__btn au-confirm__btn--ghost" @tap="onDiscardEdits">
            <text class="au-confirm__btn-text au-confirm__btn-text--ghost">
              放弃此次调整
            </text>
          </view>
          <view class="au-confirm__btn au-confirm__btn--primary" @tap="onKeepEditing">
            <text class="au-confirm__btn-text au-confirm__btn-text--primary">
              继续编辑
            </text>
          </view>
        </view>
      </view>
    </view>
  </view>
</template>

<style lang="scss" scoped>
.au {
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: 100vw;
  height: 100vh;
  overflow: hidden;
  background: #fafafa;
  color: #0d0d0d;
  font-family: "Source Han Sans CN", "PingFang SC", sans-serif;
}

/* ---------- 顶部导航：44 高，标题居中 ---------- */
.au__nav {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  /* 状态栏高度由 useSafeArea 写入 --safe-top-px */
  margin-top: var(--safe-top-px, 0px);
  height: 88rpx;
  padding: 0 40rpx;
}

.au__back {
  position: absolute;
  left: 40rpx;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 48rpx;
  height: 48rpx;
}

.au__back:active {
  opacity: 0.6;
}

/* 返回箭头：两条线拼出的「<」，6×12（设计稿 439:20818 的 Vector） */
.au__back-arrow {
  width: 18rpx;
  height: 18rpx;
  border-left: 1.5px solid #0d0d0d;
  border-bottom: 1.5px solid #0d0d0d;
  transform: rotate(45deg);
}

.au__nav-title {
  font-size: 36rpx;
  font-weight: 500;
  line-height: 44rpx;
  color: #0d0d0d;
}

/* ---------- 内容区：左右 30，卡片之间 16 ---------- */
/* 任务卡列表是唯一可滚动区域：吃满 nav 与底部按钮之间的剩余高度 */
.au__body {
  flex: 1 1 0;
  min-height: 0;
}

/* H5 的 scroll-view 内层仍是原生滚动容器，隐藏滚动条（移动端也不需要） */
.au__body :deep(.uni-scroll-view) {
  scrollbar-width: none;
  -ms-overflow-style: none;
}

.au__body :deep(.uni-scroll-view)::-webkit-scrollbar {
  display: none;
  width: 0;
  height: 0;
}

.au__content {
  box-sizing: border-box;
  padding: 24rpx 60rpx 40rpx;
}

.au__card {
  box-sizing: border-box;
  padding: 40rpx;
  border-radius: 44rpx;
  background: #ffffff;
}

.au__card + .au__card {
  margin-top: 32rpx;
}

.au__card-title {
  display: block;
  overflow: hidden;
  font-size: 28rpx;
  font-weight: 500;
  line-height: 44rpx;
  color: #0d0d0d;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ---------- 3×3 图片格：格 87、间距 7、圆角 6 ---------- */
.au__grid {
  display: flex;
  flex-wrap: wrap;
  gap: 14rpx;
  margin-top: 20rpx;
}

.au__tile {
  position: relative;
  width: calc((100% - 28rpx) / 3);
  aspect-ratio: 1;
  overflow: hidden;
  box-sizing: border-box;
  border-radius: 12rpx;
  background: #f3f3f3;
}

.au__tile:active {
  opacity: 0.86;
}

.au__image {
  display: block;
  width: 100%;
  height: 100%;
}

/* 删除按钮：16 圆、rgba(13,13,13,.4) 底，白色叉 12，距边 4 */
.au__remove {
  position: absolute;
  z-index: 2;
  top: 8rpx;
  right: 8rpx;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32rpx;
  height: 32rpx;
  border-radius: 50%;
  background: rgba(13, 13, 13, 0.4);
}

.au__remove-icon {
  position: relative;
  width: 16rpx;
  height: 16rpx;
}

.au__remove-icon::before,
.au__remove-icon::after {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 16rpx;
  height: 2rpx;
  border-radius: 2rpx;
  background: #ffffff;
  content: "";
}

.au__remove-icon::before {
  transform: translate(-50%, -50%) rotate(45deg);
}

.au__remove-icon::after {
  transform: translate(-50%, -50%) rotate(-45deg);
}

/* 上传中 / 上传失败蒙层 */
.au__status {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(13, 13, 13, 0.4);
}

.au__status--failed {
  background: rgba(13, 13, 13, 0.5);
}

.au__status-text {
  font-size: 24rpx;
  line-height: 34rpx;
  color: #ffffff;
}

/* 空位：87 见方、圆角 6（与图片格一致）、底 rgba(243,243,243,.5) */
.au__tile--add {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  border-radius: 12rpx;
  background: rgba(243, 243, 243, 0.5);
}

.au__plus {
  position: relative;
  width: 40rpx;
  height: 40rpx;
}

.au__plus::before,
.au__plus::after {
  position: absolute;
  top: 50%;
  left: 50%;
  border-radius: 2rpx;
  background: #8f8f8f;
  content: "";
  transform: translate(-50%, -50%);
}

.au__plus::before {
  width: 24rpx;
  height: 2rpx;
}

.au__plus::after {
  width: 2rpx;
  height: 24rpx;
}

.au__add-text {
  margin-top: 10rpx;
  font-size: 28rpx;
  line-height: 40rpx;
  color: #8f8f8f;
}

/* ---------- 底部：315×46 描边按钮 ---------- */
.au__footer {
  flex-shrink: 0;
  box-sizing: border-box;
  padding: 20rpx 60rpx;
  background: #fafafa;
}

.au__submit {
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  height: 92rpx;
  border: 1px solid #0088ff;
  border-radius: 44rpx;
  background: transparent;
}

.au__submit:active {
  opacity: 0.6;
}

.au__submit--disabled {
  border-color: rgba(0, 136, 255, 0.35);
}

.au__submit-text {
  font-size: 28rpx;
  font-weight: 500;
  line-height: 44rpx;
  color: #0088ff;
}

.au__submit--disabled .au__submit-text {
  color: rgba(0, 136, 255, 0.35);
}

/* ---------- 退出编辑二次确认 ---------- */
.au-confirm {
  position: fixed;
  z-index: 1200;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 60rpx;
  box-sizing: border-box;
  background: rgba(13, 13, 13, 0.35);
}

.au-confirm__panel {
  box-sizing: border-box;
  width: 100%;
  max-width: 660rpx;
  padding: 56rpx 32rpx 32rpx;
  border-radius: 28rpx;
  background: #ffffff;
  box-shadow: 0 12rpx 48rpx rgba(13, 13, 13, 0.12);
}

.au-confirm__title {
  display: block;
  font-size: 36rpx;
  font-weight: 600;
  line-height: 52rpx;
  color: #0d0d0d;
  text-align: center;
}

.au-confirm__actions {
  display: flex;
  gap: 24rpx;
  margin-top: 48rpx;
}

.au-confirm__btn {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  height: 88rpx;
  border: 1px solid transparent;
  border-radius: 44rpx;
  background: #ffffff;
}

.au-confirm__btn:active {
  opacity: 0.6;
}

.au-confirm__btn--ghost {
  border-color: #e5e7eb;
}

.au-confirm__btn--primary {
  border-color: #0088ff;
}

.au-confirm__btn-text {
  font-size: 28rpx;
  font-weight: 500;
  line-height: 44rpx;
}

.au-confirm__btn-text--ghost {
  color: #8a8f99;
}

.au-confirm__btn-text--primary {
  color: #0088ff;
}
</style>
