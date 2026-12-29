import { computed, shallowRef, watch, type ComputedRef, type Ref } from 'vue';
import { supportsGoal } from '../agent/capabilities';
import { CustomEventName, EventType, GoalReason, GoalStatus, type IEvent, type IGoalContent } from '../event/type';
import { advancesGoal, isGoalMessage } from '../message/goal';
import { lookupTranscriptController } from '../message/transcript-internal';
import { ActivityType, MessageRole, MessageStatus } from '../message/type';
import { SessionStatus } from '../session/type';
import { fromGoalInfo, goalSnapshot, summaryContent, validRunId } from './snapshot';
import type { IAgentInfo } from '../agent/type';
import type { IRequestError } from '../http';
import type { IMediatorModule } from '../mediator';
import type {
  GoalBinding,
  GoalCard,
  GoalCommand,
  GoalControlAction,
  GoalReceipt,
  GoalSummaryContent,
  IGoalInfo,
} from './type';

const CONFIRM_ATTEMPTS = 3;
const CONFIRM_DELAY = 300;
const PAUSE_CONFIRM_TIMEOUT = 30_000;

function sameVersion(info: IGoalInfo | null, binding: GoalBinding): info is IGoalInfo {
  return info?.goalId === binding.goalId && info.goalVersion === binding.goalVersion && info.runId === binding.runId;
}

function terminal(status: GoalStatus): boolean {
  return status === GoalStatus.Completed || status === GoalStatus.Cancelled;
}

function matchesSummary(content: IGoalContent, current: IGoalInfo): boolean {
  return (
    content.goal_id === current.goalId &&
    content.goal_version === current.goalVersion &&
    content.goal_status === current.goalStatus &&
    content.source_message_id === current.sourceMessageId &&
    content.goal_content === current.goalContent
  );
}

function stale(current: IGoalInfo | null, next: GoalSummaryContent): boolean {
  if (current?.goalId !== next.goal_id) return false;
  if (current.goalVersion !== next.goal_version) return current.goalVersion > next.goal_version;
  return (
    current.sourceMessageId !== next.source_message_id ||
    (terminal(current.goalStatus) && current.goalStatus !== next.goal_status)
  );
}

function checkReceipt(receipt: GoalReceipt, command: GoalCommand, sessionCode: string): void {
  // A 202 can have an empty body. Missing identities never authorize a mutation.
  const accepted = receipt?.status === 'accepted';
  const matches = (actual: unknown, expected: unknown) => actual === expected || (accepted && actual === undefined);
  if (
    !receipt ||
    !matches(receipt.command_id, command.command_id) ||
    !matches(receipt.goal_id, command.goal_id) ||
    !matches(receipt.goal_version, command.expected_goal_version) ||
    (receipt.run_id !== undefined && receipt.run_id !== command.run_id) ||
    (receipt.session_code !== undefined && receipt.session_code !== sessionCode)
  )
    throw new Error('目标操作回执不匹配');
  if (receipt.status === 'rejected') throw new Error('目标操作被拒绝');
}

export interface IGoalModule {
  activeCard: Readonly<Ref<GoalCard | undefined>>;
  cards: Readonly<Ref<Record<string, GoalCard>>>;
  enabled: ComputedRef<boolean>;
  goalInfo: ComputedRef<IGoalInfo | null>;
  pause: Readonly<Ref<(GoalBinding & { unconfirmed?: boolean }) | undefined>>;
  pausePending: ComputedRef<boolean>;
  runId: Readonly<Ref<string | undefined>>;
  view: ComputedRef<GoalCard | { content: GoalSummaryContent } | null | undefined>;
  assertTarget(code: string, binding: GoalBinding): void;
  bind(): void;
  checkPause(code: string, reconnect?: boolean): Promise<boolean>;
  control(code: string, action: GoalControlAction, binding: GoalBinding): Promise<void>;
  observe(event: IEvent): void;
  refresh(code: string, updateSession?: boolean): Promise<void>;
  reset(): void;
  resetPause(): void;
  restore(): void;
}

