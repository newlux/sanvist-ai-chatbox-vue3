<script setup lang="ts">
defineProps({
  loading: { type: Boolean, default: true },
});
</script>

<template>
  <view class="media-placeholder" :class="{ 'media-placeholder--loading': loading }" />
</template>

<style lang="scss" scoped>
.media-placeholder {
  position: absolute;
  inset: 0;
  overflow: hidden;
  background: radial-gradient(ellipse at center, #dedede 0%, #e7e7e7 58%, #f0f0f0 100%);
  pointer-events: none;

  &--loading::after {
    position: absolute;
    inset: 0;
    background: linear-gradient(120deg, transparent 30%, rgba(255, 255, 255, 0.85) 50%, transparent 70%);
    animation: media-placeholder-shimmer 1.6s linear infinite;
    content: '';
  }
}

@keyframes media-placeholder-shimmer {
  from { transform: translate(-100%, -100%); }
  to { transform: translate(100%, 100%); }
}

@media (prefers-reduced-motion: reduce) {
  .media-placeholder--loading::after { animation: none; }
}
</style>
