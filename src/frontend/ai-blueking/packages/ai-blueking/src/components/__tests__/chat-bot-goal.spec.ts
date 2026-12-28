import { markRaw, nextTick } from 'vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGUIProtocol, useChatHelper, type ISSEConfig } from '@blueking/chat-helper';
import { ChatContainer, RenderMode, type GoalAction, type GoalDraft } from '@blueking/chat-x';
import type { OnGoalAction } from '../../types';
import ChatBot from '../chat-bot.vue';

enableAutoUnmount(afterEach);
const sessionCode = 's1';
const goal = {
  goal_id: 'g1',
  goal_version: 1,
  revision: 1,
  source_message_id: 'source',
  goal_content: '整理周报',
  goal_status: 'running',
  tasks: [{ task_id: '1', subject: '汇总', description: '汇总', status: 'running' }],
};
const draft: GoalDraft = { entry: 'input', content: '下一步', docSchema: [[]], cite: '引用' };

async function setup(onGoalAction?: OnGoalAction) {
  const helper = markRaw(useChatHelper({ requestData: { urlPrefix: '/' }, protocol: new AGUIProtocol() }));
  helper.session.current.value = { sessionCode, sessionName: 'test' };
  helper.agent.info.value = {
    agentType: 'single',
    capabilities: { sessionSteer: true, goalProtocol: onGoalAction ? 3 : undefined },
  };
  const steer = vi.spyOn(helper.http.agent, 'steer').mockResolvedValue({ status: 202 });
  const save = vi.spyOn(helper.http.message, 'plusMessage').mockImplementation(async row => ({ ...row, id: 'saved' }));
  const stop = vi.spyOn(helper.http.message, 'stopChat').mockResolvedValue();
  vi.spyOn(helper.session, 'renameSession').mockResolvedValue(undefined);
  vi.spyOn(helper.http.session, 'getSession').mockImplementation(async code => ({
    sessionCode: code,
    sessionName: code,
  }));
  vi.spyOn(helper.http.message, 'getMessages').mockResolvedValue([]);
  vi.spyOn(helper.http.session, 'isResumeSession').mockResolvedValue(false);
  let stream!: ISSEConfig;
  vi.spyOn(helper.http.fetchClient, 'streamRequest').mockImplementation(async config => {
    stream = config;
    stream.onStart?.();
  });
  const wrapper = mount(ChatBot, {
    attachTo: document.body,
    props: {
      chatHelper: helper,
      enableModelSelect: false,
      errorToast: false,
      onGoalAction,
      requestOptions: { context: { env: 'prod' } },
    },
  });
  await flushPromises();
  const container = () => wrapper.getComponent(ChatContainer);
  const emit = (event: unknown) => stream.onMessage?.(event);
  const start = async () => {
    await helper.agent.streamRequest({ sessionCode });
    emit({ type: 'RUN_STARTED', runId: 'run1' });
  };
  const create = () => emit({ type: 'CUSTOM', name: 'goal', value: { messageId: 'goal1', content: goal } });
  const update = (patch: Partial<typeof goal>) =>
    emit({
      type: 'ACTIVITY_SNAPSHOT',
      messageId: 'goal1',
      activityType: 'goal',
      content: { ...goal, ...patch },
    });
  return { helper, wrapper, container, start, create, update, emit, steer, stop, save };
}

