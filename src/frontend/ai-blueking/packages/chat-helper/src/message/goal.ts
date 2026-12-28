import { GoalStatus, GoalStepStatus, type IGoalContent } from '../event/type';
import { ActivityType, type IActivityMessage, type IMessage, MessageRole } from './type';

type GoalMessage = IActivityMessage & { content: IGoalContent };

/** Only complete activity snapshots can advance a goal. Never infer one from a user tag. */
export function isGoalSnapshot(value: unknown): value is IGoalContent {
  const goal = value as Partial<IGoalContent> | null;
  return (
    typeof goal?.goal_id === 'string' &&
    !!goal.goal_id.trim() &&
    typeof goal.source_message_id === 'string' &&
    !!goal.source_message_id.trim() &&
    typeof goal.goal_content === 'string' &&
    (goal.goal_content === '' || !!goal.goal_content.trim()) &&
    !!goal.goal_status &&
    Object.values(GoalStatus).includes(goal.goal_status) &&
    Number.isSafeInteger(goal.goal_version) &&
    Number(goal.goal_version) > 0 &&
    Number.isSafeInteger(goal.revision) &&
    Number(goal.revision) > 0 &&
    Array.isArray(goal.tasks) &&
    goal.tasks.every(
      task =>
        typeof task?.task_id === 'string' &&
        typeof task.subject === 'string' &&
        typeof task.description === 'string' &&
        Object.values(GoalStepStatus).includes(task.status),
    )
  );
}

export function isGoalMessage(message: IMessage): message is GoalMessage {
  return (
    message.role === MessageRole.Activity &&
    message.activityType === ActivityType.Goal &&
    isGoalSnapshot(message.content)
  );
}

export function advancesGoal(before: IGoalContent, after: IGoalContent): boolean {
  if (before.goal_id !== after.goal_id) return false;
  if (before.goal_version !== after.goal_version) return after.goal_version > before.goal_version;
  if (before.source_message_id !== after.source_message_id || before.revision >= after.revision) return false;
  if (before.goal_status === GoalStatus.Completed || before.goal_status === GoalStatus.Cancelled) {
    return before.goal_status === after.goal_status;
  }
  return true;
}

/** A reconnect may replay an older revision of the same persisted activity. */
export function retainGoalProgress(rows: IMessage[], displayed: IMessage[]): void {
  const known = new Map(displayed.filter(isGoalMessage).map(row => [row.messageId, row.content]));
  for (const [index, row] of rows.entries()) {
    if (!row.messageId || !isGoalMessage(row)) continue;
    const previous = known.get(row.messageId);
    if (previous?.goal_id === row.content.goal_id && !advancesGoal(previous, row.content)) {
      rows[index] = { ...row, content: previous };
    }
  }
}
