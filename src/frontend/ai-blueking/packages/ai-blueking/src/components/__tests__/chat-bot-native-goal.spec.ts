import { markRaw, nextTick } from 'vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useChatHelper, type ISSEConfig } from '@blueking/chat-helper';
import { ChatContainer, ChatInput } from '@blueking/chat-x';
import ChatBot from '../chat-bot.vue';

enableAutoUnmount(afterEach);
afterEach(() => {
  vi.useRealTimers();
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

async function setup(options: {
  info?: typeof detail;
  protocol?: unknown;
  history?: Body[];
  s2History?: Body[];
  requestOptions?: { context?: Record<string, string> };
} = {}) {
  const helper = markRaw(useChatHelper({ requestData: { urlPrefix: '/api/' } }));
  const calls: { url: string; body: Body }[] = [];
  const streams: ISSEConfig[] = [];
  const control = vi.fn<(body: Body) => Promise<Response>>(async body => receipt(body));
  const steer = vi.fn<(body: Body) => Promise<Response>>(async body => response({ message_id: body.message_id }, 202));
  const lastSave: { current?: Body } = {};
  const save = vi.fn<(body: Body) => Promise<Response>>(async body => {
    const property = body.property as Record<string, unknown> | undefined;
    const extra =
      property?.extra && typeof property.extra === 'object' && !Array.isArray(property.extra)
        ? { ...(property.extra as Record<string, unknown>) }
        : {};
    if (typeof property?.goal_mode === 'boolean' && extra.goal_mode === undefined) extra.goal_mode = property.goal_mode;
    const echoed = property ? { ...property, extra } : undefined;
    if (echoed) delete echoed.goal_mode;
    lastSave.current = { ...body, id: '1', message_id: 'source', ...(echoed ? { property: echoed } : {}) };
    return response(lastSave.current);
  });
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
      if (url === '/api/session/s2/')
        return response({
          session_code: 's2',
          session_name: '其他',
          ...(options.s2History ? { session_property: {} } : {}),
        });
      if (url.startsWith('/api/session_content/content/')) {
        const code = new URL(url, 'https://mock.invalid').searchParams.get('session_code');
        if (code === 's2' && options.s2History) return response(options.s2History);
        return response(options.history ?? []);
      }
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
    props: {
      chatHelper: helper,
      enableModelSelect: false,
      enableSteer: true,
      errorToast: false,
      requestOptions: options.requestOptions,
    },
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
    lastSave: () => lastSave.current,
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
    const h = await setup({ requestOptions: { context: { env: 'prod' } } });
    await h.choose('核对明细');
    expect(await h.input().vm.triggerSendMessage()).toBe(true);
    await flushPromises();
    expect(h.sent().map(item => item.url)).toEqual(['/api/session_content/', '/api/chat_completion/']);
    expect(h.sent()[0].body).toMatchObject({
      session_code: sessionCode,
      role: 'user',
      status: 'complete',
      content: '核对明细',
      property: { extra: { goal_mode: true, context: [{ __key: 'env', __value: 'prod' }] } },
    });
    expect(h.sent()[0].body.property).not.toHaveProperty('goal_mode');
    expect(h.lastSave()?.property).toMatchObject({
      extra: { goal_mode: true, context: [{ __key: 'env', __value: 'prod' }] },
    });
    expect(h.lastSave()?.property).not.toHaveProperty('goal_mode');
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

  it('历史 session_content 回包只带 extra.goal_mode，顶层没有该字段也能展示标记', async () => {
    const h = await setup({
      history: [
        {
          id: 1,
          message_id: 'source',
          role: 'user',
          status: 'complete',
          content: '核对明细',
          property: { extra: { goal_mode: true, context: [{ __key: 'env', __value: 'prod' }] } },
        },
      ],
    });
    const row = h.helper.message.list.value[0];
    expect(row.property?.extra).toMatchObject({
      goal_mode: true,
      context: [{ __key: 'env', __value: 'prod' }],
    });
    expect(h.wrapper.find('.ai-goal-badge').exists()).toBe(true);
  });

  it('编辑提交立即同步目标栏与唯一的 Loading 气泡，旧版进度和 202 不撤销展示', async () => {
    const h = await setup({ info: detail });
    h.start();
    h.frame();
    await flushPromises();
    const request = Promise.withResolvers<Response>();
    h.steer.mockReturnValueOnce(request.promise);
    await h.edit('核对本月明细');

    const text = () => h.wrapper.get('.ai-goal-text');
    expect(text().isVisible()).toBe(true);
    expect(text().text()).toBe('核对本月明细');
    expect(h.wrapper.findAll('.ai-user-message')).toHaveLength(1);
    expect(h.wrapper.get('.ai-user-message-content').text()).toBe('核对本月明细');
    expect(h.wrapper.findAll('.ai-user-message-loading')).toHaveLength(1);
    expect(h.wrapper.findAll('.ai-goal-badge')).toHaveLength(1);
    expect(h.helper.goal.goalInfo.value).toMatchObject({ goalContent: detail.goal_content, goalVersion: 1 });
    expect(h.container().props('goalView')?.current?.content.goal_content).toBe(detail.goal_content);

    h.frame({
      ...snapshot,
      revision: 2,
      tasks: [
        { ...snapshot.tasks[0], status: 'completed' },
        { ...snapshot.tasks[0], task_id: '2' },
      ],
    });
    await nextTick();
    expect(h.wrapper.get('.ai-goal-progress').text()).toBe('第 2 / 2 步');
    expect(text().text()).toBe('核对本月明细');
    request.resolve(response({ message_id: h.steer.mock.calls[0][0].message_id }, 202));
    await flushPromises();
    expect(h.wrapper.find('.ai-goal-editor').exists()).toBe(false);
    expect(h.wrapper.findAll('.ai-user-message-loading')).toHaveLength(1);
    expect(text().text()).toBe('核对本月明细');
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('只有摘要时接管 running；同文补充、revised 和用户回显不替代目标新版本', async () => {
    const h = await setup({ info: detail });
    expect(h.sent()[0].body.execute_kwargs).toEqual({ stream: true, stream_mode: 'attach', persist_input: false });
    expect(h.wrapper.find('.ai-goal-progress').exists()).toBe(false);
    expect(h.helper.message.list.value).toEqual([]);
    expect(h.helper.goal.cards.value).toEqual({});
    h.start();
    await h.container().props('onSendMessage')?.('新目标', [[]]);
    expect(h.wrapper.get('.ai-goal-text').text()).toBe(detail.goal_content);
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
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('新目标');
    expect(h.wrapper.findAll('.ai-user-message-loading')).toHaveLength(2);
    h.frame({ ...snapshot, goal_status: 'cancelled', reason: 'revised', revision: 2 });
    await nextTick();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('新目标');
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
    await flushPromises();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('新目标');
    expect(h.wrapper.findAll('.ai-user-message-loading')).toHaveLength(0);
    expect(h.wrapper.findAll('.ai-user-message')).toHaveLength(2);
    expect(h.wrapper.findAll('.ai-goal-badge')).toHaveLength(1);
    expect(h.helper.goal.goalInfo.value?.goalContent).toBe(detail.goal_content);
    h.frame({ ...snapshot, goal_version: 2, source_message_id: 'u2', goal_content: '服务端修订的目标' }, 'm2');
    h.frame({ ...snapshot, revision: 12 }, 'm1');
    await nextTick();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('服务端修订的目标');
    expect(h.save).not.toHaveBeenCalled();
  });

  it('新版本先于 HTTP 拒绝到达，迟到的失败不能回滚新目标', async () => {
    const h = await setup({ info: detail });
    h.start();
    const request = Promise.withResolvers<Response>();
    h.steer.mockReturnValueOnce(request.promise);
    await h.edit('客户端提交');
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('客户端提交');
    h.frame({ ...snapshot, goal_version: 2, source_message_id: 'u2', goal_content: '服务端目标' }, 'm2');
    await nextTick();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('服务端目标');
    request.resolve(response({}, 400));
    await flushPromises();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('服务端目标');
    expect(h.wrapper.find('.ai-goal-note.is-error').exists()).toBe(false);
  });

  it('宿主接管并拒绝编辑时撤销临时展示，不代替宿主发送', async () => {
    const h = await setup({ info: detail });
    h.start();
    const decision = Promise.withResolvers<boolean>();
    const handler = vi.fn(() => decision.promise);
    await h.wrapper.setProps({ onGoalAction: handler });
    await h.edit('交由宿主确认');
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('交由宿主确认');
    expect(handler).toHaveBeenCalledExactlyOnceWith(
      { kind: 'edit', message: { content: fields }, content: '交由宿主确认' },
      expect.objectContaining({ sessionCode }),
    );
    decision.resolve(false);
    await flushPromises();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe(detail.goal_content);
    expect(h.wrapper.get<HTMLTextAreaElement>('.ai-goal-editor textarea').element.value).toBe('交由宿主确认');
    expect(h.steer).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it('同一版连续编辑，第二次失败只撤销该次展示，重新读取的权威版本接管', async () => {
    const h = await setup({ info: detail });
    h.start();
    await h.edit('第一次修改');
    const request = Promise.withResolvers<Response>();
    h.steer.mockReturnValueOnce(request.promise);
    await h.edit('第二次修改');
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('第二次修改');
    request.resolve(response({}, 400));
    await flushPromises();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('第一次修改');
    expect(h.wrapper.get<HTMLTextAreaElement>('.ai-goal-editor textarea').element.value).toBe('第二次修改');
    expect(h.wrapper.findAll('.ai-user-message-loading')).toHaveLength(1);
    expect(h.wrapper.findAll('.ai-goal-pending-failed')).toHaveLength(1);
    h.session.session_property.goal_info = {
      ...detail,
      goal_version: 2,
      source_message_id: 'u2',
      goal_content: '详情恢复的目标',
    };
    await h.helper.goal.refresh(sessionCode);
    await nextTick();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('详情恢复的目标');
    expect(h.wrapper.find('.ai-goal-editor').exists()).toBe(false);
  });

  it('会话切走再切回，同一目标标识也不复用乐观正文，旧请求失败不污染新编辑', async () => {
    const h = await setup({ info: detail });
    h.start();
    const request = Promise.withResolvers<Response>();
    h.steer.mockReturnValueOnce(request.promise);
    await h.edit('切走前的修改');
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('切走前的修改');
    await h.helper.session.chooseSession('s2');
    await flushPromises();
    expect(h.wrapper.find('.ai-goal-bar').exists()).toBe(false);
    await h.helper.session.chooseSession(sessionCode);
    await flushPromises();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe(detail.goal_content);
    h.start();
    await h.edit('切回后的修改');
    request.resolve(response({}, 400));
    await flushPromises();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('切回后的修改');
    expect(h.wrapper.find('.ai-goal-note.is-error').exists()).toBe(false);
    await h.helper.session.chooseSession(sessionCode);
    await flushPromises();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe(detail.goal_content);
  });

  it('暂停编辑在保存请求完成前更新展示，保存失败恢复摘要和可重试的草稿', async () => {
    const h = await setup({ info: { ...detail, goal_status: 'paused' } });
    const request = Promise.withResolvers<Response>();
    h.save.mockReturnValueOnce(request.promise);
    await h.edit('暂停时修改');
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('暂停时修改');
    expect(h.wrapper.get('.ai-goal-status').text()).toBe('已暂停');
    expect(h.helper.goal.goalInfo.value?.goalContent).toBe(detail.goal_content);
    request.resolve(response({}, 400));
    await flushPromises();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe(detail.goal_content);
    expect(h.wrapper.get<HTMLTextAreaElement>('.ai-goal-editor textarea').element.value).toBe('暂停时修改');
    expect(h.steer).not.toHaveBeenCalled();
    expect(h.streams).toHaveLength(0);
  });

  it.each(['execute', 'text'])('8041 %s 暂停后，整包接管、重读与切回历史都保留原位和停止截面', async mode => {
    const history: Body[] = [];
    const h = await setup({ history, s2History: [] });
    await h.choose(detail.goal_content);
    await h.input().vm.triggerSendMessage();
    await flushPromises();
    const user = {
      id: 'tmp',
      role: 'user',
      content: detail.goal_content,
      message_id: 'source',
      status: 'complete',
      property: { extra: { goal_mode: true } },
    };
    h.emit({ type: 'MESSAGES_SNAPSHOT', messages: [user] });
    h.start();
    h.frame();
    h.emit({ type: 'THINKING_START' });
    h.emit({ type: 'THINKING_TEXT_MESSAGE_START' });
    h.emit({ type: 'THINKING_TEXT_MESSAGE_CONTENT', delta: '核对中' });
    h.emit({ type: 'THINKING_TEXT_MESSAGE_END' });
    h.emit({ type: 'THINKING_END' });
    const call = { toolCallId: 'tool1', toolCallName: 'execute' };
    if (mode === 'execute') {
      h.emit({ type: 'TOOL_CALL_START', ...call });
      h.emit({ type: 'TOOL_CALL_ARGS', ...call, delta: '{}' });
      h.emit({ type: 'TOOL_CALL_END', ...call });
    } else {
      h.emit({ type: 'TEXT_MESSAGE_START', role: 'assistant', messageId: 'a' });
      h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: '无题' });
    }
    await flushPromises();
    const header = () => h.wrapper.get('.ai-message-process-header-text');
    const tool = () => h.wrapper.get('.toolcall-header-title');
    const check = () => {
      const users = h.wrapper.findAll('.ai-user-message');
      expect(users).toHaveLength(1);
      expect(users[0].text()).toContain(detail.goal_content);
      expect(
        users[0].element.compareDocumentPosition(header().element) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(header().text()).toBe('已停止');
      if (mode === 'execute') {
        expect(tool().text()).toBe('调用工具 execute');
        expect(tool().classes()).not.toContain('is-loading');
        expect(h.wrapper.find('.toolcall-header-result').exists()).toBe(false);
      } else {
        expect(h.wrapper.get('.ai-assistant-message-content').text()).toBe('无题');
      }
      expect(h.wrapper.text()).not.toContain('后续输出');
    };
    expect(header().text()).toBe('处理中');
    if (mode === 'execute') expect(tool().text()).toBe('正在调用 execute');
    h.control.mockImplementation(async body => receipt(body, 'accepted'));
    await h.wrapper.get('[aria-label="暂停目标"]').trigger('click');
    await flushPromises();
    check();
    expect(h.wrapper.get('.ai-goal-status').text()).toBe('正在确认暂停');
    const paused = {
      ...snapshot,
      revision: 2,
      goal_status: 'paused',
      run_id,
      tasks: [{ ...snapshot.tasks[0], status: 'paused' }],
    };
    if (mode === 'execute') {
      h.emit({ type: 'TOOL_CALL_RESULT', ...call, messageId: 'result', content: '42' });
    } else {
      h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: '后续输出' });
      h.emit({ type: 'TEXT_MESSAGE_END', messageId: 'a' });
    }
    h.frame(paused);
    await flushPromises();
    check();
    const saved = [
      user,
      { role: 'activity', activity_type: 'goal', message_id: 'm1', status: 'success', content: paused },
      { role: 'reasoning', message_id: 'r', status: 'complete', content: ['核对中'] },
      ...(mode === 'execute'
        ? [
            {
              role: 'assistant',
              message_id: 'a',
              content: '',
              status: 'complete',
              tool_calls: [{ id: 'tool1', type: 'function', function: { name: 'execute', arguments: '{}' } }],
            },
            { role: 'tool', tool_call_id: 'tool1', message_id: 'result', content: '42', status: 'complete' },
          ]
        : [{ role: 'assistant', message_id: 'a', content: '无题后续输出', status: 'complete' }]),
      { role: 'assistant', message_id: 'late', content: '后续输出', status: 'complete' },
    ];
    h.emit({ type: 'MESSAGES_SNAPSHOT', messages: saved.slice(1) });
    await flushPromises();
    check();
    h.emit({ type: 'MESSAGES_SNAPSHOT', messages: saved });
    await flushPromises();
    expect(h.helper.message.list.value[0]).toMatchObject({ role: 'user', messageId: 'source' });
    expect(h.helper.message.list.value.at(-1)?.content).toBe('后续输出');
    check();
    h.emit({ type: 'RUN_FINISHED', runId: 'other', outcome: { type: 'success' } });
    h.streams[0].onDone?.();
    await flushPromises();
    check();
    history.push(
      ...saved.map((row, i) => ({
        ...row,
        id: i + 1,
        session_code: sessionCode,
        ...(i === 0 && {
          message_id: undefined,
          property: { ...user.property, builtin_property: { message_id: 'source' } },
        }),
      })),
    );
    await h.helper.message.getMessages(sessionCode);
    await flushPromises();
    expect(h.container().props('messages')[0].id).toBe(1);
    check();
    await h.helper.session.chooseSession('s2');
    await flushPromises();
    expect(h.wrapper.find('.ai-user-message').exists()).toBe(false);
    await h.helper.session.chooseSession(sessionCode);
    await flushPromises();
    check();
    expect(h.wrapper.get('.ai-goal-status').text()).toBe('已暂停');
    expect(h.control).toHaveBeenCalledTimes(1);
    expect(h.helper.agent.isChatting.value).toBe(false);
    expect(h.wrapper.vm.isGenerating).toBe(false);
    h.save.mockImplementationOnce(async body => response({ ...body, id: 'new', message_id: 'u2' }));
    await h.edit('新目标');
    h.emit({ type: 'RUN_STARTED', runId: 'r2' });
    h.frame({ ...snapshot, goal_version: 2, source_message_id: 'u2', goal_content: '新目标' }, 'm2');
    h.emit({ type: 'TEXT_MESSAGE_START', role: 'assistant', messageId: 'other-answer' });
    h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'other-answer', delta: '新一轮输出' });
    await flushPromises();
    expect(h.wrapper.text()).toContain('新一轮输出');
    expect(h.wrapper.text()).not.toContain('后续输出');
    expect(h.wrapper.findAll('.ai-user-message')).toHaveLength(2);
    expect(h.wrapper.get('.ai-message-process-header-text').text()).toBe('已停止');
  });

  it.each(['failed', 'completed'])('暂停与 %s 竞态按真实终态展示过程', async goal_status => {
    const h = await setup({ info: detail });
    h.start();
    h.frame();
    h.emit({ type: 'TEXT_MESSAGE_START', role: 'assistant', messageId: 'a' });
    h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: '原输出' });
    await flushPromises();
    h.control.mockImplementation(async body => receipt(body, 'accepted'));
    await h.wrapper.get('[aria-label="暂停目标"]').trigger('click');
    await flushPromises();
    h.emit({ type: 'TEXT_MESSAGE_END', messageId: 'a' });
    h.frame({ ...snapshot, revision: 2, goal_status });
    h.emit({ type: 'RUN_FINISHED', runId: run_id, outcome: { type: 'success' } });
    h.streams[0].onDone?.();
    await flushPromises();
    expect(h.wrapper.get('.ai-message-process-header-text').text()).toBe(goal_status === 'failed' ? '失败' : '已完成');
    expect(h.helper.goal.goalInfo.value?.goalStatus).toBe(goal_status);
    expect(h.control).toHaveBeenCalledTimes(1);
  });

  it('快照替换保留前一轮和同文 Steer 的不同槽位，不按角色归并', async () => {
    const users = [
      { role: 'user', message_id: 'u0', status: 'complete', content: '上一轮' },
      { role: 'assistant', message_id: 'a0', status: 'complete', content: '上一轮回答' },
      {
        role: 'user',
        message_id: 'source',
        status: 'complete',
        content: '同文',
        property: { extra: { goal_mode: true } },
      },
      { role: 'assistant', message_id: 'a1', status: 'complete', content: '前段' },
      { role: 'user', message_id: 'steer', status: 'complete', content: '同文' },
    ];
    const h = await setup({ info: detail, history: users.map((row, i) => ({ ...row, id: String(i + 1) })) });
    h.start();
    h.frame();
    h.emit({ type: 'TEXT_MESSAGE_START', role: 'assistant', messageId: 'a2' });
    h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'a2', delta: '后段' });
    await flushPromises();
    h.control.mockImplementation(async body => receipt(body, 'accepted'));
    await h.wrapper.get('[aria-label="暂停目标"]').trigger('click');
    h.emit({
      type: 'MESSAGES_SNAPSHOT',
      messages: [
        ...users.map((row, i) => ({ ...row, id: i + 11 })),
        { role: 'assistant', message_id: 'a2', status: 'complete', content: '后段新增' },
      ],
    });
    await flushPromises();
    const visible = () =>
      h
        .container()
        .props('messages')
        .map(row => [row.content, row.status]);
    expect(visible()).toEqual([
      ['上一轮', 'complete'],
      ['上一轮回答', 'complete'],
      ['同文', 'complete'],
      ['前段', 'complete'],
      ['同文', 'complete'],
      ['后段', 'stop'],
    ]);
    h.frame({ ...snapshot, revision: 2, goal_status: 'paused' });
    await flushPromises();
    expect(h.wrapper.findAll('.ai-user-message')).toHaveLength(3);
    expect(visible().at(-1)).toEqual(['后段', 'stop']);
  });

  it('暂停被拒后工具仍能收到真实结果并正常完成', async () => {
    const h = await setup({ info: detail });
    h.start();
    h.frame();
    const call = { toolCallId: 't', toolCallName: 'execute' };
    h.emit({ type: 'TOOL_CALL_START', ...call });
    h.emit({ type: 'TOOL_CALL_END', ...call });
    await flushPromises();
    const delayed = Promise.withResolvers<Response>();
    h.control.mockReturnValueOnce(delayed.promise);
    await h.wrapper.get('[aria-label="暂停目标"]').trigger('click');
    await flushPromises();
    expect(h.wrapper.get('.toolcall-header-title').classes()).not.toContain('is-loading');
    delayed.resolve(receipt(h.control.mock.calls[0][0], 'rejected'));
    await flushPromises();
    expect(h.wrapper.get('.toolcall-header-title').text()).toBe('正在调用 execute');
    expect(h.wrapper.get('.ai-message-process-header-text').text()).toBe('处理中');
    h.emit({ type: 'TOOL_CALL_RESULT', ...call, messageId: 'result', content: '42' });
    h.frame({ ...snapshot, revision: 2, goal_status: 'completed' });
    h.emit({ type: 'RUN_FINISHED', runId: run_id, outcome: { type: 'success' } });
    h.streams[0].onDone?.();
    await flushPromises();
    expect(h.wrapper.get('.toolcall-header-result').text()).toBe('成功');
    expect(h.wrapper.get('.ai-message-process-header-text').text()).toBe('已完成');
    expect(h.control).toHaveBeenCalledTimes(1);
  });

  it.each(['normal', 'foreign'])('8041 单发暂停，20.95s 同轮暂停、22.23s %s 终帧后 EOF', async end => {
    const h = await setup();
    await h.choose(detail.goal_content);
    await h.input().vm.triggerSendMessage();
    await flushPromises();
    h.start();
    h.frame();
    h.emit({ type: 'THINKING_START' });
    h.emit({ type: 'THINKING_TEXT_MESSAGE_START' });
    h.emit({ type: 'THINKING_TEXT_MESSAGE_CONTENT', delta: '停前思考' });
    await flushPromises();
    expect(h.wrapper.vm.isGenerating).toBe(true);
    expect(h.wrapper.find('.ai-goal-progress-spinner').exists()).toBe(true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    h.control.mockImplementation(async body => receipt(body, 'accepted'));
    const button = h.wrapper.get('[aria-label="暂停目标"]');
    const second = h.wrapper.findAll('.ai-scroll-btn').find(item => item.text() === '停止生成')!;
    await Promise.all([button.trigger('click'), second.trigger('click')]);
    expect(h.container().props('messageStatus')).toBe('disabled');
    expect(h.wrapper.vm.isGenerating).toBe(false);
    expect(h.helper.agent.isChatting.value).toBe(true);
    expect(h.wrapper.find('[aria-label="暂停目标"]').exists()).toBe(false);
    expect(second.isVisible()).toBe(false);
    expect(h.wrapper.find('.ai-goal-progress-spinner, .ai-loading-message, .is-thinking').exists()).toBe(false);
    expect(h.wrapper.get('.ai-goal-status').text()).toBe('正在确认暂停');
    expect(h.wrapper.get('.ai-goal-progress').text()).toBe('第 1 / 1 步');
    const frozen = () =>
      h
        .container()
        .props('messages')
        .find(row => row.role === 'reasoning');
    expect(frozen()).toMatchObject({ content: ['停前思考'], status: 'stop' });
    await vi.advanceTimersByTimeAsync(1900);
    Object.assign(h.session, { status: 'running', session_property: {} });
    await h.helper.goal.refresh(sessionCode);
    expect(h.helper.goal.goalInfo.value?.goalStatus).toBe('running');
    h.container().vm.$emit('update:modelValue', '保留的草稿');
    await nextTick();
    expect(await h.input().vm.triggerSendMessage()).toBe(false);
    await h.wrapper.vm.sendMessage('不能抢跑');
    await expect(h.helper.agent.chat('不能抢跑', sessionCode)).rejects.toThrow();
    await expect(h.helper.agent.steer({ content: '不能抢跑', sessionCode })).rejects.toThrow();
    expect(h.container().props('modelValue')).toEqual([[{ type: 'text', text: '保留的草稿' }]]);
    expect(h.wrapper.get('.ai-goal-edit').attributes('disabled')).toBeDefined();
    for (let i = 0; i < 19; i++) {
      h.emit({ type: 'THINKING_TEXT_MESSAGE_CONTENT', delta: '后续' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(h.wrapper.get('.ai-goal-status').text()).toBe('正在确认暂停');
      expect(frozen()?.content).toEqual(['停前思考']);
    }
    expect(h.helper.message.list.value.at(-1)?.content).toEqual(['停前思考' + '后续'.repeat(19)]);
    h.emit({ type: 'TEXT_MESSAGE_START', role: 'assistant', messageId: 'late' });
    h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'late', delta: '迟到正文' });
    h.emit({
      type: 'MESSAGES_SNAPSHOT',
      messages: [
        { role: 'user', message_id: 'source', content: detail.goal_content, status: 'complete' },
        { role: 'assistant', message_id: 'late', content: '整包替换', status: 'complete' },
      ],
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(h.wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(h.helper.goal.goalInfo.value?.goalStatus).toBe('running');
    h.frame({ ...snapshot, revision: 2, goal_status: 'paused', tasks: [{ ...snapshot.tasks[0], status: 'paused' }] });
    await flushPromises();
    expect(h.wrapper.get('.ai-goal-status').text()).toBe('已暂停');
    expect(h.helper.goal.activeCard.value?.content.tasks[0]?.status).toBe('paused');
    h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'late', delta: '暂停后内容' });
    await vi.advanceTimersByTimeAsync(1280);
    h.emit({ type: 'RUN_FINISHED', runId: end === 'normal' ? run_id : 'other', outcome: { type: 'success' } });
    h.streams[0].onDone?.();
    await flushPromises();
    expect(h.control).toHaveBeenCalledExactlyOnceWith({
      action: 'pause_goal',
      session_code: sessionCode,
      command_id: expect.any(String),
      goal_id: 'g1',
      expected_goal_version: 1,
      run_id,
    });
    expect(h.wrapper.emitted('stop')).toHaveLength(1);
    expect(h.streams).toHaveLength(1);
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.steer).not.toHaveBeenCalled();
    expect(h.helper.agent.isChatting.value).toBe(false);
    expect(h.wrapper.vm.isGenerating).toBe(false);
    expect(h.wrapper.get('.ai-goal-text').text()).toBe(detail.goal_content);
    expect(h.wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(h.wrapper.find('.ai-goal-progress-spinner, .ai-loading-message').exists()).toBe(false);
    expect(frozen()?.content).toEqual(['停前思考']);
    expect(
      h
        .container()
        .props('messages')
        .some(row => row.role === 'assistant'),
    ).toBe(false);
  });

  it.each(['ordinary', 'goal'])('%s 等待首字时停显，输入和消息区不再显示停止', async mode => {
    const h = await setup();
    if (mode === 'goal') {
      await h.choose(detail.goal_content);
      await h.input().vm.triggerSendMessage();
    } else await h.wrapper.vm.sendMessage('普通问题');
    await flushPromises();
    h.start();
    if (mode === 'goal') h.frame();
    await flushPromises();
    expect(h.input().props('messageStatus')).toBe('fetching');
    expect(h.wrapper.find('.ai-loading-message').exists()).toBe(true);
    const request = Promise.withResolvers<Response>();
    h.control.mockReturnValueOnce(request.promise);
    await h.wrapper.get('.send-message-icon').trigger('click');
    expect(h.wrapper.vm.isGenerating).toBe(false);
    expect(h.wrapper.find('.ai-loading-message').exists()).toBe(false);
    expect(h.input().props('messageStatus')).not.toBe('fetching');
    const command = h.control.mock.calls[0][0];
    expect(command).toEqual(
      mode === 'goal' ? expect.objectContaining({ action: 'pause_goal' }) : { session_code: sessionCode },
    );
    request.resolve(mode === 'goal' ? receipt(command) : response({}));
    await flushPromises();
    expect(h.helper.agent.isChatting.value).toBe(false);
    expect(h.control).toHaveBeenCalledTimes(1);
    if (mode === 'goal') {
      expect(h.wrapper.get('.ai-goal-status').text()).toBe('已暂停');
      expect(h.wrapper.get('.ai-goal-progress').text()).toBe('第 1 / 1 步');
    }
  });

  it.each(['ordinary', 'goal'])('%s 正文中消息区停止，暂停拒绝时恢复增量和生成状态', async mode => {
    const h = await setup(mode === 'goal' ? { info: detail } : {});
    if (mode === 'ordinary') await h.wrapper.vm.sendMessage('普通问题');
    h.start();
    h.emit({ type: 'TEXT_MESSAGE_START', role: 'assistant', messageId: 'a' });
    h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: '前' });
    await flushPromises();
    const request = Promise.withResolvers<Response>();
    h.control.mockReturnValueOnce(request.promise);
    await h.wrapper
      .findAll('.ai-scroll-btn')
      .find(item => item.text() === '停止生成')!
      .trigger('click');
    h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: '后' });
    await nextTick();
    const assistant = () =>
      h
        .container()
        .props('messages')
        .find(row => row.role === 'assistant');
    expect(assistant()?.content).toBe('前');
    expect(h.wrapper.vm.isGenerating).toBe(false);
    const command = h.control.mock.calls[0][0];
    request.resolve(mode === 'goal' ? receipt(command, 'rejected') : response({}));
    await flushPromises();
    expect(h.control).toHaveBeenCalledTimes(1);
    expect(assistant()?.content).toBe(mode === 'goal' ? '前后' : '前');
    expect(h.wrapper.vm.isGenerating).toBe(mode === 'goal');
    expect(h.helper.agent.isChatting.value).toBe(mode === 'goal');
    expect(h.wrapper.find('[role="alert"]').exists()).toBe(mode === 'goal');
  });

  it('运行缺失绑定时两入口都不降级为普通停止', async () => {
    const h = await setup({ info: { ...detail, run_id: '' } });
    h.emit({ type: 'TEXT_MESSAGE_START', role: 'assistant', messageId: 'a' });
    h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: '执行中' });
    await nextTick();
    await h.wrapper.get('[aria-label="暂停目标"]').trigger('click');
    await flushPromises();
    await h.wrapper
      .findAll('.ai-scroll-btn')
      .find(item => item.text() === '停止生成')!
      .trigger('click');
    await flushPromises();
    expect(h.control).not.toHaveBeenCalled();
    expect(h.helper.agent.isChatting.value).toBe(true);
    expect(h.wrapper.find('[role="alert"]').exists()).toBe(true);
  });

  it('原生新建在第一张卡之前缺少绑定，不存在可降级的普通停止', async () => {
    const h = await setup();
    await h.choose(detail.goal_content);
    await h.input().vm.triggerSendMessage();
    await flushPromises();
    h.start();
    await nextTick();
    expect(h.wrapper.find('[aria-label="停止"]').exists()).toBe(false);
    await h.container().props('onStopSending')?.();
    expect(h.control).not.toHaveBeenCalled();
    h.frame();
    await nextTick();
    expect(h.wrapper.find('[aria-label="暂停目标"]').exists()).toBe(true);
  });

  it('超时读回仍无摘要只提示未确认，迟到暂停快照接管，旧状态不能再点亮', async () => {
    const h = await setup({ info: detail });
    h.start();
    h.frame();
    await flushPromises();
    Object.assign(h.session, { status: 'running', session_property: {} });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    h.control.mockImplementation(async () => response({ status: 'applied' }, 202));
    await h.wrapper.get('[aria-label="暂停目标"]').trigger('click');
    await vi.advanceTimersByTimeAsync(30001);
    expect(h.wrapper.get('.ai-goal-status').text()).toContain('尚未确认');
    expect(h.wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(h.helper.goal.goalInfo.value?.goalStatus).toBe('running');
    expect(h.calls.filter(call => call.url === '/api/session/s1/')).toHaveLength(2);
    expect(h.control).toHaveBeenCalledTimes(1);
    h.frame({ ...snapshot, goal_status: 'paused', revision: 2 });
    await flushPromises();
    expect(h.wrapper.get('.ai-goal-status').text()).toBe('已暂停');
    expect(h.wrapper.vm.isGenerating).toBe(false);
    expect(h.helper.agent.isChatting.value).toBe(false);
    h.frame({ ...snapshot, revision: 1 });
    Object.assign(h.session, { session_property: { goal_info: detail } });
    await h.helper.goal.refresh(sessionCode);
    expect(h.helper.goal.goalInfo.value?.goalStatus).toBe('paused');
  });

  it.each(['session', 'version', 'run'])('切换 %s 后迟到的暂停 applied 不封新流、不误报', async change => {
    const h = await setup({ info: detail });
    h.start();
    h.frame();
    await flushPromises();
    const delayed = Promise.withResolvers<Response>();
    h.control.mockReturnValueOnce(delayed.promise);
    await h.wrapper.get('[aria-label="暂停目标"]').trigger('click');
    if (change === 'session') {
      await h.helper.session.chooseSession('s2');
      await h.helper.session.chooseSession(sessionCode);
      h.start();
      h.frame();
    } else if (change === 'version') {
      h.frame({ ...snapshot, goal_version: 2, source_message_id: 'u2', goal_content: '新版' }, 'm2');
    } else {
      h.emit({ type: 'RUN_STARTED', runId: 'r2' });
    }
    delayed.resolve(receipt(h.control.mock.calls[0][0]));
    await flushPromises();
    expect(h.helper.goal.goalInfo.value?.goalStatus).toBe('running');
    expect(h.helper.agent.isChatting.value).toBe(true);
    expect(h.wrapper.vm.isGenerating).toBe(true);
    expect(h.wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(h.wrapper.emitted('stop')).toBeUndefined();
    expect(h.control).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('暂停时在途 Steer 回显=%s，409 不能另起一轮', async echo => {
    const h = await setup({ info: detail });
    h.start();
    h.frame();
    h.emit({ type: 'TEXT_MESSAGE_START', role: 'assistant', messageId: 'a' });
    h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: '已经显示' });
    await flushPromises();
    const delayed = Promise.withResolvers<Response>();
    h.steer.mockReturnValueOnce(delayed.promise);
    const sending = h.wrapper.vm.sendMessage('补充');
    await flushPromises();
    const inputId = h.steer.mock.calls[0][0].message_id;
    h.control.mockImplementation(async body => receipt(body, 'accepted'));
    await h.wrapper
      .findAll('.ai-scroll-btn')
      .find(item => item.text() === '停止生成')!
      .trigger('click');
    await flushPromises();
    if (echo) {
      for (let index = 0; index < 2; index++) {
        h.emit({
          type: 'TEXT_MESSAGE_START',
          role: 'user',
          messageId: 'official',
          rawEvent: { data: { input_id: inputId } },
        });
        h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'official', delta: '补充' });
        h.emit({ type: 'TEXT_MESSAGE_END', messageId: 'official' });
      }
    }
    delayed.resolve(new Response(JSON.stringify({ code: 'STEER_RUN_ENDED' }), { status: 409 }));
    await flushPromises();
    h.frame({ ...snapshot, revision: 2, goal_status: 'paused' });
    h.emit({ type: 'RUN_FINISHED', runId: run_id });
    h.streams[0].onDone?.();
    await sending;
    await flushPromises();
    expect(h.control).toHaveBeenCalledTimes(1);
    expect(h.streams).toHaveLength(1);
    expect(h.save).not.toHaveBeenCalled();
    expect(h.steer).toHaveBeenCalledTimes(1);
    const users = h
      .container()
      .props('messages')
      .filter(row => row.role === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject(
      echo
        ? { content: '补充', loading: false, messageId: 'official' }
        : { loading: false, steerFailure: { checkOnly: true } },
    );
  });

  it('单次 202 不封流，权威暂停后编辑复用旧执行绑定', async () => {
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
    h.frame({ ...snapshot, goal_status: 'paused' });
    h.emit({ type: 'RUN_FINISHED', runId: run_id });
    h.streams[0].onDone?.();
    await flushPromises();
    expect(h.helper.goal.goalInfo.value?.goalStatus).toBe('paused');
    expect(h.control).toHaveBeenCalledTimes(1);
    expect(h.helper.agent.isChatting.value).toBe(false);
    await h.edit('新计划');
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('新计划');
    expect(h.save.mock.calls[0][0]).toMatchObject({ content: '新计划', property: { extra: { goal_mode: true } } });
    expect(h.save.mock.calls[0][0].property).not.toHaveProperty('goal_mode');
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
    h.emit({ type: 'RUN_STARTED', runId: 'r2' });
    await nextTick();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('新计划');
    h.frame({ ...snapshot, goal_version: 2, source_message_id: 'u2', goal_content: '重新规划' }, 'm2');
    await nextTick();
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('重新规划');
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
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('补充目标');
    expect(h.save).not.toHaveBeenCalled();
    h.emit({ type: 'RUN_FINISHED', runId: 'stopped' });
    h.streams[0].onDone?.();
    await flushPromises();
    expect(h.steer).not.toHaveBeenCalled();
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.wrapper.get('.ai-goal-text').text()).toBe('补充目标');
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
      expect(h.wrapper.get('.ai-goal-text').text()).toBe('修改后目标');
      expect(h.save.mock.calls[0][0]).toMatchObject({ content: '修改后目标', property: { extra: { goal_mode: true } } });
      expect(h.save.mock.calls[0][0].property).not.toHaveProperty('goal_mode');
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
      rawEvent: { data: { message: { property: { extra: { goal_mode: true } } } } },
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

  it('切到历史会话时从 session_contents 的 paused activity 恢复目标栏和任务进度', async () => {
    const pausedContent = {
      goal_id: '57f25a7a00e442cb825ef1feb0245825',
      goal_version: 1,
      revision: 3,
      source_message_id: '9aa569520c6643b1893d82cc627bebb0',
      goal_content: '帮我制定一个减肥计划，要减肥 20 斤， 并把结论写入 PV',
      goal_status: 'paused',
      run_id: '920d83d23f814aebaaf4f8e483f39532',
      tasks: [
        {
          task_id: 'task_667e657696c5',
          subject: '制定减重20斤的减肥计划',
          description: '根据通识知识制定一份可执行的减重20斤（10kg）计划，包含周期、饮食、运动、作息与监测指标',
          status: 'pending',
          active_form: '正在制定减肥计划',
        },
        {
          task_id: 'task_d6206ea1b53d',
          subject: '将减肥计划结论写入 PV',
          description: '使用 file-kit 技能把减肥计划结论写入 PV（STORAGE_PATH/session 下），并确认文件可读',
          status: 'pending',
          active_form: '正在写入 PV',
        },
      ],
    };
    const h = await setup({
      s2History: [
        {
          id: 155414579,
          session_code: 's2',
          role: 'user',
          status: 'complete',
          content: pausedContent.goal_content,
          message_id: '9aa569520c6643b1893d82cc627bebb0',
          property: { extra: { goal_mode: true } },
        },
        {
          id: 155414632,
          session_code: 's2',
          role: 'activity',
          content: pausedContent,
          status: 'success',
          property: {
            extra: null,
            builtin_property: {
              message_id: '5497c3417c3b40a386298ec85c15c80a',
              type: 'goal',
            },
          },
          activity_type: 'goal',
        },
      ],
    });
    await h.helper.session.chooseSession('s2');
    await flushPromises();
    expect(h.helper.goal.goalInfo.value).toMatchObject({
      goalId: pausedContent.goal_id,
      goalStatus: 'paused',
      runId: pausedContent.run_id,
    });
    expect(h.helper.goal.view.value).toMatchObject({
      activityType: 'goal',
      messageId: '5497c3417c3b40a386298ec85c15c80a',
      content: { goal_status: 'paused', revision: 3, tasks: pausedContent.tasks },
    });
    expect(h.container().props('goalView')?.current).toMatchObject({
      activityType: 'goal',
      content: { goal_status: 'paused', tasks: pausedContent.tasks },
    });
    expect(h.wrapper.get('.ai-goal-bar').text()).toContain(pausedContent.goal_content);
    expect(h.wrapper.get('.ai-goal-progress').text()).toContain('第 1 / 2 步');
    expect(h.wrapper.find('.ai-goal-badge').exists()).toBe(true);
    await h.helper.session.chooseSession('s1');
    await flushPromises();
    expect(h.wrapper.find('.ai-goal-progress').exists()).toBe(false);
    await h.helper.session.chooseSession('s2');
    await flushPromises();
    expect(h.wrapper.get('.ai-goal-progress').text()).toContain('第 1 / 2 步');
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
    // 历史 revision 更高时，过期 completed 快照不能清掉已恢复的卡。
    if (taskOnly) expect(h.helper.goal.activeCard.value).toBeUndefined();
    else expect(h.helper.goal.activeCard.value).toMatchObject({ content: { revision: 4, goal_status: 'running' } });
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
