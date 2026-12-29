import { computed, onScopeDispose, ref, watch, type ComputedRef, type Ref } from 'vue';
import { hasPendingHitlInterrupt, supportsGoal, type IGoalContent, type IUserMessage } from '@blueking/chat-helper';
import {
  MessageContentType,
  MessageRole,
  MessageStatus,
  RenderMode,
  type GoalAction,
  type GoalActivityMessage,
  type GoalTarget,
  type GoalView,
} from '@blueking/chat-x';

import { applyRequestOptionsContext } from '../../utils';
import { buildInputProperty, type UseMessageSenderParams } from './use-message-sender';
import type { GoalActionContext } from '../../types';
import type { ChatBusinessManager } from '../../manager/business/chat-business-manager';
import type { ChatBotProps } from '../types';
import type { UseShortcutsReturn } from './use-shortcuts';

interface GoalOptions extends Pick<
  UseMessageSenderParams,
  'chatHelper' | 'chatBusinessManager' | 'emit' | 'reportError' | 'getRequestOptions'
> {
  props: ChatBotProps;
  ready: Ref<boolean>;
  isSteerEnabled: Ref<boolean>;
  buildShortcutProperty: UseShortcutsReturn['buildShortcutProperty'];
}

type Intent = GoalAction<GoalTarget>;

function displayActivity(messageId: string, content: IGoalContent): GoalActivityMessage {
  return {
    id: messageId,
    messageId,
    content,
    role: MessageRole.Activity,
    activityType: MessageContentType.Goal,
    status: MessageStatus.Complete,
  };
}

function prepareInput(action: Intent, options: GoalOptions, notify = false): GoalActionContext['input'] {
  if (action.kind === 'delete' || action.kind === 'pause') return;
  const draft = 'draft' in action ? action.draft : undefined;
  const property =
    draft?.entry === 'input'
      ? buildInputProperty(draft.docSchema, draft.cite, draft.shortcut?.id)
      : draft &&
        options.buildShortcutProperty(
          draft.shortcut,
          draft.entry === 'form' ? draft.formModel : (draft.shortcut.formModel ?? {}),
        );
  const content =
    action.kind === 'edit'
      ? action.content
      : action.draft.entry === 'input'
        ? action.draft.content
        : action.draft.shortcut.name;
  if (notify) options.emit('send-message', typeof content === 'string' ? content : '');
  return {
    content: content as IUserMessage['content'],
    property: applyRequestOptionsContext(
      action.kind === 'exit' ? property : { ...property, goal_mode: true },
      options.getRequestOptions,
    ),
  };
}

function matchesTarget(action: Intent, latest?: GoalTarget | null): boolean {
  if (!('message' in action)) return true;
  const { content } = action.message;
  return Boolean(
    latest &&
    latest.content.goal_id === content.goal_id &&
    latest.content.goal_version === content.goal_version &&
    latest.content.source_message_id === content.source_message_id &&
    (!('messageId' in action.message) || ('messageId' in latest && latest.messageId === action.message.messageId)),
  );
}

function actionContext(
  options: GoalOptions,
  manager: ChatBusinessManager,
  sessionCode: string,
  current: () => boolean,
  input: GoalActionContext['input'],
): { context: GoalActionContext; close: () => void; settle: () => Promise<void> } {
  let send: Promise<void> | undefined;
  let stop: Promise<void> | undefined;
  let open = true;
  const submit = async (): Promise<void> => {
    if (!open || !current() || !input || hasPendingHitlInterrupt(manager.messages.value)) {
      throw new Error('Goal input unavailable');
    }
    if (options.chatHelper.value?.agent.isChatting.value) {
      if (!options.isSteerEnabled.value) throw new Error('Steering is not supported');
      return manager.steerMessage(input.content, sessionCode, input);
    }
    options.emit('send-message', typeof input.content === 'string' ? input.content : '');
    return manager.sendMessage(input.content, sessionCode, input);
  };
  const pause = async (): Promise<void> => {
    if (!open || !current() || !options.chatHelper.value?.agent.isChatting.value)
      throw new Error('Goal stop unavailable');
    await manager.stopGeneration();
    if (current()) options.emit('stop');
  };
  return {
    context: {
      sessionCode,
      model: manager.selectedLlmCode.value,
      reasoningEffort: manager.resolveChatReasoningEffort(),
      input,
      send: input ? () => (send ??= submit()) : undefined,
      stop: () => (stop ??= pause()),
    },
    close: () => {
      open = false;
    },
    settle: async () => {
      await Promise.all([send, stop]);
    },
  };
}

