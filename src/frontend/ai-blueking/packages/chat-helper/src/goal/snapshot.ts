import { GoalStatus, type IGoalContent } from '../event/type';
import { isGoalSnapshot } from '../message/goal';
import type { GoalSummaryContent, IGoalInfo, IGoalInfoApi } from './type';

export function validRunId(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !['cancelled', 'stopped'].includes(value);
}

export function fromGoalInfo(value?: IGoalInfoApi | null): IGoalInfo | null {
  if (
    !value ||
    typeof value.goal_id !== 'string' ||
    !value.goal_id.trim() ||
    typeof value.goal_content !== 'string' ||
    !value.goal_content.trim() ||
    typeof value.source_message_id !== 'string' ||
    !value.source_message_id.trim() ||
    !Object.values(GoalStatus).includes(value.goal_status) ||
    !Number.isSafeInteger(value.goal_version) ||
    value.goal_version < 1
  )
    return null;
  return {
    goalId: value.goal_id,
    goalVersion: value.goal_version,
    goalStatus: value.goal_status,
    goalContent: value.goal_content,
    sourceMessageId: value.source_message_id,
    runId: validRunId(value.run_id) ? value.run_id : '',
  };
}

export function summaryContent(info: IGoalInfo): GoalSummaryContent {
  return {
    goal_id: info.goalId,
    goal_version: info.goalVersion,
    goal_status: info.goalStatus,
    goal_content: info.goalContent,
    source_message_id: info.sourceMessageId,
  };
}

/** The protocol uses an entire replacement, never a delta. Do not expose private task metadata. */
export function goalSnapshot(raw: unknown): IGoalContent | undefined {
  if (!raw || typeof raw !== 'object' || !('tasks' in raw) || !Array.isArray(raw.tasks)) return;
  const tasks: unknown[] = [];
  for (const value of raw.tasks as unknown[]) {
    if (!value || typeof value !== 'object') return;
    const { task_id, subject, description, status, active_form, blocked_by, owner } = value as Record<string, unknown>;
    if (status === 'deleted') continue;
    tasks.push({
      task_id,
      subject,
      description,
      status: status === 'in_progress' ? 'running' : status,
      ...(typeof active_form === 'string' && { active_form }),
      ...(Array.isArray(blocked_by) && blocked_by.every(id => typeof id === 'string') && { blocked_by }),
      ...(typeof owner === 'string' && { owner }),
    });
  }
  const { goal_id, goal_version, goal_status, goal_content, source_message_id, revision, reason } = raw as Record<
    string,
    unknown
  >;
  const result = {
    goal_id,
    goal_version,
    goal_status,
    goal_content,
    source_message_id,
    revision,
    tasks,
    ...(reason !== undefined && { reason }),
  };
  if (isGoalSnapshot(result)) return result;
}
