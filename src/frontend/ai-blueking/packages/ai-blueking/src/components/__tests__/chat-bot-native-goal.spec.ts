import { markRaw, nextTick } from 'vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useChatHelper, type ISSEConfig } from '@blueking/chat-helper';
import { ChatContainer, ChatInput } from '@blueking/chat-x';
import ChatBot from '../chat-bot.vue';

enableAutoUnmount(afterEach);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const sessionCode = 's1';
const detail = {
  goal_id: 'g1',
  goal_version: 1,
  goal_content: '核对明细',
  goal_status: 'running',
  source_message_id: 'source',
  run_id: 'r1',
};
const { run_id, ...fields } = detail;
const snapshot = {
  ...fields,
  revision: 1,
  tasks: [{ task_id: '1', subject: '核对', description: '核对', status: 'in_progress' }],
};
type Body = Record<string, unknown>;
const response = (data: unknown, status = 200) =>
  new Response(JSON.stringify({ code: 0, data }), { status, headers: { 'Content-Type': 'application/json' } });
const receipt = (body: Body, status = 'applied') =>
  response(
    {
      session_code: sessionCode,
      command_id: body.command_id,
      goal_id: 'g1',
      goal_version: 1,
      run_id,
      status,
    },
    status === 'accepted' ? 202 : 200,
  );

async function setup(options: { info?: typeof detail; protocol?: unknown; history?: Body[] } = {}) {
  const helper = markRaw(useChatHelper({ requestData: { urlPrefix: '/api/' } }));
  const calls: { url: string; body: Body }[] = [];
  const streams: ISSEConfig[] = [];
  const control = vi.fn<(body: Body) => Promise<Response>>(async body => receipt(body));
  const steer = vi.fn<(body: Body) => Promise<Response>>(async body => response({ message_id: body.message_id }, 202));
  const save = vi.fn<(body: Body) => Promise<Response>>(async body =>
    response({ ...body, id: '1', message_id: 'source' }),
  );
  const session = { session_name: '测试', session_code: sessionCode, session_property: { goal_info: options.info } };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, config: RequestInit) => {
      const body: Body = config.body ? JSON.parse(String(config.body)) : {};
      calls.push({ url, body });
      if (url === '/api/agent/info/')
        return response({
          agent_type: 'single',
          capabilities: {
            goal_protocol: 'protocol' in options ? options.protocol : 3,
            session_steer: true,
          },
        });
      if (url === '/api/session/s1/') return response(session);
      if (url === '/api/session/s2/') return response({ session_code: 's2', session_name: '其他' });
      if (url.startsWith('/api/session_content/content/')) return response(options.history ?? []);
      if (url === '/api/session_content/') return save(body);
      if (url === '/api/chat_steer/') return steer(body);
      if (url === '/api/session_content/stop/') return control(body);
      if (url.includes('rename')) return response(session);
      throw new Error(`Unexpected request ${url}`);
    }),
  );
  vi.spyOn(helper.http.fetchClient, 'streamRequest').mockImplementation(async config => {
    streams.push(config);
    calls.push({ url: `/api/${config.url}`, body: JSON.parse(JSON.stringify(config.data)) });
    config.onStart?.();
  });
  await helper.agent.getAgentInfo();
  await helper.session.chooseSession(sessionCode);
  const wrapper = mount(ChatBot, {
    attachTo: document.body,
    props: { chatHelper: helper, enableModelSelect: false, enableSteer: true, errorToast: false },
  });
  await flushPromises();
  const container = () => wrapper.getComponent(ChatContainer);
  const input = () => wrapper.getComponent(ChatInput);
  const emit = (event: unknown) => streams.at(-1)?.onMessage?.(event);
  const frame = (content: Body = snapshot, messageId = 'm1') =>
    emit({ type: 'ACTIVITY_SNAPSHOT', messageId, activityType: 'goal', replace: true, content });
  const start = () => emit({ type: 'RUN_STARTED', runId: run_id });
  const choose = async (content: string) => {
    container().vm.$emit('update:modelValue', content);
    await nextTick();
    wrapper
      .getComponent({ name: 'InputMenu' })
      .vm.$emit('select', { id: '__built_in_goal__', type: 'goal', name: '目标' });
    await nextTick();
  };
  const edit = async (content: string) => {
    await wrapper.get('.ai-goal-edit').trigger('click');
    await wrapper.get('.ai-goal-editor textarea').setValue(content);
    await wrapper.get('.ai-goal-editor .ai-goal-primary').trigger('click');
    await flushPromises();
  };
  const sent = () =>
    calls.filter(call => /\/(session_content(?:\/stop)?|chat_steer|chat_completion)\/$/.test(call.url));
  return {
    helper,
    wrapper,
    input,
    container,
    calls,
    start,
    emit,
    frame,
    choose,
    edit,
    control,
    save,
    steer,
    sent,
    streams,
    session,
  };
}