/** 已声明 v3 时默认走内置命令。显式宿主回调完全接管，不再自动发送。 */
export function useGoalActions(options: GoalOptions): {
  onGoalAction: ComputedRef<GoalView['onAction']>;
  goalView: ComputedRef<GoalView | undefined>;
  taskGroup: ComputedRef<GoalActivityMessage | undefined>;
} {
  const { props, ready, chatHelper, chatBusinessManager, reportError } = options;
  const session = () => chatHelper.value?.session?.current?.value?.sessionCode;
  const revision = ref(0);
  watch(
    [chatHelper, session, () => props.onGoalAction, () => props.renderMode],
    () => {
      revision.value++;
    },
    { flush: 'sync' },
  );
  onScopeDispose(() => {
    revision.value++;
  });

  const runtime = computed(() => chatHelper.value?.agent?.goal);
  const target = computed<GoalTarget | null | undefined>(() => {
    const view = runtime.value?.view.value;
    if (!view || !('messageId' in view)) return view;
    return view.messageId ? displayActivity(view.messageId, view.content) : undefined;
  });
  const taskGroup = computed<GoalActivityMessage | undefined>(() => {
    if (props.renderMode === RenderMode.Share) return;
    const activity = runtime.value?.activeCard.value;
    if (activity?.content.goal_content === '') return displayActivity(activity.messageId, activity.content);
  });
  const onGoalAction = computed(() => {
    const helper = chatHelper.value;
    const manager = chatBusinessManager.value;
    const sessionCode = session();
    const handler = props.onGoalAction;
    if (
      !manager ||
      !helper ||
      !sessionCode ||
      !ready.value ||
      props.renderMode === RenderMode.Share ||
      !supportsGoal(helper.agent?.info?.value) ||
      !runtime.value
    )
      return;
    const owner = revision.value;
    const current = () =>
      revision.value === owner &&
      session() === sessionCode &&
      chatHelper.value === helper &&
      ready.value &&
      supportsGoal(helper.agent.info.value);
    return async (action: Intent): Promise<boolean> => {
      if (!current() || runtime.value?.pausePending?.value || !matchesTarget(action, target.value)) return false;
      if (action.kind !== 'pause' && action.kind !== 'delete' && hasPendingHitlInterrupt(manager.messages.value))
        return false;
      const operation = handler
        ? actionContext(options, manager, sessionCode, current, prepareInput(action, options))
        : undefined;
      try {
        if (!handler || !operation) {
          await manager.submitGoal(
            action.kind,
            sessionCode,
            steering => prepareInput(action, options, !steering),
            options.isSteerEnabled.value,
            current,
          );
          if (
            action.kind === 'pause' &&
            (!runtime.value?.pause.value || runtime.value.goalInfo.value?.goalStatus !== 'paused')
          )
            return false;
          if (current() && (action.kind === 'pause' || action.kind === 'delete')) options.emit('stop');
          return current();
        }
        const accepted = await handler(action, operation.context);
        await operation.settle();
        return current() && accepted !== false;
      } catch (error) {
        if (current()) throw reportError(error, 'Goal action failed');
        return false;
      } finally {
        operation?.close();
      }
    };
  });
  const goalView = computed<GoalView | undefined>(() =>
    !runtime.value
      ? undefined
      : {
          current: target.value ?? null,
          pause: runtime.value.pause?.value ? { unconfirmed: runtime.value.pause.value.unconfirmed } : undefined,
          runId: runtime.value.goalInfo.value?.runId,
          onAction: onGoalAction.value,
        },
  );
  return { onGoalAction, goalView, taskGroup };
}
