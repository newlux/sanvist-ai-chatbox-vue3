<script setup lang="ts">
import type { Ref } from "vue";
import { computed, inject, ref, unref } from "vue";
import { normalizeGuideUrl } from "@/utils/guide-content";

defineOptions({ name: "GuideVideoBlock" });

const props = defineProps({
  payload: { type: Object, default: () => ({}) },
});

const bubbleDark = inject<Ref<boolean> | null>("ai-bubble-dark", null);
const isDark = computed(() => Boolean(bubbleDark ? unref(bubbleDark) : false));

const url = computed(() => normalizeGuideUrl(props.payload?.url));
const poster = computed(() => normalizeGuideUrl(props.payload?.poster));
const caption = computed(() => String(props.payload?.caption || props.payload?.title || "").trim());
const videoRef = ref<unknown>(null);
const playing = ref(false);

/** 点预览封面直接起播；H5 下 uni video 的播放方法可能在组件实例或原生元素上 */
function onPreviewTap() {
  playing.value = true;
  const target = videoRef.value as { play?: () => unknown; $el?: { play?: () => unknown } } | null;
  const play = target?.play?.bind(target) || target?.$el?.play?.bind(target.$el);
  if (play) {
    try {
      void Promise.resolve(play()).catch(() => {});
    }
    catch {
      // 起播失败时原生 controls 仍可用，不挡住用户手动点播放
    }
  }
}
</script>

<template>
  <view v-if="url" class="guide-video-block" :class="{ 'guide-video-block--dark': isDark }">
    <view class="guide-video-block__stage">
      <video
        ref="videoRef"
        class="guide-video-block__video"
        :src="url"
        :poster="poster"
        :controls="true"
        preload="metadata"
        object-fit="contain"
        @play="playing = true"
      />
      <!-- 未开播时盖一层预览封面 + 播放按钮：无 poster 时也不是一块纯黑框 -->
      <view v-if="!playing" class="guide-video-block__preview" @tap.stop="onPreviewTap">
        <image v-if="poster" class="guide-video-block__poster" :src="poster" mode="aspectFill" />
        <view class="guide-video-block__play">
          <text class="guide-video-block__play-icon">
            ▶
          </text>
        </view>
      </view>
    </view>
    <text v-if="caption" class="guide-video-block__caption">
      {{ caption }}
    </text>
  </view>
</template>

<style lang="scss" scoped>
.guide-video-block {
  overflow: hidden;
  width: 100%;
  border-radius: 16rpx;
  background: #111111;
}
.guide-video-block__stage {
  position: relative;
  width: 100%;
  height: 360rpx;
  background: #000000;
}
.guide-video-block__video {
  display: block;
  width: 100%;
  height: 100%;
  background: #000000;
}
.guide-video-block__preview {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}
.guide-video-block__poster {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  width: 100%;
  height: 100%;
}
.guide-video-block__play {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 88rpx;
  height: 88rpx;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.55);
}
.guide-video-block__play-icon {
  margin-left: 6rpx;
  color: #ffffff;
  font-size: 36rpx;
  line-height: 1;
}
.guide-video-block__caption {
  display: block;
  padding: 12rpx 16rpx 16rpx;
  color: #ffffff;
  font-size: 24rpx;
  line-height: 34rpx;
}
.guide-video-block--dark {
  .guide-video-block__caption {
    color: rgba(255, 255, 255, 0.85);
  }
}
</style>
