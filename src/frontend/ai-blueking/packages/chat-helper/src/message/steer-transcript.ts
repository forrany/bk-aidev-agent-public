import { reactive, toRaw } from 'vue';
import { type IMessage, type IUserMessage, isLocalSteer, MessageRole, MessageStatus, MessageType } from './type';
import type { ISteerItem } from '../event/type';

// A delayed echo can still settle an unconfirmed row. A timeout must never trigger an automatic POST.
const ECHO_WAIT_MS = 60_000;

export interface SteerDelivery {
  readonly row: IUserMessage;
  readonly inputId: string;
  turn: number;
  runId?: string;
  alias?: string;
  ended?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  sending: boolean;
  sent: boolean;
  retry: () => Promise<void>;
}

export function steerInputId(property?: IUserMessage['property']): string | undefined {
  const builtin = property?.builtin_property;
  const id =
    property?.input_id ??
    (builtin && typeof builtin === 'object' && 'input_id' in builtin ? builtin.input_id : undefined);
  return typeof id === 'string' && id ? id : undefined;
}

function enrich(row: IUserMessage, saved: IUserMessage): void {
  const { content, property, messageId, sessionCode } = row;
  Object.assign(row, saved);
  row.messageId ||= messageId;
  row.sessionCode ||= sessionCode;
  if (
    Array.isArray(content) &&
    (!Array.isArray(saved.content) ||
      (content.some(item => item.type === MessageType.Binary) &&
        !saved.content.some(item => item.type === MessageType.Binary)))
  ) {
    row.content = content;
  }
  if (property) {
    row.property = { ...property, ...saved.property };
    if (property.extra && saved.property?.extra) row.property.extra = { ...property.extra, ...saved.property.extra };
  }
}

/** An index over actual user rows, not a second list of pending messages. */
export class SteerTranscript {
  private readonly entries = new Map<string, SteerDelivery>();
  // Only live echoes may be missing from a lagging reconnect snapshot. Once the run
  // finishes, history is authoritative, but may still need local attachment metadata.
  private readonly confirmed = new WeakMap<IUserMessage, number>();
  private lastEndedTurn = 0;
  constructor(
    private readonly rows: () => IMessage[],
    private readonly append: (row: IUserMessage) => void,
  ) {}

  begin(item: ISteerItem, turn: number, retry: () => Promise<void>): SteerDelivery {
    const row = reactive<IUserMessage>({
      ...item,
      role: MessageRole.User,
      loading: true,
      status: MessageStatus.Pending,
    });
    const delivery = { row, inputId: item.messageId, turn, retry, sending: true, sent: false };
    this.entries.set(item.messageId, delivery);
    return delivery;
  }

  active(entry: SteerDelivery): boolean {
    return this.entries.get(entry.inputId) === entry;
  }

  resume(entry: SteerDelivery, turn: number): void {
    clearTimeout(entry.timer);
    entry.turn = turn;
    entry.ended = false;
    entry.sending = true;
    if (!entry.sent) {
      entry.alias = undefined;
      entry.runId = undefined;
    }
    entry.row.loading = true;
    entry.row.status = MessageStatus.Pending;
    delete entry.row.steerFailure;
  }

