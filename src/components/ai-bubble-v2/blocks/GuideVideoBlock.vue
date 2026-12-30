<script setup lang="ts">
import type { Ref } from 'vue';
import { computed, getCurrentInstance, inject, reactive, unref } from 'vue';
import { normalizeGuideUrl } from '@/utils/guide-content';
import GuideMediaPlaceholder from './GuideMediaPlaceholder.vue';

defineOptions({ name: 'GuideVideoBlock' });

const props = defineProps({
  payload: { type: Object, default: () => ({}) },
});

const instance = getCurrentInstance();
const bubbleDark = inject<Ref<boolean> | null>('ai-bubble-dark', null);
const isDark = computed(() => Boolean(unref(bubbleDark)));
const ready = reactive<Record<string, boolean>>({});
const started = reactive<Record<string, boolean>>({});
const failed = reactive<Record<string, boolean>>({});

const videos = computed(() => {
  const items = Array.isArray(props.payload?.items) ? props.payload.items : [props.payload];
  const result: { id: string; key: string; url: string; poster: string; caption: string }[] = [];
  const append = (item: Record<string, unknown>, index: number) => {
    const source = item.url ?? item.video_url ?? item.videoUrl ?? item.file_url ?? item.fileUrl
      ?? item.play_url ?? item.playUrl ?? item.src ?? item.link ?? item.video;
    const urls = Array.isArray(source) ? source : [source];
    urls.forEach((value, i) => {
      const url = normalizeGuideUrl(value);
      if (!url) return;
      result.push({
        id: `guide-video-${instance?.uid}-${index}-${i}`,
        key: `${index}-${i}-${url}`,
        url,
        poster: normalizeGuideUrl(item.poster || item.cover || item.cover_url || item.coverUrl
          || item.thumbnail || item.thumbnail_url || item.thumbnailUrl || item.image || item.img || props.payload.poster),
        caption: String(item.caption || item.title || item.name || item.file_name
          || item.fileName || props.payload.caption || '').trim(),
      });
    });
  };
  items.forEach((item, index) => {
    if (item && typeof item === 'object') append(item, index);
  });
  if (!result.length) append(props.payload, 0);
  return result;
});

function play(id: string) {
  uni.createVideoContext(id, instance?.proxy ?? undefined).play();
}

function onPlaying(key: string) {
  ready[key] = true;
  started[key] = true;
  failed[key] = false;
}

function onError(key: string) {
  ready[key] = false;
  started[key] = false;
  failed[key] = true;
}
</script>

<template>
  <view v-if="videos.length" class="guide-video-list" :class="{ 'guide-video-list--dark': isDark }">
    <view v-for="item in videos" :key="item.key" class="guide-video-block">
      <view
        class="guide-video-block__stage"
        @loadeddata.capture="ready[item.key] = true"
        @playing.capture="onPlaying(item.key)"
      >
        <video
          :id="item.id"
          class="guide-video-block__video"
          :src="item.url"
          :poster="item.poster"
          :controls="true"
          :show-center-play-btn="false"
          preload="auto"
          object-fit="contain"
          @error="onError(item.key)"
        />
        <GuideMediaPlaceholder v-if="!ready[item.key]" :loading="!failed[item.key]" />
        <view v-if="!started[item.key] && !failed[item.key]" class="guide-video-block__preview" @tap.stop="play(item.id)">
          <image v-if="ready[item.key] && item.poster" class="guide-video-block__poster" :src="item.poster" mode="aspectFill" />
          <view class="guide-video-block__play">
            <text class="guide-video-block__play-icon">▶</text>
          </view>
        </view>
      </view>
      <text v-if="item.caption" class="guide-video-block__caption">
        {{ item.caption }}
      </text>
    </view>
  </view>
</template>

<style lang="scss" scoped>
.guide-video-list {
  display: flex;
  flex-direction: column;
  gap: 16rpx;
  width: 100%;
}

.guide-video-block {
  overflow: hidden;
  width: 100%;
  border-radius: 16rpx;
  background: #111111;
}

.guide-video-block__stage {
  position: relative;
  height: 360rpx;
  background: #000000;
}

.guide-video-block__video {
  display: block;
  width: 100%;
  height: 100%;
}

.guide-video-block__preview {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}

.guide-video-block__poster {
  position: absolute;
  inset: 0;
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

.guide-video-list--dark .guide-video-block__caption {
  color: rgba(255, 255, 255, 0.85);
}
</style>