describe('ChatBot → ChatBusinessManager → helper → ChatContainer', () => {
  it.each([false, true])('普通和目标补充使用实际消息气泡，202 不核销，SSE 只保留一次正文 (goal=%s)', async active => {
    const h = await setup(active ? vi.fn<OnGoalAction>() : undefined);
    await h.start();
    if (active) h.create();
    await nextTick();
    const sending = h.container().props('onSendMessage')?.('补充说明', [[]]);
    expect(h.helper.message.list.value.at(-1)).toMatchObject({ loading: true, content: '补充说明' });
    await sending;
    await flushPromises();
    expect(h.container().props('pendingSteers')).toEqual([]);
    expect(h.wrapper.findAll('.ai-user-message')).toHaveLength(1);
    expect(h.wrapper.findAll('.ai-user-message-loading')).toHaveLength(1);
    expect(h.wrapper.find('.ai-goal-bar').exists()).toBe(active);
    expect(h.steer).toHaveBeenCalledTimes(1);
    const inputId = h.steer.mock.calls[0][0].message_id;
    h.emit({
      type: 'TEXT_MESSAGE_START',
      role: 'user',
      messageId: 'server',
      rawEvent: { data: { input_id: inputId } },
    });
    h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'server', delta: '补充说明' });
    h.emit({ type: 'TEXT_MESSAGE_END', messageId: 'server' });
    await flushPromises();
    expect(h.wrapper.findAll('.ai-user-message')).toHaveLength(1);
    expect(h.wrapper.find('.ai-user-message-loading').exists()).toBe(false);
    expect(h.wrapper.get('.ai-user-message-content').text()).toBe('补充说明');
    expect(h.helper.message.list.value.at(-1)).toMatchObject({ messageId: 'server', loading: false });
    expect(h.save).not.toHaveBeenCalled();
    h.helper.agent.abortChat();
  });

  it('失败留在原气泡，重试不覆盖新草稿，停止不假装确认，移除不删历史', async () => {
    const h = await setup();
    await h.start();
    h.steer.mockRejectedValueOnce({ response: { status: 400 } });
    await h.container().props('onSendMessage')?.('失败的内容', [[]]);
    await flushPromises();
    expect(h.container().props('pendingSteers')).toEqual([]);
    expect(h.wrapper.findAll('.ai-user-message')).toHaveLength(1);
    expect(h.wrapper.find('.ai-user-message-tools').exists()).toBe(false);
    expect(h.wrapper.find('.ai-user-message-loading').exists()).toBe(false);
    const actions = () => h.wrapper.get('.ai-goal-pending-actions');
    expect(actions().text()).toContain('发送失败');
    h.container().vm.$emit('update:modelValue', '新草稿');
    await actions().get('button').trigger('click');
    await flushPromises();
    expect(h.steer).toHaveBeenCalledTimes(2);
    expect(h.steer.mock.calls[0][0].message_id).toBe(h.steer.mock.calls[1][0].message_id);
    expect(h.wrapper.findAll('.ai-user-message-loading')).toHaveLength(1);
    expect(h.container().props('modelValue')).toEqual([[{ type: 'text', text: '新草稿' }]]);
    await h.container().props('onStopSending')?.();
    await flushPromises();
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(actions().text()).toContain('尚未确认');
    expect(actions().text()).toContain('核对历史');
    await actions().findAll('button').at(-1)?.trigger('click');
    expect(h.helper.message.list.value.some(row => row.role === 'user')).toBe(false);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('快照恢复目标与用户标记；无命令能力只读，旧版本回放不重开已完成的目标', async () => {
    const h = await setup();
    await h.start();
    h.emit({
      type: 'MESSAGES_SNAPSHOT',
      messages: [
        { role: 'user', message_id: 'source', content: '整理周报', property: { goal_mode: true }, status: 'complete' },
        { role: 'activity', activity_type: 'goal', message_id: 'goal1', content: goal, status: 'complete' },
      ],
    });
    await flushPromises();
    expect(h.container().props('onGoalAction')).toBeUndefined();
    expect(h.wrapper.find('.ai-goal-badge').exists()).toBe(true);
    expect(h.wrapper.find('.ai-goal-bar').exists()).toBe(true);
    expect(h.wrapper.find('.ai-goal-edit').exists()).toBe(false);
    h.update({ revision: 3, goal_status: 'completed' });
    h.update({ revision: 2, goal_status: 'paused' });
    h.create();
    await nextTick();
    expect(h.helper.message.list.value).toHaveLength(2);
    expect(h.helper.message.list.value[1].content).toMatchObject({ revision: 3, goal_status: 'completed' });
    expect(h.wrapper.find('.ai-goal-bar').exists()).toBe(false);
    h.helper.agent.abortChat();
  });

  it('从会话历史恢复时只展示真实活动；切换、取消、再恢复不回写活动或根据用户标签创建活动', async () => {
    const h = await setup(vi.fn<OnGoalAction>());
    await h.start();
    h.create();
    const history = [...h.helper.message.list.value];
    vi.mocked(h.helper.http.message.getMessages).mockImplementation(async code =>
      code === sessionCode ? history : [],
    );
    await h.helper.session.chooseSession('s2');
    await flushPromises();
    expect(h.wrapper.find('.ai-goal-bar').exists()).toBe(false);
    await h.helper.session.chooseSession(sessionCode);
    await flushPromises();
    expect(h.wrapper.find('.ai-goal-bar').exists()).toBe(true);
    expect(h.helper.message.list.value).toHaveLength(1);
    await h.start();
    h.update({ revision: 2, goal_status: 'cancelled' });
    await flushPromises();
    expect(h.wrapper.find('.ai-goal-bar').exists()).toBe(false);
    h.emit({
      type: 'MESSAGES_SNAPSHOT',
      messages: [
        {
          role: 'user',
          message_id: 'source',
          content: '标签不是指令',
          property: { goal_mode: true },
          status: 'complete',
        },
      ],
    });
    await flushPromises();
    expect(h.wrapper.find('.ai-goal-bar').exists()).toBe(false);
    expect(h.wrapper.find('.ai-goal-badge').exists()).toBe(true);
    expect(h.save).not.toHaveBeenCalled();
    h.helper.agent.abortChat();
  });

  it('普通发送不经 Goal；消息区和输入区停止在有能力的目标下均只触发暂停意图', async () => {
    const handler = vi.fn<OnGoalAction>().mockResolvedValue(true);
    const h = await setup(handler);
    await h.container().props('onSendMessage')?.('普通提问', [[]]);
    h.emit({ type: 'RUN_STARTED', runId: 'run1' });
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.save.mock.calls[0][0].content).toBe('普通提问');
    expect(handler).not.toHaveBeenCalled();
    h.create();
    await flushPromises();
    await h.wrapper.get('[aria-label="暂停目标"]').trigger('click');
    await flushPromises();
    await h.wrapper
      .findAll('.ai-scroll-btn')
      .find(button => button.text() === '停止生成')
      ?.trigger('click');
    await flushPromises();
    expect(handler.mock.calls.map(([action]) => action.kind)).toEqual(['pause', 'pause']);
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.helper.agent.isChatting.value).toBe(true);
    h.helper.agent.abortChat();
  });

  it('宿主显式接管 Goal 命令，拒绝/异常不产生本地目标；发送和暂停复用业务层且幂等', async () => {
    const handler = vi.fn<OnGoalAction>().mockReturnValue(false);
    const h = await setup(handler);
    const dispatch = h.container().props('onGoalAction')!;
    const create: GoalAction = { kind: 'create', draft };
    expect(await dispatch(create)).toBe(false);
    expect(handler.mock.calls[0][1]).toMatchObject({
      sessionCode,
      input: {
        content: '下一步',
        property: { goal_mode: true, extra: { cite: '引用', context: [{ __key: 'env', __value: 'prod' }] } },
      },
    });
    expect(h.helper.message.list.value).toEqual([]);
    handler.mockRejectedValueOnce(new Error('command failed'));
    await expect(dispatch(create)).rejects.toThrow('command failed');
    expect(h.save).not.toHaveBeenCalled();
    await h.start();
    h.create();
    await nextTick();
    const message = h.container().props('messages')[0] as Extract<GoalAction, { kind: 'edit' }>['message'];
    const actions: GoalAction[] = [
      { kind: 'edit', message, content: '新的目标' },
      { kind: 'switch', message, draft },
      { kind: 'delete', message },
      { kind: 'exit', message, draft },
    ];
    handler.mockImplementation(async (action, context) => {
      if (action.kind === 'exit') await Promise.all([context.send?.(), context.send?.()]);
      if (action.kind === 'pause') await Promise.all([context.stop(), context.stop()]);
      return true;
    });
    for (const action of actions) expect(await dispatch(action)).toBe(true);
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(h.steer.mock.calls[0][0].property).not.toHaveProperty('goal_mode');
    expect(h.helper.message.list.value[0].content).toEqual(goal);
    await h.wrapper.get('[aria-label="暂停目标"]').trigger('click');
    await flushPromises();
    expect(handler.mock.calls.at(-1)?.[0].kind).toBe('pause');
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.wrapper.emitted('stop')).toHaveLength(1);
    h.helper.session.current.value = { sessionCode: 's2', sessionName: 'new' };
    expect(await dispatch(create)).toBe(false);
    await h.wrapper.setProps({ renderMode: RenderMode.Share });
    expect(h.container().props('onGoalAction')).toBeUndefined();
  });
});