  waitForEcho(entry: SteerDelivery): void {
    if (!this.active(entry) || !entry.row.loading) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.fail(entry), ECHO_WAIT_MS);
  }

  fail(entry: SteerDelivery): void {
    if (!this.active(entry)) return;
    clearTimeout(entry.timer);
    entry.row.loading = false;
    entry.row.status = MessageStatus.Error;
    entry.row.steerFailure = {
      unconfirmed: entry.sent,
      checkOnly: entry.sent && entry.ended,
      retry: entry.sending ? undefined : entry.retry,
      dismiss: () => this.remove(entry),
    };
  }

  endTurn(turn: number): void {
    this.lastEndedTurn = Math.max(this.lastEndedTurn, turn);
    for (const entry of this.entries.values()) {
      if (entry.turn !== turn) continue;
      entry.ended = true;
      this.fail(entry);
    }
  }

  leave(session?: string | null): void {
    if (!session) return;
    for (const entry of this.entries.values()) {
      if (entry.row.sessionCode !== session) continue;
      entry.ended = true;
      this.fail(entry);
      this.detach(entry);
    }
  }

  private detach(entry: SteerDelivery): void {
    const rows = this.rows();
    const index = rows.findIndex(row => toRaw(row) === toRaw(entry.row));
    if (index !== -1) rows.splice(index, 1);
  }

  remove(entry: SteerDelivery): void {
    if (!this.active(entry)) return;
    clearTimeout(entry.timer);
    this.entries.delete(entry.inputId);
    this.detach(entry);
  }

  clear(sessionCode?: string, captured?: Set<IMessage>): void {
    for (const entry of this.entries.values()) {
      if (sessionCode && entry.row.sessionCode !== sessionCode) continue;
      if (captured && !captured.has(toRaw(entry.row))) continue;
      clearTimeout(entry.timer);
      this.entries.delete(entry.inputId);
    }
  }

  matchesSaved(entry: SteerDelivery, saved: IUserMessage): boolean {
    if (saved.sessionCode && saved.sessionCode !== entry.row.sessionCode) return false;
    const builtin = saved.property?.builtin_property;
    const runId =
      saved.property?.run_id ??
      (builtin && typeof builtin === 'object' && 'run_id' in builtin ? builtin.run_id : undefined);
    if (entry.runId && runId && String(runId) !== entry.runId) return false;
    const inputId = steerInputId(saved.property);
    if (inputId) return inputId === entry.inputId;
    return [saved.messageId, saved.id].some(
      id => id != null && (String(id) === entry.inputId || String(id) === entry.alias),
    );
  }

  private match(session: string, ids: string[], turn: number, runId?: string): SteerDelivery | undefined {
    const eligible = (entry: SteerDelivery) => {
      if (!entry.sent || entry.row.sessionCode !== session) return false;
      // After switching back a new local stream can attach to the same server execution.
      if (entry.runId && runId) return entry.runId === runId;
      return entry.turn === turn;
    };
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry && eligible(entry)) return entry;
    }
    return [...this.entries.values()].find(entry => eligible(entry) && entry.alias && ids.includes(entry.alias));
  }

  alias(session: string, turn: number, inputId: string, messageId: string): void {
    const entry = this.entries.get(inputId);
    if (!entry?.sent || entry.turn !== turn || entry.row.sessionCode !== session) return;
    entry.alias = messageId;
    // A history snapshot may already contain the server UUID when the mapping arrives.
    const saved = this.rows().find(
      row =>
        row.role === MessageRole.User &&
        !isLocalSteer(row) &&
        row.messageId === messageId &&
        this.matchesSaved(entry, row),
    );
    if (saved) this.confirm(session, turn, [inputId], messageId);
  }

  private settle(entry: SteerDelivery, messageId: string, saved?: IUserMessage): IUserMessage {
    clearTimeout(entry.timer);
    this.entries.delete(entry.inputId);
    const { row } = entry;
    row.messageId = messageId;
    if (saved) enrich(row, saved);
    row.loading = false;
    row.status = MessageStatus.Complete;
    delete row.steerFailure;
    this.confirmed.set(toRaw(row), entry.turn);
    return row;
  }

  /** Bind before AGUIProtocol sees START. Subsequent deltas must not append to the submitted rich text. */
  confirm(
    session: string,
    turn: number,
    ids: string[],
    messageId: string,
    savedMessage?: IUserMessage,
    runId?: string,
  ): void {
    const entry = this.match(session, ids, turn, runId);
    if (!entry || !messageId) return;
    entry.turn = turn;
    const rows = this.rows();
    const saved = rows.find(row => row.role === MessageRole.User && !isLocalSteer(row) && row.messageId === messageId);
    this.detach(entry);
    const row = this.settle(entry, messageId, savedMessage ?? (saved?.role === MessageRole.User ? saved : undefined));
    if (saved?.role === MessageRole.User) {
      rows.splice(rows.indexOf(saved), 1, row);
      return;
    }
    // Server event order determines the timeline. Unconsumed input stays after the active assistant.
    this.append(row);
  }

  /** Called only after the transcript accepted a session-owned history read / reconnect snapshot. */
  merge(rows: IMessage[], session: string): void {
    const known = new Map<string, IUserMessage>();
    for (const row of this.rows()) {
      if (
        row.role === MessageRole.User &&
        row.sessionCode === session &&
        row.messageId &&
        this.confirmed.has(toRaw(row))
      ) {
        known.set(row.messageId, row);
      }
    }
    const pending = [...this.entries.values()].filter(entry => entry.sent && entry.row.sessionCode === session);
    for (const [index, saved] of rows.entries()) {
      if (saved.role !== MessageRole.User || isLocalSteer(saved)) continue;
      const entry = pending.find(item => this.active(item) && this.matchesSaved(item, saved));
      if (entry) {
        rows[index] = this.settle(entry, saved.messageId ?? entry.inputId, saved);
      } else if (saved.messageId) {
        const local = known.get(saved.messageId);
        if (!local) continue;
        enrich(local, saved);
        rows[index] = local;
        known.delete(saved.messageId);
      }
    }
    for (const local of known.values()) {
      if ((this.confirmed.get(toRaw(local)) ?? 0) > this.lastEndedTurn) rows.push(local);
    }
    for (const entry of this.entries.values()) {
      if (entry.row.sessionCode === session) rows.push(entry.row);
    }
  }
}