describe('Goal v3.3 内置命令（不传宿主回调）', () => {
  it('只传 URL 和会话号即可由小鲸自行初始化 helper，恢复并删除已暂停目标', async () => {
    const session = {
      session_name: '测试',
      session_code: sessionCode,
      session_property: { goal_info: { ...detail, goal_status: 'paused' } },
    };
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, config: RequestInit) => {
        const path = new URL(url, 'https://mock.invalid').pathname;
        calls.push(path);
        if (path === '/api/agent/info/') return response({ agent_type: 'single', capabilities: { goal_protocol: 3 } });
        if (path === '/api/session/') return response([session]);
        if (path === '/api/session/s1/') return response(session);
        if (path === '/api/session_content/content/') return response([]);
        if (path === '/api/session_content/stop/') {
          const body: Body = JSON.parse(String(config.body));
          expect(body).toEqual({
            session_code: sessionCode,
            action: 'cancel_goal',
            goal_id: 'g1',
            expected_goal_version: 1,
            run_id,
            command_id: expect.any(String),
          });
          return receipt(body);
        }
        throw new Error(`Unexpected request ${url}`);
      }),
    );
    const wrapper = mount(ChatBot, {
      attachTo: document.body,
      props: {
        url: 'https://mock.invalid/api/',
        sessionCode,
        enableModelSelect: false,
        errorToast: false,
      },
    });
    await flushPromises();
    expect(wrapper.get('.ai-goal-text').text()).toBe(detail.goal_content);
    await wrapper.get('.ai-goal-delete').trigger('click');
    await wrapper.get('.ai-goal-confirm .ai-goal-primary').trigger('click');
    await flushPromises();
    expect(wrapper.find('.ai-goal-bar').exists()).toBe(false);
    expect(calls.filter(url => url === '/api/session_content/stop/')).toHaveLength(1);
    expect(calls).not.toContain('/api/chat_completion/');
    expect(calls).not.toContain('/api/session_content/');
  });

  it.each([undefined, '3', true, 2, 4])('能力 %s 不开放命令且普通停止不变，仍能读摘要', async protocol => {
    const h = await setup({ protocol, info: detail });
    expect(h.container().props('onGoalAction')).toBeUndefined();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe(detail.goal_content);
    expect(h.wrapper.find('.ai-goal-edit').exists()).toBe(false);
    await h.helper.agent.streamRequest({ sessionCode });
    h.start();
    await h.container().props('onStopSending')?.();
    expect(h.control.mock.calls[0][0]).toEqual({ session_code: sessionCode });
    expect(h.sent()[0].body.execute_kwargs).not.toHaveProperty('goal_mode');
  });

  it('菜单新建先存布尔标记再 start，无重复 input；卡片只由 SSE 推进且不会写历史', async () => {
    const h = await setup();
    await h.choose('核对明细');
    expect(await h.input().vm.triggerSendMessage()).toBe(true);
    await flushPromises();
    expect(h.sent().map(item => item.url)).toEqual(['/api/session_content/', '/api/chat_completion/']);
    expect(h.sent()[0].body).toMatchObject({
      session_code: sessionCode,
      role: 'user',
      status: 'complete',
      content: '核对明细',
      property: { goal_mode: true },
    });
    expect(h.sent()[1].body.execute_kwargs).toEqual({
      stream: true,
      stream_mode: 'start',
      persist_input: false,
      goal_mode: 'enable',
    });
    expect(h.sent()[1].body).not.toHaveProperty('input');
    expect(h.sent()[1].body).not.toHaveProperty('source_message_id');
    expect(h.wrapper.emitted('send-message')).toEqual([['核对明细']]);
    expect(h.wrapper.find('.ai-goal-bar').exists()).toBe(false);
    expect(h.wrapper.find('.ai-goal-badge').exists()).toBe(true);
    h.start();
    h.frame();
    await flushPromises();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe(detail.goal_content);
    expect(h.wrapper.find('.ai-goal-progress').exists()).toBe(true);
    expect(h.helper.message.list.value.map(row => row.role)).toEqual(['user']);
    h.frame({ ...snapshot, revision: 3, goal_status: 'completed' });
    h.frame({ ...snapshot, revision: 2 });
    await nextTick();
    expect(h.wrapper.find('.ai-goal-bar').exists()).toBe(false);
    expect(h.helper.goal.goalInfo.value?.goalStatus).toBe('completed');
  });

  it('只有摘要时接管 running；普通补充与目标编辑同文乱序使用独立回显键，不提前换卡', async () => {
    const h = await setup({ info: detail });
    expect(h.sent()[0].body.execute_kwargs).toEqual({ stream: true, stream_mode: 'attach', persist_input: false });
    expect(h.wrapper.find('.ai-goal-progress').exists()).toBe(false);
    expect(h.helper.message.list.value).toEqual([]);
    expect(h.helper.goal.cards.value).toEqual({});
    h.start();
    await h.container().props('onSendMessage')?.('新目标', [[]]);
    await h.edit('新目标');
    expect(h.steer).toHaveBeenCalledTimes(2);
    const [plain, edit] = h.steer.mock.calls.map(([body]) => body);
    expect(plain).not.toHaveProperty('goal_id');
    expect(plain.execute_kwargs).not.toHaveProperty('goal_mode');
    expect(edit).toMatchObject({
      goal_id: 'g1',
      session_code: sessionCode,
      input: '新目标',
      message_id: expect.any(String),
    });
    expect(edit.property ?? {}).not.toHaveProperty('goal_mode');
    expect(edit.execute_kwargs).toEqual({
      stream: true,
      stream_mode: 'start',
      goal_mode: 'enable',
      persist_input: true,
    });
    expect(h.wrapper.get('.ai-goal-text').text()).toBe(detail.goal_content);
    expect(h.wrapper.findAll('.ai-user-message-loading')).toHaveLength(2);
    h.frame({ ...snapshot, goal_status: 'cancelled', reason: 'revised', revision: 2 });
    await nextTick();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe(detail.goal_content);
    for (const [body, id] of [
      [edit, 'u2'],
      [plain, 'u3'],
    ] as const) {
      h.emit({
        type: 'TEXT_MESSAGE_START',
        role: 'user',
        messageId: id,
        rawEvent: { data: { input_id: body.message_id } },
      });
      h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: id, delta: '新目标' });
      h.emit({ type: 'TEXT_MESSAGE_END', messageId: id });
    }
    h.frame({ ...snapshot, goal_version: 2, source_message_id: 'u2', goal_content: '新目标' }, 'm2');
    h.frame({ ...snapshot, revision: 12 }, 'm1');
    await flushPromises();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('新目标');
    expect(h.wrapper.findAll('.ai-user-message-loading')).toHaveLength(0);
    expect(h.wrapper.findAll('.ai-user-message')).toHaveLength(2);
    expect(h.wrapper.findAll('.ai-goal-badge')).toHaveLength(1);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('202 暂停不封流；同键 applied 后才暂停，暂停编辑复用旧执行绑定', async () => {
    const h = await setup({ info: detail });
    h.start();
    h.control.mockImplementationOnce(async body => receipt(body, 'accepted'));
    await h.wrapper.get('[aria-label="暂停目标"]').trigger('click');
    await flushPromises();
    expect(h.helper.goal.goalInfo.value?.goalStatus).toBe('running');
    expect(h.helper.agent.isChatting.value).toBe(true);
    const command = h.control.mock.calls[0][0];
    expect(command).toEqual({
      session_code: sessionCode,
      action: 'pause_goal',
      goal_id: 'g1',
      expected_goal_version: 1,
      run_id,
      command_id: expect.any(String),
    });
    await vi.waitFor(() => expect(h.helper.goal.goalInfo.value?.goalStatus).toBe('paused'));
    expect(h.control.mock.calls[1][0]).toEqual(command);
    expect(h.helper.agent.isChatting.value).toBe(false);
    await h.edit('新计划');
    expect(h.save.mock.calls[0][0]).toMatchObject({ content: '新计划', property: { goal_mode: true } });
    expect(h.sent().at(-1)?.body.execute_kwargs).toEqual({
      stream: true,
      stream_mode: 'start',
      goal_mode: 'enable',
      persist_input: false,
      goal_id: 'g1',
      expected_goal_version: 1,
      previous_run_id: run_id,
    });
    expect(h.steer).not.toHaveBeenCalled();
  });

  it('删除必须确认回执归属；不匹配不清卡，重试仍用同键，迟到旧快照不恢复', async () => {
    const h = await setup({ info: detail });
    h.start();
    h.frame();
    h.control.mockImplementationOnce(async body => receipt({ ...body, command_id: 'foreign' }));
    const remove = async () => {
      await h.wrapper.get('.ai-goal-delete').trigger('click');
      await h.wrapper.get('.ai-goal-confirm .ai-goal-primary').trigger('click');
      await flushPromises();
    };
    await remove();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe(detail.goal_content);
    expect(h.wrapper.get('[role="alert"]').text()).toContain('目标操作失败');
    await remove();
    expect(h.control.mock.calls[1][0]).toEqual(h.control.mock.calls[0][0]);
    expect(h.control.mock.calls[0][0].action).toBe('cancel_goal');
    h.frame({ ...snapshot, revision: 3 });
    await nextTick();
    expect(h.wrapper.find('.ai-goal-bar').exists()).toBe(false);
    expect(h.helper.goal.cards.value).toEqual({});
  });

  it('删除确认期间即使目标版本不变，更换了 run 也要重新确认', async () => {
    const h = await setup({ info: detail });
    h.start();
    await h.wrapper.get('.ai-goal-delete').trigger('click');
    expect(h.wrapper.find('.ai-goal-confirm').exists()).toBe(true);
    h.emit({ type: 'RUN_STARTED', runId: 'r2' });
    await flushPromises();
    expect(h.wrapper.find('.ai-goal-confirm').exists()).toBe(false);
    expect(h.control).not.toHaveBeenCalled();
  });

  it('暂停帧早于 EOF 时暂停编辑等待旧流关闭，不额外 steer', async () => {
    const h = await setup({ info: detail });
    h.start();
    h.frame({ ...snapshot, goal_status: 'paused' });
    await flushPromises();
    await h.edit('补充目标');
    expect(h.save).not.toHaveBeenCalled();
    h.emit({ type: 'RUN_FINISHED', runId: 'stopped' });
    h.streams[0].onDone?.();
    await flushPromises();
    expect(h.steer).not.toHaveBeenCalled();
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.sent().at(-1)?.body.execute_kwargs).toMatchObject({ previous_run_id: run_id, goal_mode: 'enable' });
  });

  it('切换必须先确认取消再建；会话已切走时不建新消息', async () => {
    const h = await setup({ info: detail });
    let resolve!: () => void;
    h.control.mockImplementationOnce(
      body =>
        new Promise(done => {
          resolve = () => done(receipt(body));
        }),
    );
    await h.choose('切换任务');
    const submission = h.input().vm.triggerSendMessage();
    await nextTick();
    await h.wrapper.get('.ai-goal-confirm .ai-goal-primary').trigger('click');
    await flushPromises();
    expect(h.save).not.toHaveBeenCalled();
    await h.helper.session.chooseSession('s2');
    resolve();
    expect(await submission).toBe(false);
    expect(h.save).not.toHaveBeenCalled();
    expect(h.helper.goal.goalInfo.value).toBeNull();
  });

  it('暂停时切换取消成功后只保存一次新目标', async () => {
    const h = await setup({ info: { ...detail, goal_status: 'paused' } });
    expect(h.streams).toHaveLength(0);
    await h.choose('切换任务');
    const submission = h.input().vm.triggerSendMessage();
    await nextTick();
    await h.wrapper.get('.ai-goal-confirm .ai-goal-primary').trigger('click');
    expect(await submission).toBe(true);
    expect(h.sent().map(row => row.url)).toEqual([
      '/api/session_content/stop/',
      '/api/session_content/',
      '/api/chat_completion/',
    ]);
    expect(h.control.mock.calls[0][0].action).toBe('cancel_goal');
    expect(h.sent()[2].body.execute_kwargs).toEqual({
      stream: true,
      stream_mode: 'start',
      persist_input: false,
      goal_mode: 'enable',
    });
  });

  it.each(['paused', 'running'])('退出 %s 在下一条普通消息发送 cancel，只有 steer 绑定目标', async goal_status => {
    const h = await setup({ info: { ...detail, goal_status } });
    if (goal_status === 'running') h.start();
    await h.wrapper.get('.ai-goal-tag button').trigger('click');
    h.container().vm.$emit('update:modelValue', '普通问题');
    await nextTick();
    expect(h.save).not.toHaveBeenCalled();
    expect(await h.input().vm.triggerSendMessage()).toBe(true);
    const { body } = h.sent().at(-1)!;
    expect(body.execute_kwargs).toMatchObject({ goal_mode: 'cancel', persist_input: goal_status === 'running' });
    if (goal_status === 'running') {
      expect(body.goal_id).toBe('g1');
      expect(h.save).not.toHaveBeenCalled();
    } else {
      expect(body).not.toHaveProperty('goal_id');
      expect(h.save.mock.calls[0][0].property ?? {}).not.toHaveProperty('goal_mode');
    }
  });

  it('保存失败不启动，编辑冲突不能降级为普通对话', async () => {
    const h = await setup();
    h.save.mockResolvedValueOnce(response({}, 400));
    await h.choose('核对明细');
    expect(await h.input().vm.triggerSendMessage()).toBe(false);
    expect(h.streams).toHaveLength(0);
    await h.helper.agent.streamRequest({ sessionCode });
    h.start();
    h.frame();
    await nextTick();
    h.steer.mockResolvedValueOnce(new Response(JSON.stringify({ code: 'GOAL_CONFLICT' }), { status: 409 }));
    await h.edit('发生冲突');
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.streams).toHaveLength(1);
    expect(h.wrapper.get('.ai-goal-text').text()).toBe(detail.goal_content);
  });

  it.each(['paused', 'completed', 'changed'])('特定 409 等到 EOF 后只给原目标的 paused 补发：%s', async state => {
    const h = await setup({ info: detail });
    h.start();
    h.steer.mockResolvedValueOnce(new Response(JSON.stringify({ code: 'STEER_RUN_ENDED' }), { status: 409 }));
    await h.edit('修改后目标');
    expect(h.save).not.toHaveBeenCalled();
    h.session.session_property.goal_info = {
      ...detail,
      goal_status: state === 'completed' ? 'completed' : 'paused',
      run_id: state === 'changed' ? 'r2' : run_id,
    };
    h.emit({ type: 'RUN_FINISHED', runId: run_id });
    await flushPromises();
    expect(h.save).not.toHaveBeenCalled();
    h.streams[0].onDone?.();
    await flushPromises();
    expect(h.wrapper.find('.ai-user-message-loading').exists()).toBe(false);
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(h.save).toHaveBeenCalledTimes(state === 'paused' ? 1 : 0);
    expect(h.calls.filter(row => row.url === '/api/session/s1/')).toHaveLength(2);
    expect(h.streams).toHaveLength(state === 'paused' ? 2 : 1);
    if (state === 'paused') {
      expect(h.save.mock.calls[0][0]).toMatchObject({ content: '修改后目标', property: { goal_mode: true } });
      expect(h.sent().at(-1)?.body.execute_kwargs).toEqual({
        stream: true,
        stream_mode: 'start',
        goal_mode: 'enable',
        persist_input: false,
        goal_id: 'g1',
        expected_goal_version: 1,
        previous_run_id: run_id,
      });
      expect(h.wrapper.findAll('.ai-user-message')).toHaveLength(1);
    }
  });

  it('202 不得假设生效：同键重发次数有限，读回仍未取消时不启动新目标', async () => {
    const h = await setup({ info: detail });
    h.start();
    h.control.mockImplementation(async body =>
      response(
        {
          goal_id: 'g1',
          goal_version: 1,
          command_id: body.command_id,
          status: 'applied',
        },
        202,
      ),
    );
    await h.choose('新目标');
    const submission = h.input().vm.triggerSendMessage();
    await nextTick();
    await h.wrapper.get('.ai-goal-confirm .ai-goal-primary').trigger('click');
    expect(await submission).toBe(false);
    expect(h.control.mock.calls).toEqual(Array(3).fill(h.control.mock.calls[0]));
    expect(h.calls.filter(row => row.url === '/api/session/s1/')).toHaveLength(2);
    expect(h.wrapper.get('[role="alert"]').text()).toContain('目标操作失败');
    expect(h.wrapper.get('.ai-goal-text').text()).toBe(detail.goal_content);
    expect(h.save).not.toHaveBeenCalled();
    expect(h.helper.agent.isChatting.value).toBe(true);
  });

  it.each([
    { run_id: 'other' },
    { session_code: 's2' },
    { goal_id: 'g2' },
    { goal_version: 2 },
    { status: 'rejected' },
  ])('消息区停止校验暂停回执：%j', async override => {
    const h = await setup({ info: detail });
    h.start();
    h.emit({ type: 'TEXT_MESSAGE_START', role: 'assistant', messageId: 'a1' });
    h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'a1', delta: '正在核对' });
    await flushPromises();
    h.control.mockImplementation(async body =>
      response({
        command_id: body.command_id,
        status: 'applied',
        goal_id: 'g1',
        goal_version: 1,
        ...override,
      }),
    );
    await h.wrapper
      .findAll('.ai-scroll-btn')
      .find(button => button.text() === '停止生成')!
      .trigger('click');
    await flushPromises();
    expect(h.control).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'pause_goal' }));
    expect(h.helper.goal.goalInfo.value?.goalStatus).toBe('running');
    expect(h.helper.agent.isChatting.value).toBe(true);
  });

  it('摘要接管失败只读回一次详情并复核状态；同会话重选重新加载摘要', async () => {
    const h = await setup({ info: detail });
    h.session.session_property.goal_info = { ...detail, goal_status: 'failed' };
    h.streams[0].onError?.(new Error('No active or replayable stream'));
    await flushPromises();
    expect(h.calls.filter(row => row.url === '/api/session/s1/')).toHaveLength(2);
    expect(h.helper.goal.goalInfo.value?.goalStatus).toBe('failed');
    expect(h.helper.agent.isChatting.value).toBe(false);
    h.session.session_property.goal_info = {
      ...detail,
      goal_status: 'paused',
      goal_version: 2,
      goal_content: '修改后目标',
    };
    await h.helper.session.chooseSession(sessionCode);
    await flushPromises();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('修改后目标');
    expect(h.streams).toHaveLength(1);
  });

  it('不采纳跨会话、跨执行、增量或旧版本帧，MESSAGES_SNAPSHOT 不覆盖运行时任务', async () => {
    const h = await setup({ info: detail });
    h.start();
    h.frame();
    for (const extra of [
      { rawEvent: { data: { session_code: 's2' } } },
      { rawEvent: { data: { run_id: 'r2' } } },
      { replace: false },
    ]) {
      h.emit({
        type: 'ACTIVITY_SNAPSHOT',
        activityType: 'goal',
        messageId: 'm1',
        replace: true,
        content: { ...snapshot, revision: 2, goal_status: 'completed' },
        ...extra,
      });
    }
    h.emit({ type: 'MESSAGES_SNAPSHOT', messages: [] });
    h.emit({ type: 'RUN_FINISHED', runId: 'other' });
    await flushPromises();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe(detail.goal_content);
    expect(h.helper.goal.cards.value.m1.content).toMatchObject({ revision: 1, tasks: [{ status: 'running' }] });
    expect(h.helper.goal.goalInfo.value?.runId).toBe(run_id);
    expect(h.helper.message.list.value).toEqual([]);
    h.frame({ ...snapshot, revision: 2, goal_status: 'cancelled', reason: 'mode_cancelled' });
    h.frame({ ...snapshot, revision: 5 });
    await nextTick();
    expect(h.wrapper.find('.ai-goal-bar').exists()).toBe(false);
    expect(h.helper.goal.cards.value).toEqual({});
  });

  it('空目标只投影真实任务，过滤 deleted 与私有字段，补齐 END 回显标签', async () => {
    const h = await setup();
    await h.helper.agent.streamRequest({ sessionCode });
    h.start();
    h.emit({ type: 'TEXT_MESSAGE_START', role: 'user', messageId: 'u' });
    h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'u', delta: '核对明细' });
    h.emit({
      type: 'TEXT_MESSAGE_END',
      messageId: 'u',
      rawEvent: { data: { message: { property: { goal_mode: true } } } },
    });
    h.frame({
      ...snapshot,
      goal_content: '',
      tasks: [{ ...snapshot.tasks[0], metadata: 'private' }, { status: 'deleted' }],
    });
    await flushPromises();
    expect(h.helper.goal.goalInfo.value).toBeNull();
    expect(h.helper.message.list.value).toHaveLength(1);
    expect(h.wrapper.findAll('.ai-goal-task')).toHaveLength(1);
    expect(h.wrapper.find('.ai-goal-bar').exists()).toBe(false);
    expect(h.wrapper.find('.ai-goal-badge').exists()).toBe(true);
    expect(h.helper.goal.cards.value.m1.content.tasks[0]).not.toHaveProperty('metadata');
    expect(h.save).not.toHaveBeenCalled();
  });

  it('小写 goal 只有实时卡时，重连和重复快照不新增活动历史或重复渲染', async () => {
    const h = await setup({ info: detail });
    h.start();
    expect(h.wrapper.find('.ai-goal-progress').exists()).toBe(false);
    h.frame();
    await flushPromises();
    expect(h.wrapper.findAll('.ai-goal-progress')).toHaveLength(1);
    expect(h.helper.message.list.value).toEqual([]);
    await h.helper.agent.streamRequest({ sessionCode, isReconnect: true, streamMode: 'attach' });
    expect(h.streams).toHaveLength(2);
    h.emit({ type: 'RUN_STARTED', runId: run_id, resume_replay: true });
    h.emit({ type: 'MESSAGES_SNAPSHOT', messages: [] });
    h.frame({ ...snapshot, revision: 3 });
    h.frame({ ...snapshot, revision: 2, goal_status: 'completed' });
    h.frame({ ...snapshot, revision: 3 });
    await flushPromises();
    expect(h.wrapper.findAll('.ai-goal-progress')).toHaveLength(1);
    expect(h.wrapper.findAll('.ai-goal-bar')).toHaveLength(1);
    expect(h.container().props('messages')).toEqual([]);
    expect(h.helper.message.list.value).toEqual([]);
    expect(Object.keys(h.helper.goal.cards.value)).toEqual(['m1']);
    expect(h.helper.goal.activeCard.value).toMatchObject({ activityType: 'goal', content: { revision: 3 } });
    expect(h.save).not.toHaveBeenCalled();
  });

  it.each([true, false])('小写 goal 兼容原有历史，实时快照仅覆盖展示；任务组=%s', async taskOnly => {
    const content = {
      ...snapshot,
      goal_content: taskOnly ? '' : detail.goal_content,
      tasks: [{ ...snapshot.tasks[0], status: 'running' }],
      revision: 4,
    };
    const history = [{ role: 'activity', activity_type: 'goal', message_id: 'm1', status: 'complete', content }];
    const h = await setup({ info: taskOnly ? undefined : detail, history });
    if (taskOnly) await h.helper.agent.streamRequest({ sessionCode });
    h.start();
    const selector = taskOnly ? '.ai-goal-task' : '.ai-goal-progress';
    expect(h.wrapper.findAll(selector)).toHaveLength(1);
    h.frame({ ...content, revision: 2, goal_status: 'completed' });
    expect(h.helper.goal.activeCard.value).toBeUndefined();
    const update = { ...content, revision: 5, tasks: [{ ...snapshot.tasks[0], subject: '新任务' }] };
    h.frame(update);
    await h.helper.agent.streamRequest({ sessionCode, isReconnect: true, streamMode: 'attach' });
    h.emit({ type: 'MESSAGES_SNAPSHOT', messages: history });
    h.frame(update);
    await flushPromises();
    expect(h.wrapper.findAll(selector)).toHaveLength(1);
    expect(h.wrapper.findAll('.ai-goal-bar')).toHaveLength(taskOnly ? 0 : 1);
    expect(h.helper.message.list.value).toHaveLength(1);
    expect(h.helper.message.list.value[0]).toMatchObject({ activityType: 'goal', content: { revision: 4 } });
    expect(h.helper.goal.activeCard.value).toMatchObject({ activityType: 'goal', content: { revision: 5 } });
    expect(h.container().props('messages')).toHaveLength(1);
    if (taskOnly) expect(h.wrapper.get(selector).text()).toContain('新任务');
    expect(h.save).not.toHaveBeenCalled();
  });
});
