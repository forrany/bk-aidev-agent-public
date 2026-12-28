<template>
  <div
    aria-live="polite"
    class="ai-goal-pending"
  >
    <div
      v-for="item in items"
      :key="item.messageId"
    >
      <UserMessage
        :content="item.content"
        :loading="!item.retry"
        :message-id="item.messageId"
        :message-tools-status="MessageToolsStatus.Hidden"
        :property="item.property"
      />
      <SteerActions
        v-if="item.retry || item.dismiss"
        :disabled="disabled"
        :retry="item.retry"
        :dismiss="item.dismiss"
      />
    </div>
  </div>
</template>
<script setup lang="ts">
  import { MessageToolsStatus } from '../../types';
  import SteerActions from '../chat-message/user-message/steer-actions.vue';
  import UserMessage from '../chat-message/user-message/user-message.vue';

  import type { SteerPendingItem } from '../chat-input/steer-pending-list';

  defineProps<{ disabled?: boolean; items?: SteerPendingItem[] }>();
</script>
<style lang="scss">
  .ai-goal-pending {
    display: flex;
    flex-direction: column;
    gap: 8px;
    width: 100%;
    padding: 8px 0;
  }
</style>
