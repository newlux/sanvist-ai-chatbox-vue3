<script setup lang="ts">
import SharedMediaBlock from "@/components/ai-bubble-v2/blocks/GuideVideoBlock.vue";
defineProps({ payload: { type: Object, default: () => ({}) } });
</script>

<template>
  <SharedMediaBlock :payload="payload" />
</template>
