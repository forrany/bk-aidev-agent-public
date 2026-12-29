/*
 * Tencent is pleased to support the open source community by making
 * 蓝鲸智云PaaS平台 (BlueKing PaaS) available.
 *
 * Copyright (C) 2021 THL A29 Limited, a Tencent company.  All rights reserved.
 *
 * 蓝鲸智云PaaS平台 (BlueKing PaaS) is licensed under the MIT License.
 */

import { type ComputedRef, computed, shallowRef, toRaw, watch } from 'vue';

import { type Message, MessageContentType, MessageRole, MessageStatus } from '@blueking/chat-x';

import type { IChatHelper } from '../../types';
import type { IGoalInfo } from '@blueking/chat-helper';

const live = (row: Message) =>
  row.role === MessageRole.User ||
  row.role === MessageRole.Interrupt ||
  (row.role === MessageRole.Activity && row.activityType === MessageContentType.Goal);

interface StoppedReply {
  info: IGoalInfo;
  output: Message[];
}

export function usePausedMessages(rows: ComputedRef<Message[]>, helper: () => IChatHelper | null | undefined) {
  const runtime = () => helper()?.agent?.goal;
  const session = () => helper()?.session?.current?.value?.sessionCode;
  const frozen = shallowRef<Message[]>();
  // 会话重载只恢复该会话最后一次确认的截断。旧轮仍在当前列表时，跟随已经验证过的用户行。
  const stopped = new Map<string, StoppedReply>();
  let byUser = new WeakMap<Message, StoppedReply>();
  watch(
    helper,
    () => {
      stopped.clear();
      byUser = new WeakMap();
      frozen.value = undefined;
    },
    { flush: 'sync' },
  );
  watch(
    [() => runtime()?.goalInfo?.value, rows],
    ([info, list]) => {
      const code = session();
      if (!code || info?.goalStatus !== 'paused') return;
      const source = (row: Message) => row.role === MessageRole.User && row.messageId === info.sourceMessageId;
      const sender = list.find(source);
      if (!sender) return;
      const snapshot = frozen.value;
      const start = snapshot?.findIndex(source) ?? -1;
      if (snapshot && start >= 0 && runtime()?.pause?.value) {
        stopped.set(code, { info, output: snapshot.slice(start + 1) });
      }
      const record = stopped.get(code);
      if (record && matches(record, info)) byUser.set(sender, record);
    },
    { flush: 'sync' },
  );

  const history = computed(() => {
    const list = rows.value;
    const info = runtime()?.goalInfo?.value;
    if (!stopped.size) return list;
    const result: Message[] = [];
    for (let i = 0; i < list.length; i++) {
      const row = list[i];
      result.push(row);
      const record = byUser.get(row);
      if (!record) continue;
      let end = i + 1;
      while (
        end < list.length &&
        (list[end].role !== MessageRole.User || record.output.some(item => sameRow(item, list[end])))
      )
        end++;
      // 新执行不能沿用旧截断，除非它属于另一条用户消息，且旧轮的用户行仍是原对象。
      if (end === list.length && (info?.goalStatus !== 'paused' || !matches(record, info))) continue;
      result.push(...mergeLive(record.output, list.slice(i + 1, end)));
      i = end - 1;
    }
    return result;
  });
  watch(
    () => runtime()?.pause?.value,
    (pause, previous) => {
      if (!pause) {
        frozen.value = undefined;
        return;
      }
      if (previous && frozen.value) return;
      const list = history.value;
      const source = runtime()?.goalInfo?.value?.sourceMessageId;
      const start = list.findLastIndex(row => row.role === MessageRole.User && row.messageId === source);
      const index =
        start < 0
          ? list.findLastIndex(row => row.role === MessageRole.User && !row.loading && !row.steerFailure)
          : start;
      frozen.value = [...list.slice(0, index + 1), ...freezeOutput(list.slice(index + 1))];
    },
    { flush: 'sync', immediate: true },
  );

  return computed(() => {
    const snapshot = frozen.value;
    if (!snapshot) return history.value;
    const info = runtime()?.goalInfo?.value;
    if (info?.goalStatus === 'running' || info?.goalStatus === 'paused')
      return mergeLive(snapshot, rows.value, info.sourceMessageId);
    const list = history.value;
    if (info?.goalStatus !== 'failed') return list;
    const last = list.findLastIndex(
      row => row.role === MessageRole.User || row.role === MessageRole.Assistant || row.role === MessageRole.Reasoning,
    );
    return list.map((row, i) =>
      i === last && row.role !== MessageRole.User ? { ...row, status: MessageStatus.Error } : row,
    );
  });
}

// TOOL_CALL_END 仅意味着参数已收完。没有独立结果行的调用仍在执行。
function freezeOutput(rows: Message[]) {
  const results = new Map(rows.flatMap(row => (row.role === MessageRole.Tool ? [[row.toolCallId, row] as const] : [])));
  const last = rows.findLast(row => row.role === MessageRole.Assistant || row.role === MessageRole.Reasoning);
  return rows.map(row => {
    if (live(row)) return row;
    const calls = row.role === MessageRole.Assistant ? row.toolCalls : undefined;
    const pendingCall = calls?.some(call => !results.has(call.id) && !call.toolMessage);
    const failedCall = calls?.some(call => {
      const result = results.get(call.id) ?? call.toolMessage;
      return result?.error || result?.status === MessageStatus.Error;
    });
    const stop =
      row.status !== MessageStatus.Error &&
      (pendingCall || row === last || row.status === MessageStatus.Pending || row.status === MessageStatus.Streaming);
    const copy = structuredClone(toRaw(row));
    if (failedCall) copy.status = MessageStatus.Error;
    else if (stop) copy.status = MessageStatus.Stop;
    return copy;
  });
}

function matches(record: StoppedReply, info: IGoalInfo) {
  return (
    record.info.goalId === info.goalId &&
    record.info.goalVersion === info.goalVersion &&
    record.info.runId === info.runId &&
    record.info.sourceMessageId === info.sourceMessageId
  );
}

// 用 helper 已合并过 Steer 别名的真实行替换原槽位。整包接管后对象和数据库 id 都可能变化。
function mergeLive(frozen: Message[], rows: Message[], source?: string) {
  const remaining = rows.filter(live);
  const result: Message[] = [];
  for (const row of frozen) {
    if (!live(row)) {
      result.push(row);
      continue;
    }
    const index = remaining.findIndex(item => sameRow(row, item));
    if (index >= 0) result.push(...remaining.splice(index, 1));
    else if (row.role === MessageRole.User && source && row.messageId === source) result.push(row);
  }
  return [...result, ...remaining];
}

function sameRow(a: Message, b: Message) {
  return (
    a === b ||
    (a.role === b.role &&
      ((a.messageId != null && a.messageId !== '' && a.messageId === b.messageId) ||
        (a.id != null && a.id !== '' && String(a.id) === String(b.id))))
  );
}
