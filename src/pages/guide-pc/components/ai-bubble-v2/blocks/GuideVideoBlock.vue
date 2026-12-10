<script setup lang="ts">
import type { Ref } from "vue";
import { computed, inject, nextTick, ref, unref } from "vue";
import { normalizeGuideUrl } from "@/utils/guide-content";

/**
 * 作业指导视频块（COMPONENT scene=guide / type=video）。
 *
 * 协议与图片块同形：`data.items[{ url, caption, poster?, chunk_id }]`，兼容单条 `{ url }`。
 * 交互：默认只铺一帧封面 + 播放按钮，不自动播放；点封面在 body 上盖一层全屏浮层播放。
 *
 * 为什么用 teleport 到 body：
 * 消息列表是 `scroll-view`（overflow: hidden），浏览器会把 fixed 后代裁在滚动区内，
 * 浮层留在气泡里只能盖住消息区、盖不住头部和输入栏；挂到 body 才能真全屏。
 */
defineOptions({ name: "GuideVideoBlock" });

const props = defineProps({
  payload: { type: Object, default: () => ({}) },
});

/** 深色：跟随气泡 provide 的主题（与 GuideImageBlock / GuideLeadBlock 同一套取法） */
const bubbleDark = inject<Ref<boolean> | null>("ai-bubble-dark", null);
const isDark = computed(() => Boolean(bubbleDark ? unref(bubbleDark) : false));

