<script setup lang="ts">
import { computed } from "vue";
import GuideImageGallery from "./GuideImageGallery.vue";

defineOptions({ name: "GuideImageBlock" });
const props = defineProps({ payload: { type: Object, default: () => ({}) } });

// 新协议每个任务/切片的 URL 数组形成独立轮播；旧指导配图仍组成原来的轮播。
const groups = computed(() => {
  const items = Array.isArray(props.payload?.items) ? props.payload.items : [];
  const groups: { key: string; grouped: boolean; items: Record<string, unknown>[] }[] = [];
  items.forEach((item, index) => {
    if (Array.isArray(item?.url)) {
      const images = item.url.map((url: string, i: number) => ({
        url, key: `${index}-${i}`, caption: String(item.name || ""),
        objectKey: item.objectKey?.[i],
      })).filter(image => image.objectKey || (typeof image.url === "string" && image.url.trim()));
      if (images.length) groups.push({ key: `media-${index}`, grouped: true, items: images });
    } else if (item?.url || item?.objectKey) {
      const previous = groups[groups.length - 1];
      if (previous && !previous.grouped) previous.items.push(item);
      else groups.push({ key: `legacy-${index}`, grouped: false, items: [item] });
    }
  });
  return groups;
});
</script>

<template>
  <view v-if="groups.length" class="guide-image-groups">
    <GuideImageGallery v-for="group in groups" :key="group.key" :payload="{ items: group.items }" :grouped="group.grouped" />
  </view>
</template>

<style scoped>
.guide-image-groups {
  display: flex;
  flex-direction: column;
  gap: 16rpx;
  width: 100%;
}
</style>