/** Owns the selected session's runtime only. A session summary is never a replacement task list. */
export function useGoal(mediator: IMediatorModule, info: Ref<IAgentInfo | null>, nextId: () => string): IGoalModule {
  const enabled = computed(() => supportsGoal(info.value));
  const sessionCode = () => mediator.session?.current?.value?.sessionCode;
  const live = shallowRef<IGoalInfo | null | undefined>();
  const cards = shallowRef<Record<string, GoalCard>>({});
  const activeCard = shallowRef<GoalCard>();
  const runId = shallowRef<string>();
  const retired = new Set<string>();
  let generation = 0;
  let change = 0;
  let pending: GoalCommand | undefined;
  let inFlight: Promise<void> | undefined;
  let reading: { at: number; request: Promise<void> } | undefined;

  const pause = shallowRef<GoalBinding & { unconfirmed?: boolean }>();
  const resetPause = () => {
    if (pause.value) {
      change++;
      if (pending?.action === 'pause_goal') pending = undefined;
    }
    pause.value = undefined;
  };

  const reset = () => {
    resetPause();
    generation++;
    change++;
    live.value = undefined;
    cards.value = {};
    activeCard.value = undefined;
    runId.value = undefined;
    retired.clear();
    pending = undefined;
    inFlight = undefined;
    reading = undefined;
  };

  const restore = () => {
    reset();
    const detail = mediator.session?.current.value?.sessionProperty?.goalInfo;
    if (detail) {
      live.value = detail.goalStatus === GoalStatus.Cancelled ? null : detail;
      runId.value = detail.runId;
      if (!live.value) retired.add(detail.goalId);
    } else if (detail === null && enabled.value) live.value = null;
  };

  const history = computed(() => {
    const code = sessionCode();
    const list = mediator.message?.list;
    const rows = list?.value;
    if (!code || !rows || lookupTranscriptController(list)?.canMutateForSession(code) === false) return;
    return rows.findLast(
      row => (!row.sessionCode || row.sessionCode === code) && isGoalMessage(row) && !!row.content.goal_content,
    );
  });
  const historyRunId = (content: IGoalContent): string | undefined => {
    const id = (content as IGoalContent & { run_id?: unknown }).run_id;
    return validRunId(id) ? id : undefined;
  };
  const historyMessageId = (row: { messageId?: string; id?: string | number }): string | undefined => {
    if (row.messageId?.trim()) return row.messageId;
    if (typeof row.id === 'string' && row.id.trim()) return row.id;
    if (typeof row.id === 'number' && Number.isFinite(row.id)) return String(row.id);
  };
  const goalInfo = computed(() => {
    if (live.value !== undefined) return live.value;
    const row = history.value;
    if (row && isGoalMessage(row)) {
      return fromGoalInfo({ ...row.content, run_id: (validRunId(runId.value) ? runId.value : historyRunId(row.content)) ?? '' });
    }
    return null;
  });
  const pausePending = computed(() => {
    if (!pause.value) return false;
    const current = goalInfo.value;
    return sameVersion(current, pause.value) && current.goalStatus === GoalStatus.Running;
  });
  const cardFor = (messageId: string, content: IGoalContent): GoalCard => ({
    messageId,
    sessionCode: sessionCode() ?? '',
    content,
    role: MessageRole.Activity,
    activityType: ActivityType.Goal,
    status: MessageStatus.Complete,
  });
  const view = computed(() => {
    const current = goalInfo.value;
    if (!current) return live.value === null ? null : undefined;
    const snapshot = Object.values(cards.value).find(row => matchesSummary(row.content, current));
    if (snapshot) return snapshot;
    // 只有摘要/回执先到时仍展示原卡真实进度，不改写原始快照或 revision。
    const card = activeCard.value;
    if (
      pause.value &&
      sameVersion(current, pause.value) &&
      current.goalStatus === GoalStatus.Paused &&
      card &&
      matchesSummary(card.content, { ...current, goalStatus: GoalStatus.Running })
    ) {
      return { ...card, content: { ...card.content, goal_status: GoalStatus.Paused } };
    }
    const old = history.value;
    const historyId = old && isGoalMessage(old) ? historyMessageId(old) : undefined;
    if (old && isGoalMessage(old) && historyId && matchesSummary(old.content, current)) {
      return cardFor(historyId, goalSnapshot(old.content) ?? old.content);
    }
    return { content: summaryContent(current) };
  });

  const clear = (id: string) => {
    retired.add(id);
    cards.value = Object.fromEntries(Object.entries(cards.value).filter(([, card]) => card.content.goal_id !== id));
    if (activeCard.value?.content.goal_id === id) activeCard.value = undefined;
    live.value = null;
    change++;
  };

  const apply = (messageId: string, content: IGoalContent) => {
    if (!messageId || retired.has(content.goal_id)) return;
    const previous = Object.hasOwn(cards.value, messageId) ? cards.value[messageId] : undefined;
    if (previous && !advancesGoal(previous.content, content)) return;
    // v3.3 一版一卡：不同 messageId 不能绕过同一目标版本的 revision 检查。
    if (
      !previous &&
      Object.values(cards.value).some(
        card => card.content.goal_id === content.goal_id && card.content.goal_version === content.goal_version,
      )
    )
      return;
    const current = goalInfo.value;
    if (
      pause.value &&
      sameVersion(current, pause.value) &&
      current.goalStatus !== GoalStatus.Running &&
      content.goal_id === current.goalId &&
      content.goal_version === current.goalVersion &&
      content.goal_status === GoalStatus.Running
    )
      return;
    if (content.goal_content && stale(current, content)) return;
    if (content.goal_content && current && current.goalId !== content.goal_id) {
      if (terminal(content.goal_status)) return;
      retired.add(current.goalId);
    }
    if (
      content.goal_content &&
      (content.reason === GoalReason.Removed || content.reason === GoalReason.ModeCancelled)
    ) {
      clear(content.goal_id);
      return;
    }
    const card = cardFor(messageId, content);
    cards.value = { ...cards.value, [messageId]: card };
    activeCard.value = card;
    if (!content.goal_content) return;
    if (content.reason === GoalReason.Revised) {
      change++;
      return;
    }
    live.value = fromGoalInfo({ ...content, run_id: runId.value ?? '' });
    change++;
  };

  const adoptHistory = () => {
    const row = history.value;
    if (!enabled.value || !row || !isGoalMessage(row)) return;
    const messageId = historyMessageId(row);
    const snapshot = goalSnapshot(row.content);
    if (!messageId || !snapshot) return;
    const persisted = historyRunId(row.content);
    if (pause.value && persisted !== pause.value.runId) return;
    if (persisted && !validRunId(runId.value)) runId.value = persisted;
    apply(messageId, snapshot);
  };
  const bind = () => {
    watch(sessionCode, restore, { immediate: true, flush: 'sync' });
    watch(history, adoptHistory, { flush: 'sync' });
    watch(
      goalInfo,
      current => {
        if (pause.value && current && !sameVersion(current, pause.value)) resetPause();
      },
      { flush: 'sync' },
    );
  };

  const observe = (event: IEvent) => {
    if (event?.type === EventType.RunStarted || event?.type === EventType.RunFinished) {
      const id = String(event.runId ?? '');
      if (validRunId(id) && !(event.type === EventType.RunStarted && event.resume_replay && runId.value)) {
        runId.value = id;
        if (live.value?.goalStatus === GoalStatus.Running && live.value.runId !== id) {
          live.value = { ...live.value, runId: id };
          change++;
        }
      }
      return;
    }
    if (event?.type === EventType.ActivitySnapshot && event.activityType === ActivityType.Goal) {
      if (event.replace === false) return;
      if (
        pause.value &&
        event.content &&
        typeof event.content === 'object' &&
        'run_id' in event.content &&
        event.content.run_id !== pause.value.runId
      )
        return;
      const row = mediator.message?.getMessageByMessageId(event.messageId);
      if (event.replace === true) {
        const snapshot = goalSnapshot(event.content);
        if (!snapshot || (row && (!isGoalMessage(row) || !advancesGoal(row.content, snapshot)))) return;
        apply(event.messageId, snapshot);
      } else if (row && isGoalMessage(row)) {
        // 旧版不带 replace 的快照只跟随 AGUIProtocol 已接受的真实活动。
        apply(event.messageId, row.content);
      }
      return;
    }
    if (event?.type !== EventType.Custom || event.name !== CustomEventName.Goal) return;
    const value = event.value;
    if (!value || typeof value !== 'object' || !('messageId' in value)) return;
    const row = mediator.message?.getMessageByMessageId(value.messageId);
    if (row && isGoalMessage(row)) apply(value.messageId, row.content);
  };

  const owns = (code: string, owner: number) => owner === generation && sessionCode() === code && enabled.value;
  const readDetail = async (code: string, updateSession: boolean): Promise<void> => {
    const owner = generation;
    const at = change;
    if (!owns(code, owner) || !mediator.session || !mediator.http) return;
    if (updateSession) await mediator.session.getSession(code);
    const detail = updateSession
      ? mediator.session.current.value
      : pausePending.value
        ? await mediator.http.session.getSession(code, { skipGlobalErrorHandler: true })
        : await mediator.http.session.getSession(code);
    if (!owns(code, owner) || change !== at || detail?.sessionCode !== code) return;
    const next = detail.sessionProperty?.goalInfo;
    const current = goalInfo.value;
    if (next && (retired.has(next.goalId) || stale(current, summaryContent(next)))) return;
    if (pause.value && pending?.action !== 'cancel_goal' && sameVersion(current, pause.value)) {
      if (next === undefined) return;
      if (
        next?.goalId === current.goalId &&
        next.goalVersion === current.goalVersion &&
        (!sameVersion(next, pause.value) ||
          (current.goalStatus !== GoalStatus.Running && next.goalStatus === GoalStatus.Running))
      )
        return;
    }
    if (!next || next.goalStatus === GoalStatus.Cancelled) {
      if (current) clear(current.goalId);
      return;
    }
    if (current && next.goalId !== current.goalId) retired.add(current.goalId);
    live.value = next;
    runId.value = next.runId;
    change++;
  };

  // EOF 与挂起的 STEER_RUN_ENDED 可能同时核对同一版目标，只读一次详情。
  const refresh = async (code: string, updateSession = false): Promise<void> => {
    if (updateSession) return readDetail(code, true);
    if (reading?.at === change && code === sessionCode()) return reading.request;
    const request = readDetail(code, false);
    reading = { at: change, request };
    try {
      await request;
    } finally {
      if (reading?.request === request) reading = undefined;
    }
  };

  // 只有断流后详情明确指向同一条运行中的执行，才能走原来的 attach 路径。
  const checkPause = async (code: string, reconnect = false) => {
    const target = pause.value;
    if (!target || !pausePending.value) return false;
    const loaded = await refresh(code, reconnect).then(
      () => true,
      () => false,
    );
    if (pause.value !== target || !pausePending.value) return false;
    const session = mediator.session?.current.value;
    const detail = session?.sessionProperty?.goalInfo;
    if (
      reconnect &&
      loaded &&
      session?.sessionCode === code &&
      session.status === SessionStatus.Running &&
      sameVersion(detail ?? null, target) &&
      detail?.goalStatus === GoalStatus.Running
    )
      return true;
    pause.value = { ...target, unconfirmed: true };
    return false;
  };

  const assertTarget = (code: string, binding: GoalBinding) => {
    const current = goalInfo.value;
    if (
      !code ||
      !enabled.value ||
      code !== sessionCode() ||
      !sameVersion(current, binding) ||
      terminal(current.goalStatus) ||
      !validRunId(binding.runId)
    )
      throw new Error('目标、会话或执行已变化，请刷新后重试');
  };

  // 暂停只发一次。监听已通过会话、执行和修订校验的运行时，快照可先于 HTTP 回执到达。
  const issuePause = async (code: string, binding: GoalBinding, command: GoalCommand, owner: number) => {
    const http = mediator.http;
    if (!http || goalInfo.value?.goalStatus !== GoalStatus.Running) throw new Error('目标不可暂停');
    const target = { goalId: binding.goalId, goalVersion: binding.goalVersion, runId: binding.runId };
    change++;
    pause.value = target;
    const waiting = () => pending === command && owns(code, owner) && pausePending.value;
    let awaitingReceipt = true;
    let resolve!: () => void;
    const settled = new Promise<void>(done => {
      resolve = done;
    });
    const stop = watch(
      [pause, pausePending, enabled],
      () => {
        // EOF 可能先于 POST 返回。无摘要不能吞掉仍在途的明确回执。
        if (!waiting() || (!awaitingReceipt && pause.value?.unconfirmed)) resolve();
      },
      { flush: 'sync' },
    );
    const timer = setTimeout(() => {
      if (waiting()) void checkPause(code).then(() => resolve());
    }, PAUSE_CONFIRM_TIMEOUT);
    try {
      const receipt = await Promise.race([http.message.controlGoal(code, command), settled]);
      awaitingReceipt = false;
      if (!waiting() || (!receipt && pause.value?.unconfirmed)) return;
      if (!receipt) throw new Error('目标操作回执缺失');
      checkReceipt(receipt, command, code);
      if (receipt.status === 'applied') {
        const current = goalInfo.value;
        if (!sameVersion(current, target)) return;
        live.value = { ...current, goalStatus: GoalStatus.Paused };
        change++;
      } else if (receipt.status === 'unchanged') {
        await checkPause(code);
      } else if (receipt.status === 'accepted') {
        if (!pause.value?.unconfirmed) await settled;
      } else throw new Error('未知目标回执');
    } catch (error) {
      if (!waiting()) return;
      const requestError = error as IRequestError;
      const status = requestError?.response?.status;
      if (requestError?.isAxiosError && (!status || status >= 500 || status === 408)) {
        // 送达不明时只核对，不换键或补发。
        await checkPause(code);
        return;
      }
      resetPause();
      throw error;
    } finally {
      stop();
      clearTimeout(timer);
    }
  };

  const issueCancel = async (code: string, binding: GoalBinding, command: GoalCommand, owner: number) => {
    for (let attempt = 0; attempt < CONFIRM_ATTEMPTS; attempt++) {
      if (!owns(code, owner) || !mediator.http) throw new Error('会话已切换');
      if (!goalInfo.value && retired.has(binding.goalId)) return;
      assertTarget(code, binding);
      const receipt = await mediator.http.message.controlGoal(code, command);
      if (!owns(code, owner)) throw new Error('会话已切换');
      checkReceipt(receipt, command, code);
      if (receipt.status === 'applied') {
        if (!goalInfo.value && retired.has(binding.goalId)) return;
        assertTarget(code, binding);
        clear(binding.goalId);
        return;
      }
      if (receipt.status !== 'accepted' && receipt.status !== 'unchanged') throw new Error('未知目标回执');
      if (receipt.status === 'unchanged' || attempt === CONFIRM_ATTEMPTS - 1) {
        await refresh(code);
        if (!owns(code, owner)) throw new Error('会话已切换');
        if (!goalInfo.value) return;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, CONFIRM_DELAY));
    }
    throw new Error('目标操作尚未确认，请重试');
  };

  const control = async (code: string, action: GoalControlAction, binding: GoalBinding): Promise<void> => {
    assertTarget(code, binding);
    const same =
      pending &&
      pending.action === action &&
      pending.goal_id === binding.goalId &&
      pending.expected_goal_version === binding.goalVersion &&
      pending.run_id === binding.runId;
    if (inFlight) {
      if (same) return inFlight;
      throw new Error('上一条目标操作尚未确认');
    }
    if (pausePending.value) throw new Error('暂停尚未确认');
    if (!pending || !same)
      pending = {
        action,
        goal_id: binding.goalId,
        expected_goal_version: binding.goalVersion,
        run_id: binding.runId,
        command_id: nextId(),
      };
    const issue = action === 'pause_goal' ? issuePause : issueCancel;
    const request = issue(code, binding, pending, generation);
    inFlight = request;
    try {
      await request;
      if (request === inFlight && !pausePending.value) pending = undefined;
    } finally {
      if (request === inFlight) inFlight = undefined;
    }
  };

  return {
    enabled,
    goalInfo,
    cards,
    activeCard,
    runId,
    view,
    pause,
    pausePending,
    checkPause,
    resetPause,
    bind,
    reset,
    restore,
    observe,
    refresh,
    control,
    assertTarget,
  };
}