/** 实例级前缀：同一条消息里可能有多个视频块，id 不能撞 */
const instanceId = `guide-video-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const items = computed(() => (Array.isArray(props.payload?.items) ? props.payload.items : [])
  .map(item => ({
    ...item,
    url: normalizeGuideUrl(item?.url),
    poster: normalizeGuideUrl(item?.poster),
    caption: String(item?.caption || ""),
  }))
  .filter(item => item.url));

/** 正在全屏播放的项；-1 表示没有浮层 */
const fullscreenIndex = ref(-1);
const activeItem = computed(() => (fullscreenIndex.value >= 0 ? items.value[fullscreenIndex.value] : null));

function videoDomId(index: number) {
  return `${instanceId}-${index}`;
}

function fullscreenDomId(index: number) {
  return `${instanceId}-fs-${index}`;
}

/** 点封面：打开全屏浮层，浮层里的视频从 0 开始播放 */
function onPlayTap(index: number) {
  fullscreenIndex.value = index;
  void nextTick(() => {
    const context = uni.createVideoContext(fullscreenDomId(index));
    context.seek?.(0);
    context.play?.();
  });
}

/** 关闭浮层：停掉播放，回到封面态 */
function closeFullscreen() {
  if (fullscreenIndex.value < 0) return;
  const context = uni.createVideoContext(fullscreenDomId(fullscreenIndex.value));
  context.pause?.();
  fullscreenIndex.value = -1;
}
</script>

<template>
  <view v-if="items.length" class="guide-video-block" :class="{ 'guide-video-block--dark': isDark }">
    <view
      v-for="(item, index) in items"
      :key="item.chunk_id || item.url"
      class="guide-video-block__item"
    >
      <view class="guide-video-block__card">
        <!-- 只铺封面帧：不挂 controls、不 autoplay，保证默认不播放 -->
        <video
          :id="videoDomId(index)"
          class="guide-video-block__video"
          :src="item.url"
          :poster="item.poster"
          :controls="false"
          :autoplay="false"
          :loop="false"
          :show-center-play-btn="false"
          :enable-progress-gesture="false"
          object-fit="contain"
        />
        <view class="guide-video-block__cover" @tap.stop="onPlayTap(index)">
          <image
            v-if="item.poster"
            class="guide-video-block__poster"
            :src="item.poster"
            mode="aspectFill"
          />
          <view class="guide-video-block__play">
            <view class="guide-video-block__play-icon" />
          </view>
        </view>
      </view>
      <text v-if="item.caption" class="guide-video-block__caption">
        {{ item.caption }}
      </text>
    </view>
  </view>

  <!-- 全屏播放层：挂到 body，避开消息列表的 overflow 裁切，才能盖住头部与输入栏 -->
  <teleport to="body">
    <view
      v-if="activeItem"
      class="guide-video-fullscreen"
      @tap.stop
      @touchmove.stop.prevent
    >
      <video
        :id="fullscreenDomId(fullscreenIndex)"
        class="guide-video-fullscreen__video"
        :src="activeItem.url"
        :poster="activeItem.poster"
        :controls="true"
        :autoplay="true"
        :show-center-play-btn="true"
        object-fit="contain"
        @ended="closeFullscreen"
      />
      <view class="guide-video-fullscreen__close" @tap.stop="closeFullscreen">
        <view class="guide-video-fullscreen__close-icon" />
      </view>
      <text v-if="activeItem.caption" class="guide-video-fullscreen__caption">
        {{ activeItem.caption }}
      </text>
    </view>
  </teleport>
</template>

<style lang="scss" scoped>
.guide-video-block {
  display: flex;
  flex-direction: column;
  gap: 16rpx;
  width: 100%;
}

.guide-video-block__item {
  overflow: hidden;
  border-radius: 16rpx;
  background: #f6f6f6;
}

.guide-video-block__card {
  position: relative;
  width: 100%;
  height: 400rpx;
  overflow: hidden;
  background: #000000;
}

.guide-video-block__video {
  display: block;
  width: 100%;
  height: 100%;
  background: #000000;
}

/* 封面：铺满视频区域，压住首帧与播放控件，避免「看起来已经在播」 */
.guide-video-block__cover {
  position: absolute;
  top: 0;
  left: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  background: rgba(0, 0, 0, 0.32);
}

.guide-video-block__poster {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
}

.guide-video-block__play {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 96rpx;
  height: 96rpx;
  border-radius: 50%;
  border: 1px solid rgba(255, 255, 255, 0.8);
  background: rgba(0, 0, 0, 0.52);
}

.guide-video-block__play-icon {
  width: 0;
  height: 0;
  margin-left: 6rpx;
  border-top: 18rpx solid transparent;
  border-bottom: 18rpx solid transparent;
  border-left: 28rpx solid #ffffff;
}

.guide-video-block__caption {
  display: block;
  padding: 12rpx 16rpx 16rpx;
  color: #666666;
  font-size: 24rpx;
  line-height: 34rpx;
}

/* ===== 全屏播放层：挂 body 后没有 rpx 基准，尺寸一律用 vw / vh / px ===== */
.guide-video-fullscreen {
  position: fixed;
  top: 0;
  left: 0;
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100vw;
  height: 100vh;
  background: #000000;
}

.guide-video-fullscreen__video {
  display: block;
  width: 100%;
  height: 100%;
  background: #000000;
}

.guide-video-fullscreen__close {
  position: absolute;
  top: 48px;
  right: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.5);
}

/* 叉号：两条线交叉，比字符「×」在不同字体下更稳 */
.guide-video-fullscreen__close-icon {
  position: relative;
  width: 14px;
  height: 1px;
  background: #ffffff;
  transform: rotate(45deg);
}

.guide-video-fullscreen__close-icon::after {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  background: #ffffff;
  content: "";
  transform: rotate(90deg);
}

.guide-video-fullscreen__caption {
  position: absolute;
  bottom: 24px;
  left: 0;
  width: 100%;
  padding: 0 16px;
  color: rgba(255, 255, 255, 0.8);
  font-size: 13px;
  line-height: 18px;
  text-align: center;
}

/* ===== 深色：跟随气泡主题（块底 6% 白、次要文字 45% 白） ===== */
.guide-video-block--dark {
  .guide-video-block__item {
    background: rgba(255, 255, 255, 0.06);
  }

  .guide-video-block__caption {
    color: rgba(255, 255, 255, 0.45);
  }
}
</style>
