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
import type { GoalContent } from '../../ag-ui/types';

export type GoalProgressState = ReturnType<typeof selectGoalProgress>;

/** 进行中或暂停的目标优先展示首个 running，其次是最后一个 paused；仅在任务非空且全部 pending 时默认展示第 1 步。 */
export function selectGoalProgress(content: GoalContent, hasOpenInterrupt = false) {
  const { goal_status, tasks } = content;
  const visible = goal_status === 'running' || goal_status === 'paused';
  let index = visible ? tasks.findIndex(task => task.status === 'running') : -1;
  if (visible && index < 0) {
    for (let i = tasks.length - 1; i >= 0; i--) {
      if (tasks[i].status === 'paused') {
        index = i;
        break;
      }
    }
    if (index < 0 && tasks.length > 0 && tasks.every(task => task.status === 'pending')) index = 0;
  }
  return {
    total: tasks.length,
    current: index < 0 ? null : index + 1,
    currentTaskId: tasks[index]?.task_id ?? null,
    // 任务可能先于目标完成，此时只展示完成数，不指定当前步。
    showCompletedCount:
      goal_status === 'running' && tasks.length > 0 && tasks.every(task => task.status === 'completed'),
    waiting: goal_status === 'paused' && hasOpenInterrupt,
  };
}
