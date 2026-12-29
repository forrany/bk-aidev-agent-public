/*
 * Tencent is pleased to support the open source community by making
 * 蓝鲸智云PaaS平台 (BlueKing PaaS) available.
 *
 * Copyright (C) 2021 THL A29 Limited, a Tencent company.  All rights reserved.
 *
 * 蓝鲸智云PaaS平台 (BlueKing PaaS) is licensed under the MIT License.
 *
 * License for 蓝鲸智云PaaS平台 (BlueKing PaaS):
 *
 * ---------------------------------------------------
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
 * documentation files (the "Software"), to deal in the Software without restriction, including without limitation
 * the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and
 * to permit persons to whom the Software is furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all copies or substantial portions of
 * the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
 * THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
 * CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
 * IN THE SOFTWARE.
 */
import { describe, expect, it } from 'vitest';

import { selectGoalProgress } from './goal-progress';

import type { GoalContent, GoalStepStatus } from '../../ag-ui/types';

const content = (statuses: GoalStepStatus[], changes: Partial<GoalContent> = {}): GoalContent => ({
  goal_id: 'g1',
  goal_version: 1,
  source_message_id: 'u1',
  goal_content: '整理周报',
  goal_status: 'running',
  revision: 1,
  tasks: statuses.map((status, i) => ({
    task_id: ['9~a', '10~b', '2~c', '1~d'][i],
    subject: `步骤${i}`,
    description: '详情',
    status,
  })),
  ...changes,
});

describe('目标进度与串行确认', () => {
  it.each<[GoalStepStatus[], GoalContent['goal_status'], boolean, null | number, boolean, boolean?]>([
    [[], 'running', false, null, false],
    [['pending', 'pending'], 'running', false, 1, false],
    [['pending', 'pending'], 'paused', false, 1, false],
    [['pending'], 'paused', true, 1, true],
    [['completed', 'pending'], 'running', false, null, false],
    [['completed', 'pending'], 'paused', false, null, false],
    [['pending', 'skipped'], 'paused', true, null, true],
    [['paused', 'running', 'running'], 'paused', false, 2, false],
    [['paused', 'pending', 'paused'], 'running', false, 3, false],
    [['completed', 'running', 'pending', 'pending'], 'running', false, 2, false],
    [['completed', 'paused', 'pending', 'pending'], 'paused', true, 2, true],
    [['completed', 'paused', 'pending'], 'paused', false, 2, false],
    [[], 'paused', true, null, true],
    [['completed', 'skipped', 'running'], 'running', false, 3, false],
    [['paused', 'running'], 'running', true, 2, false],
    [['completed', 'completed'], 'running', false, null, false, true],
    [['completed'], 'running', true, null, false, true],
    [['completed', 'skipped'], 'running', false, null, false],
    [['completed'], 'paused', true, null, true],
    [['completed'], 'failed', false, null, false],
    [['completed'], 'cancelled', false, null, false],
    [['completed', 'failed', 'pending'], 'failed', false, null, false],
    [['running'], 'cancelled', true, null, false],
    [['completed'], 'completed', false, null, false],
    [['pending'], 'completed', false, null, false],
    [['pending'], 'cancelled', false, null, false],
    [['pending'], 'failed', false, null, false],
  ])('%j %s interrupt=%s', (statuses, goal_status, interrupt, current, waiting, showCompletedCount = false) => {
    const goal = content(statuses, { goal_status });
    expect(selectGoalProgress(goal, interrupt)).toMatchObject({
      total: statuses.length,
      current,
      currentTaskId: current === null ? null : goal.tasks[current - 1].task_id,
      showCompletedCount,
      waiting,
    });
    expect(goal.tasks.map(task => task.status)).toEqual(statuses);
  });
});
