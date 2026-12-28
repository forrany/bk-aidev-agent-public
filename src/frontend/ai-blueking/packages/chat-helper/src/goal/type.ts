import type { GoalStatus, IGoalContent } from '../event/type';
import type { ActivityType, MessageRole, MessageStatus } from '../message/type';

export type GoalSummaryContent = Omit<IGoalContent, 'tasks' | 'revision' | 'reason'>;
export type IGoalInfoApi = GoalSummaryContent & { run_id: string };

export interface IGoalInfo {
  goalId: string;
  goalVersion: number;
  goalContent: string;
  goalStatus: GoalStatus;
  sourceMessageId: string;
  runId: string;
}

export type GoalBinding = Pick<IGoalInfo, 'goalId' | 'goalVersion' | 'runId'>;
export type GoalSteer = GoalBinding & { mode: 'enable' | 'cancel' };
export type GoalStart = { mode: 'enable' | 'cancel'; previous?: GoalBinding };
export type GoalControlAction = 'pause_goal' | 'cancel_goal';
export interface GoalCommand {
  action: GoalControlAction;
  goal_id: string;
  expected_goal_version: number;
  run_id: string;
  command_id: string;
}

interface GoalReceiptIdentity {
  command_id: string;
  goal_id: string;
  goal_version: number;
  run_id?: string;
  session_code?: string;
}

export type GoalReceipt =
  | (Partial<GoalReceiptIdentity> & { status: 'accepted' })
  | (GoalReceiptIdentity & { status: 'applied' | 'unchanged' | 'rejected' });

/** Display projection of a real SSE activity. Never passed to a history writer. */
export interface GoalCard {
  messageId: string;
  sessionCode: string;
  role: MessageRole.Activity;
  activityType: ActivityType.Goal;
  status: MessageStatus.Complete;
  content: IGoalContent;
}
