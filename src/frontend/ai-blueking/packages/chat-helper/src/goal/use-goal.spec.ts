import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoalStatus, ResumeStatus, useChatHelper, type ISSEConfig } from '../index';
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

afterEach(() => vi.restoreAllMocks());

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
});
