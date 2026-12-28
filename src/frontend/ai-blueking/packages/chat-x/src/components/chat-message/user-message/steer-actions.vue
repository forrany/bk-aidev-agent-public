<template>
  <div class="ai-goal-pending-actions">
    <span
      v-if="retry || unconfirmed"
      class="ai-goal-pending-failed"
      role="status"
      >{{ unconfirmed ? t('尚未确认') : t('发送失败') }}</span
    >
    <button
      v-if="retry"
      :disabled="disabled"
      type="button"
      @click="!disabled && retry()"
    >
      {{ unconfirmed && checkOnly ? t('核对历史') : t('重试') }}
    </button>
    <button
      v-if="dismiss"
      type="button"
      @click="dismiss()"
    >
      {{ t('移除') }}
    </button>
  </div>
</template>
<script setup lang="ts">
  import { t } from '../../../lang/lang';
  defineProps<{
    disabled?: boolean;
    dismiss?: () => void;
    retry?: () => Promise<void> | void;
    unconfirmed?: boolean;
    checkOnly?: boolean;
  }>();
</script>
<style lang="scss">
  .ai-goal-pending-actions {
    margin-top: 4px;
    font-size: var(--ai-font-size, 12px);
    text-align: right;
    .ai-goal-pending-failed {
      color: #ea3636;
    }
    button {
      color: #3a84ff;
      cursor: pointer;
      background: none;
      border: 0;
      &:disabled {
        color: #c4c6cc;
        cursor: not-allowed;
      }
    }
  }
</style>
