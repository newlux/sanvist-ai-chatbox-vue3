<script setup lang="ts">
import { ref } from "vue";
import GuideMediaPlaceholder from "./GuideMediaPlaceholder.vue";

defineOptions({ name: "GuideMediaImage" });
defineProps({
  src: { type: String, required: true },
  fixed: { type: Boolean, default: false },
});
const state = ref<"loading" | "loaded" | "error">("loading");
</script>

<template>
  <view class="media-image" :class="{ 'media-image--fixed': fixed, 'media-image--pending': state !== 'loaded' }">
    <image
      v-if="src"
      class="media-image__image"
      :class="{ 'media-image__image--hidden': state !== 'loaded' }"
      :src="src"
      :mode="fixed ? 'aspectFill' : 'widthFix'"
      @load="state = 'loaded'"
      @error="state = 'error'"
    />
    <GuideMediaPlaceholder v-if="state !== 'loaded'" :loading="state === 'loading'" />
  </view>
</template>

<style lang="scss" scoped>
.media-image {
  position: relative;
  width: 100%;
  overflow: hidden;
  border-radius: 16rpx;
  &--fixed {
    height: 100%;
    .media-image__image { height: 100%; }
  }
  &--pending:not(.media-image--fixed) {
    height: 280rpx;
  }
  &__image {
    display: block;
    width: 100%;
    &--hidden { opacity: 0; }
  }
}
</style>
