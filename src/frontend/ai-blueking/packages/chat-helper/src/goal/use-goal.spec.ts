import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoalStatus, ResumeStatus, SessionStatus, useChatHelper, type GoalReceipt, type ISSEConfig } from '../index';
import { transferAgentCapabilities } from '../agent/capabilities';
import { transferSession2SessionApi, transferSessionApi2Session } from '../http/transform/session';
import { fromGoalInfo } from './snapshot';
import type { IGoalInfoApi } from './type';

const sessionCode = 'one';
const summary: IGoalInfoApi = {
  goal_id: 'g',
  goal_version: 2,
  goal_content: '目标二',
  goal_status: GoalStatus.Running,
  source_message_id: 'u2',
  run_id: 'run2',
};
const detail = (goal = summary) => ({
  sessionCode,
  sessionName: '会话',
  sessionProperty: { goalInfo: fromGoalInfo(goal) },
});

function setup() {
  const helper = useChatHelper({ requestData: { urlPrefix: '/' } });
  helper.agent.info.value = { agentType: 'single', capabilities: { goalProtocol: 3 } };
  helper.session.current.value = detail();
  const requests: ISSEConfig[] = [];
  vi.spyOn(helper.http.fetchClient, 'streamRequest').mockImplementation(async request => {
    requests.push(request);
    request.onStart?.();
  });
  const read = vi.spyOn(helper.http.session, 'getSession').mockResolvedValue(detail());
  const control = vi.spyOn(helper.http.message, 'controlGoal');
  const emit = (event: unknown) => requests.at(-1)?.onMessage?.(event);
  return { ...helper, emit, requests, read, control };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('v3 目标运行时', () => {
  it('仅接受接口的蛇形能力；会话摘要只读不跟随 session 的持久化', () => {
    expect(transferAgentCapabilities({ goalProtocol: 3 })?.goalProtocol).toBeUndefined();
    expect(transferAgentCapabilities({ goal_protocol: '3' })?.goalProtocol).toBeUndefined();
    expect(transferAgentCapabilities({ goal_protocol: 3 })?.goalProtocol).toBe(3);
    const session = transferSessionApi2Session({
      session_code: sessionCode,
      session_name: '会话',
      session_property: { goal_info: summary, labels: ['work'] },
    });
    expect(session.sessionProperty?.goalInfo).toEqual(detail().sessionProperty.goalInfo);
    const body = transferSession2SessionApi(session);
    expect(body.session_property?.labels).toEqual(['work']);
    expect(body.session_property).not.toHaveProperty('goal_info');
  });

  it('问询、审批及断线接管不携带目标指令，旧快照不覆盖摘要', async () => {
    const h = setup();
    for (const resume of [
      { interruptId: 'approve', status: ResumeStatus.Resolved },
      { interruptId: 'ask', status: ResumeStatus.Resolved, payload: { answers: [] } },
    ]) {
      await h.agent.streamRequest({ sessionCode, resume });
      expect(h.requests.at(-1)?.data).toMatchObject({ execute_kwargs: { resume } });
    }
    await h.agent.streamRequest({ sessionCode, streamMode: 'attach' });
    for (const request of h.requests) {
      expect(request.data).not.toHaveProperty('execute_kwargs.goal_mode');
      expect(request.data).not.toHaveProperty('execute_kwargs.goal_action');
      expect(request.data).not.toHaveProperty('goal_id');
    }
    h.emit({
      type: 'MESSAGES_SNAPSHOT',
      messages: [
        {
          role: 'activity',
          activity_type: 'goal',
          message_id: 'm1',
          content: { ...summary, goal_version: 1, goal_content: '旧目标', revision: 88, tasks: [] },
        },
      ],
    });
    expect(h.goal.view.value?.content.goal_content).toBe('目标二');
    expect(h.goal.view.value?.content).not.toHaveProperty('revision');
    h.emit({ type: 'RUN_FINISHED', runId: 'stopped' });
    expect(h.goal.goalInfo.value?.goalStatus).toBe('running');
    expect(h.goal.runId.value).toBe('run2');
    h.agent.abortChat();
  });

  it('旧详情晚于新快照返回时不得擦掉新版本；无 revision、低版本和重复帧不能改卡', async () => {
    const h = setup();
    await h.agent.streamRequest({ sessionCode, streamMode: 'attach' });
    const reading = h.goal.refresh(sessionCode);
    const update = (patch: Record<string, unknown>) =>
      h.emit({
        type: 'ACTIVITY_SNAPSHOT',
        activityType: 'goal',
        replace: true,
        messageId: 'm3',
        content: {
          ...summary,
          goal_version: 3,
          revision: 1,
          source_message_id: 'u3',
          goal_content: '新目标',
          tasks: [],
          ...patch,
        },
      });
    update({ revision: undefined });
    expect(h.goal.activeCard.value).toBeUndefined();
    update({ metadata: { private: true } });
    update({ goal_status: 'failed' });
    update({ goal_version: 2, revision: 5 });
    await reading;
    expect(h.goal.goalInfo.value).toMatchObject({ goalVersion: 3, goalContent: '新目标', goalStatus: 'running' });
    expect(h.goal.activeCard.value?.content).not.toHaveProperty('metadata');
    expect(h.goal.activeCard.value?.content).not.toHaveProperty('run_id');
    expect(h.message.list.value).toEqual([]);
    h.agent.abortChat();
  });

  it('同键控制去重，unchanged 只在详情确认后收口；旧绑定不能控制新目标', async () => {
    const h = setup();
    const old = h.goal.goalInfo.value!;
    h.control.mockImplementation(async (_, body) => ({
      command_id: body.command_id,
      goal_id: body.goal_id,
      goal_version: body.expected_goal_version,
      status: 'unchanged',
    }));
    h.read.mockResolvedValueOnce(detail({ ...summary, goal_status: GoalStatus.Paused }));
    await Promise.all([h.goal.control(sessionCode, 'pause_goal', old), h.goal.control(sessionCode, 'pause_goal', old)]);
    expect(h.control).toHaveBeenCalledTimes(1);
    expect(h.goal.goalInfo.value?.goalStatus).toBe('paused');
    h.read.mockResolvedValueOnce(detail({ ...summary, goal_version: 3 }));
    await h.goal.refresh(sessionCode);
    await expect(h.goal.control(sessionCode, 'cancel_goal', old)).rejects.toThrow();
    expect(h.control).toHaveBeenCalledTimes(1);
  });

  it.each([GoalStatus.Paused, GoalStatus.Failed, GoalStatus.Completed, GoalStatus.Cancelled])(
    '同一执行先到的 %s 快照优先于迟到的 HTTP，不能改成另一个终态',
    async status => {
      const h = setup();
      await h.agent.streamRequest({ sessionCode, streamMode: 'attach' });
      h.emit({ type: 'RUN_STARTED', runId: summary.run_id });
      const http = Promise.withResolvers<GoalReceipt>();
      h.control.mockReturnValueOnce(http.promise);
      const pause = h.agent.controlGoal(sessionCode, 'pause_goal', h.goal.goalInfo.value!);
      const frame = (patch: Record<string, unknown>) =>
        h.emit({
          type: 'ACTIVITY_SNAPSHOT',
          activityType: 'goal',
          replace: true,
          messageId: 'card',
          content: { ...summary, goal_status: status, revision: 2, tasks: [], ...patch },
        });
      frame({ run_id: 'other' });
      frame({ goal_version: 1 });
      expect(h.goal.pausePending.value).toBe(true);
      frame({});
      await pause;
      const command = h.control.mock.calls[0][1];
      http.resolve({ ...command, goal_version: summary.goal_version, status: 'rejected' });
      await Promise.resolve();
      expect(h.goal.goalInfo.value?.goalStatus).toBe(status);
      expect(h.agent.isChatting.value).toBe(false);
      expect(h.goal.pausePending.value).toBe(false);
      expect(h.control).toHaveBeenCalledTimes(1);
      h.requests[0].onDone?.();
    },
  );

  it('断流只按同一条运行中的目标接管，暂停后不再重连且审批帧仍可达', async () => {
    vi.useFakeTimers();
    const h = setup();
    h.read.mockResolvedValue({ ...detail(), status: SessionStatus.Running });
    h.control.mockResolvedValue({ status: 'accepted' });
    await h.agent.streamRequest({ sessionCode, streamMode: 'attach' });
    h.emit({ type: 'RUN_STARTED', runId: summary.run_id });
    const pause = h.agent.controlGoal(sessionCode, 'pause_goal', h.goal.goalInfo.value!);
    h.requests[0].onError?.(new Error('network'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.requests).toHaveLength(2);
    expect(h.requests[1].data).toMatchObject({ execute_kwargs: { stream_mode: 'attach' } });
    h.emit({ type: 'RUN_STARTED', runId: summary.run_id, resume_replay: true });
    h.emit({
      type: 'ACTIVITY_SNAPSHOT',
      activityType: 'goal',
      replace: true,
      messageId: 'm',
      content: { ...summary, goal_status: 'paused', tasks: [], revision: 2 },
    });
    await pause;
    h.emit({ type: 'RUN_FINISHED', runId: 'r-other', outcome: { type: 'interrupt', interrupts: [] } });
    expect(h.message.list.value).toHaveLength(0);
    h.emit({ type: 'RUN_FINISHED', runId: summary.run_id, outcome: { type: 'interrupt', interrupts: [] } });
    expect(h.message.list.value.at(-1)?.role).toBe('interrupt');
    h.requests[1].onDone?.();
    await vi.advanceTimersByTimeAsync(31000);
    expect(h.requests).toHaveLength(2);
    expect(h.control).toHaveBeenCalledTimes(1);
    expect(h.agent.isChatting.value).toBe(false);
  });

  it.each(['missing', 'other', 'clear'])('断流读回 %s 不从会话 running 推断接管，只有明确清除才退役', async kind => {
    vi.useFakeTimers();
    const h = setup();
    const info = kind === 'clear' ? null : kind === 'other' ? { ...summary, run_id: 'foreign' } : undefined;
    h.read.mockResolvedValue(
      transferSessionApi2Session({
        session_code: sessionCode,
        session_name: 'test',
        status: SessionStatus.Running,
        session_property: info === undefined ? {} : { goal_info: info },
      }),
    );
    h.control.mockResolvedValue({ status: 'accepted' });
    await h.agent.streamRequest({ sessionCode, streamMode: 'attach' });
    const pause = h.agent.controlGoal(sessionCode, 'pause_goal', h.goal.goalInfo.value!);
    h.requests[0].onDone?.();
    await vi.advanceTimersByTimeAsync(3000);
    await pause;
    expect(h.agent.isChatting.value).toBe(false);
    expect(h.requests).toHaveLength(1);
    expect(h.control).toHaveBeenCalledTimes(1);
    if (kind === 'clear') expect(h.goal.goalInfo.value).toBeNull();
    else {
      expect(h.goal.goalInfo.value).toMatchObject({ goalStatus: 'running', runId: summary.run_id });
      expect(h.goal.pause.value?.unconfirmed).toBe(true);
      h.read.mockResolvedValue(detail({ ...summary, goal_status: GoalStatus.Paused }));
      await h.goal.refresh(sessionCode);
      expect(h.goal.goalInfo.value?.goalStatus).toBe('paused');
      expect(h.goal.pausePending.value).toBe(false);
    }
  });

  it.each(['applied', 'rejected'] as const)('EOF 缺摘要不吞掉在途的 %s 回执', async status => {
    const h = setup();
    const http = Promise.withResolvers<GoalReceipt>();
    h.control.mockReturnValueOnce(http.promise);
    h.read.mockResolvedValue({ sessionCode, sessionName: '测试', status: SessionStatus.Finished });
    await h.agent.streamRequest({ sessionCode, streamMode: 'attach' });
    const pause = h.agent.controlGoal(sessionCode, 'pause_goal', h.goal.goalInfo.value!);
    h.requests[0].onDone?.();
    await vi.waitFor(() => expect(h.goal.pause.value?.unconfirmed).toBe(true));
    const [, command] = h.control.mock.calls[0];
    http.resolve({ ...command, goal_version: summary.goal_version, status });
    if (status === 'applied') await pause;
    else await expect(pause).rejects.toThrow('拒绝');
    expect(h.goal.goalInfo.value?.goalStatus).toBe(status === 'applied' ? 'paused' : 'running');
    expect(h.goal.pausePending.value).toBe(false);
    expect(h.control).toHaveBeenCalledTimes(1);
  });

  it('网络送达不明只查详情，收到明确暂停时不追加 POST', async () => {
    const h = setup();
    h.control.mockRejectedValue({ isAxiosError: true, code: 'ECONNABORTED' });
    h.read.mockResolvedValue(detail({ ...summary, goal_status: GoalStatus.Paused }));
    await h.goal.control(sessionCode, 'pause_goal', h.goal.goalInfo.value!);
    expect(h.goal.goalInfo.value?.goalStatus).toBe('paused');
    expect(h.control).toHaveBeenCalledTimes(1);
    expect(h.read).toHaveBeenCalledTimes(1);
  });

  it('切会话后从 session_contents 的 paused activity 恢复带 tasks 的快照', async () => {
    const helper = useChatHelper({ requestData: { urlPrefix: '/' } });
    helper.agent.info.value = { agentType: 'single', capabilities: { goalProtocol: 3 } };
    helper.session.current.value = { sessionCode, sessionName: '会话' };
    helper.goal.restore();
    expect(helper.goal.view.value).toBeUndefined();
    const content = {
      goal_id: '57f25a7a00e442cb825ef1feb0245825',
      goal_version: 1,
      revision: 3,
      source_message_id: '9aa569520c6643b1893d82cc627bebb0',
      goal_content: '帮我制定一个减肥计划，要减肥 20 斤， 并把结论写入 PV',
      goal_status: GoalStatus.Paused,
      run_id: '920d83d23f814aebaaf4f8e483f39532',
      tasks: [
        {
          task_id: 'task_667e657696c5',
          subject: '制定减重20斤的减肥计划',
          description: '计划',
          status: 'pending',
          active_form: '正在制定减肥计划',
        },
        {
          task_id: 'task_d6206ea1b53d',
          subject: '将减肥计划结论写入 PV',
          description: '写入 PV',
          status: 'pending',
          active_form: '正在写入 PV',
        },
      ],
    };
    helper.message.list.value = [
      {
        id: 155414632,
        role: 'activity',
        activityType: 'goal',
        messageId: '5497c3417c3b40a386298ec85c15c80a',
        sessionCode,
        status: 'complete',
        content,
      },
    ];
    expect(helper.goal.goalInfo.value).toMatchObject({
      goalId: content.goal_id,
      goalStatus: GoalStatus.Paused,
      runId: content.run_id,
    });
    expect(helper.goal.view.value).toMatchObject({
      activityType: 'goal',
      messageId: '5497c3417c3b40a386298ec85c15c80a',
      content: { goal_status: GoalStatus.Paused, revision: 3, tasks: content.tasks },
    });
    expect(helper.goal.activeCard.value?.content.tasks).toHaveLength(2);
    expect(helper.goal.view.value?.content).not.toHaveProperty('run_id');
  });
});
