import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MessageRole,
  MessageStatus,
  MessageType,
  STEER_RUN_ENDED_CODE,
  SteerDeliveryError,
  useChatHelper,
  type ISSEConfig,
  type IUserMessage,
} from '../index';

const sessionCode = 's1';
const ended = { response: { status: 409, data: { message: { code: STEER_RUN_ENDED_CODE } } } };
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

async function setup(started = true) {
  const { agent, message, session, http } = useChatHelper({ requestData: { urlPrefix: '/' } });
  session.current.value = { sessionCode, sessionName: 'chat' };
  agent.info.value = { agentType: 'single', capabilities: { sessionSteer: true } };
  const steer = vi.spyOn(http.agent, 'steer').mockResolvedValue({ status: 202 });
  const save = vi.spyOn(http.message, 'plusMessage').mockImplementation(async row => ({ ...row, id: 'saved' }));
  const history = vi.spyOn(http.message, 'getMessages').mockResolvedValue([]);
  vi.spyOn(http.message, 'stopChat').mockResolvedValue();
  vi.spyOn(http.session, 'isResumeSession').mockResolvedValue(false);
  const streams: ISSEConfig[] = [];
  vi.spyOn(http.fetchClient, 'streamRequest').mockImplementation(async config => {
    streams.push(config);
    config.onStart?.();
  });
  const emit = (event: unknown) => streams.at(-1)?.onMessage?.(event);
  const start = () => emit({ type: 'RUN_STARTED', runId: `run${streams.length}` });
  const send = (content: IUserMessage['content'] = 'same', property?: IUserMessage['property']) =>
    agent.steer({ optimistic: true, sessionCode, content, property });
  const echo = (inputId: string, messageId: string, data = {}) => {
    emit({ type: 'TEXT_MESSAGE_START', messageId, role: 'user', rawEvent: { data: { input_id: inputId, ...data } } });
  };
  const users = () => message.list.value.filter((row): row is IUserMessage => row.role === MessageRole.User);
  await agent.streamRequest({ sessionCode });
  if (started) start();
  return { agent, message, session, steer, save, history, streams, emit, start, send, echo, users };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('实际 AGUIProtocol 下的乐观改道', () => {
  it('先展示再等待 RUN_STARTED，同文逆序、重复回放、助手和跨会话/跨轮事件不会误认', async () => {
    const h = await setup(false);
    const first = h.send();
    const second = h.send();
    const [a, b] = h.users();
    expect(h.users()).toHaveLength(2);
    expect(a.loading && b.loading).toBe(true);
    expect(h.agent.pendingSteers.value).toEqual([]);
    expect(h.steer).not.toHaveBeenCalled();
    h.start();
    const [{ messageId: id1 }, { messageId: id2 }] = await Promise.all([first, second]);
    expect(h.steer.mock.calls.map(([data]) => data.message_id)).toEqual([id1, id2]);
    expect(a.loading && b.loading).toBe(true);
    h.emit({ type: 'TEXT_MESSAGE_START', messageId: 'ai', role: 'assistant', rawEvent: { data: { input_id: id1 } } });
    h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'ai', delta: 'answer' });
    expect(h.message.list.value[0]).toMatchObject({ role: 'assistant', content: 'answer' });
    h.echo(id1, 'foreign', { session_code: 's2' });
    h.echo(id1, 'stale', { run_id: 'run0' });
    expect(h.users()).toHaveLength(2);
    expect(a.loading && b.loading).toBe(true);
    h.echo(id2, 'server2');
    expect(a.loading).toBe(true);
    expect(b).toMatchObject({ loading: false, messageId: 'server2' });
    h.echo(id2, 'server2');
    h.echo(id1, 'server1');
    expect(h.users().map(row => row.messageId)).toEqual(['server2', 'server1']);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('SSE 先于失败 HTTP，保留同一富文本、附件和用户标志，不降级或拼接重复正文', async () => {
    const h = await setup();
    let reject!: (reason: unknown) => void;
    h.steer.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    const content: IUserMessage['content'] = [
      { type: MessageType.Text, text: 'hello' },
      { type: MessageType.Binary, mimeType: 'text/plain', filename: 'a.txt', outputId: 'file1' },
    ];
    const request = h.send(content, { docSchema: [['rich']] });
    const [row] = h.users();
    h.echo(row.messageId!, 'backend-uuid', { message: { property: { goal_mode: true } } });
    h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'backend-uuid', delta: 'hello' });
    h.emit({ type: 'TEXT_MESSAGE_END', messageId: 'backend-uuid' });
    reject(ended);
    await request;
    expect(h.users()).toEqual([row]);
    expect(row).toMatchObject({ content, loading: false, property: { goal_mode: true, docSchema: [['rich']] } });
    expect(h.save).not.toHaveBeenCalled();
  });

  it('快照仅按用户关联字段核销，迟到的 HTTP 映射可与已到达的快照合并', async () => {
    const h = await setup();
    const { messageId } = await h.send('same', { goal_mode: true });
    const saved = { role: 'user', content: 'same', status: 'complete', session_code: sessionCode };
    const snapshot = (messages: unknown[]) => h.emit({ type: 'MESSAGES_SNAPSHOT', messages });
    snapshot([{ ...saved, message_id: 'other' }]);
    expect(h.users().at(-1)?.loading).toBe(true);
    snapshot([{ ...saved, message_id: 'other', property: { input_id: messageId, run_id: 'different' } }]);
    expect(h.users().at(-1)?.loading).toBe(true);
    const accepted = { ...saved, message_id: 'server', property: { builtin_property: { input_id: messageId } } };
    snapshot([accepted]);
    snapshot([accepted]);
    expect(h.users()).toHaveLength(1);
    expect(h.users()[0]).toMatchObject({ messageId: 'server', property: { goal_mode: true }, loading: false });
    let resolve!: (value: unknown) => void;
    h.steer.mockImplementationOnce(
      () =>
        new Promise(done => {
          resolve = done;
        }),
    );
    const next = h.send();
    snapshot([accepted, { ...saved, message_id: 'later' }]);
    resolve({ message_id: 'later' });
    await next;
    expect(h.users().map(row => row.messageId)).toEqual(['server', 'later']);
  });

  it('旧快照和发起在前的历史查询都不会覆盖已确认的本轮输入', async () => {
    const h = await setup();
    const { messageId } = await h.send();
    const reading = h.message.getMessages(sessionCode);
    h.echo(messageId, 'official');
    await reading;
    expect(h.users()).toHaveLength(1);
    h.emit({ type: 'MESSAGES_SNAPSHOT', messages: [{ role: 'assistant', message_id: 'a', content: 'old' }] });
    h.echo(messageId, 'official');
    h.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'official', delta: 'same' });
    expect(h.users()).toHaveLength(1);
    expect(h.users()[0]).toMatchObject({ content: 'same', loading: false, messageId: 'official' });
  });

  it('run_input_status 只建立关联，steer_accepted 规范用户消息才会确认', async () => {
    const h = await setup();
    const { messageId } = await h.send('same', { goal_mode: true });
    h.emit({
      type: 'CUSTOM',
      name: 'run_input_status',
      value: { input_id: messageId, message_id: 'alias', persisted: true },
    });
    expect(h.users()[0].loading).toBe(true);
    const message = { id: 'saved', role: 'user', message_id: 'alias', content: 'same', session_code: sessionCode };
    h.emit({ type: 'CUSTOM', name: 'steer_accepted', value: { message } });
    h.emit({ type: 'CUSTOM', name: 'steer_accepted', value: { message } });
    expect(h.users()).toHaveLength(1);
    expect(h.users()[0]).toMatchObject({
      loading: false,
      messageId: 'alias',
      id: 'saved',
      property: { goal_mode: true },
    });
  });

  it('确定失败可按原键重试，未确认的重试遇到 409 不能再转普通 POST，关闭后仅核对历史', async () => {
    const h = await setup();
    h.steer.mockRejectedValueOnce({ response: { status: 400 } });
    await expect(h.send()).rejects.toBeInstanceOf(SteerDeliveryError);
    const [row] = h.users();
    expect(row.steerFailure?.unconfirmed).toBe(false);
    h.steer.mockRejectedValueOnce(new Error('lost'));
    await row.steerFailure?.retry?.();
    expect(row.steerFailure?.unconfirmed).toBe(true);
    h.steer.mockRejectedValueOnce(ended);
    await row.steerFailure?.retry?.();
    expect(h.steer.mock.calls.map(([data]) => data.message_id)).toEqual(Array(3).fill(row.messageId));
    h.emit({ type: 'RUN_FINISHED', runId: 'run1' });
    h.streams[0].onDone?.();
    await row.steerFailure?.retry?.();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.history).toHaveBeenCalledWith(sessionCode);
    expect(row).toMatchObject({ loading: false, steerFailure: { checkOnly: true } });
    row.steerFailure?.dismiss();
    expect(h.users()).toEqual([]);
  });

  it('202 无回显会结束等待，迟到的精确回显仍可核销', async () => {
    vi.useFakeTimers();
    const h = await setup();
    const { messageId } = await h.send();
    vi.advanceTimersByTime(60_000);
    expect(h.users()[0]).toMatchObject({ loading: false, steerFailure: { unconfirmed: true } });
    h.echo(messageId, 'saved');
    expect(h.users()).toHaveLength(1);
    expect(h.users()[0].steerFailure).toBeUndefined();
  });

  it('409 逆序返回时旧轮收尾后只把第一条落库一次，后续指令按原键进入新轮', async () => {
    const h = await setup();
    let reject!: (reason: unknown) => void;
    h.steer
      .mockImplementationOnce(
        () =>
          new Promise((_, fail) => {
            reject = fail;
          }),
      )
      .mockRejectedValueOnce(ended);
    const first = h.send('first');
    const second = h.send('second');
    await flush();
    reject(ended);
    await flush();
    expect(h.save).not.toHaveBeenCalled();
    h.emit({ type: 'RUN_FINISHED', runId: 'run1' });
    h.streams[0].onDone?.();
    await flush();
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.save.mock.calls[0][0].content).toBe('first');
    expect(h.streams).toHaveLength(2);
    h.start();
    const [, { messageId }] = await Promise.all([first, second]);
    expect(h.steer.mock.calls[2][0].message_id).toBe(messageId);
    expect(h.users()[1].loading).toBe(true);
    h.echo(messageId, 'saved-2');
    expect(h.users().map(row => row.content)).toEqual(['first', 'second']);
    expect(h.users().some(row => row.loading || row.steerFailure)).toBe(false);
    expect(h.agent.pendingSteers.value).toEqual([]);
  });

  it('等待旧流结束期间到达正式回显，不再执行已经排队的降级', async () => {
    const h = await setup();
    h.steer.mockRejectedValueOnce(ended);
    const request = h.send();
    await flush();
    h.echo(h.users()[0].messageId!, 'accepted');
    h.emit({ type: 'RUN_FINISHED', runId: 'run1' });
    h.streams[0].onDone?.();
    await request;
    expect(h.save).not.toHaveBeenCalled();
    expect(h.users()).toHaveLength(1);
    expect(h.users()[0].loading).toBe(false);
  });

  it('停止尚未启动的改道，迟到首帧不再触发任何请求，能力关闭不可继续提交', async () => {
    const h = await setup(false);
    const request = h.send();
    await h.agent.stopChat(sessionCode);
    h.start();
    await request;
    expect(h.users()[0]).toMatchObject({ loading: false, steerFailure: { unconfirmed: false } });
    h.agent.info.value = { agentType: 'flow' };
    await h.users()[0].steerFailure?.retry?.();
    await expect(h.send()).rejects.toThrow(/steer/i);
    expect(h.users()).toHaveLength(1);
    expect(h.steer).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it('切会话不会串入旧回显，回访时恢复未确认条目并允许移除', async () => {
    const h = await setup();
    const { messageId } = await h.send();
    h.agent.abortChat();
    h.session.current.value = { sessionCode: 's2', sessionName: 'other' };
    await h.message.getMessages('s2');
    h.echo(messageId, 'wrong');
    expect(h.users()).toEqual([]);
    h.session.current.value = { sessionCode, sessionName: 'chat' };
    await h.message.getMessages(sessionCode);
    expect(h.users()).toHaveLength(1);
    expect(h.users()[0]).toMatchObject({ loading: false, steerFailure: { unconfirmed: true } });
    h.users()[0].steerFailure?.dismiss();
    expect(h.users()).toEqual([]);
  });

  it('回访 attach 原执行时可凭相同 runId 和 input_id 确认，未发起第二次 POST', async () => {
    const h = await setup();
    const { messageId } = await h.send();
    h.agent.abortChat();
    await h.agent.streamRequest({ streamMode: 'attach', sessionCode });
    h.emit({ type: 'RUN_STARTED', runId: 'run1', resume_replay: true });
    h.echo(messageId, 'accepted', { run_id: 'run1' });
    expect(h.users()).toHaveLength(1);
    expect(h.users()[0]).toMatchObject({ messageId: 'accepted', loading: false });
    expect(h.users()[0].steerFailure).toBeUndefined();
    expect(h.steer).toHaveBeenCalledTimes(1);
  });
});
