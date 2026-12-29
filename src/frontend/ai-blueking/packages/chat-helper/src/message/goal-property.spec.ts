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

import { nestGoalModeInExtra, readGoalModeMarker, withoutGoalMarker } from './goal-property';

describe('goal-property', () => {
  const context = [{ __key: 'env', __value: 'prod' }];

  it('prefers extra.goal_mode over a legacy top-level marker', () => {
    expect(readGoalModeMarker({ extra: { goal_mode: true } })).toBe(true);
    expect(readGoalModeMarker({ goal_mode: true })).toBe(true);
    expect(readGoalModeMarker({ goal_mode: false, extra: { goal_mode: true } })).toBe(true);
  });

  it('nests the marker into extra without dropping context', () => {
    expect(nestGoalModeInExtra({ goal_mode: true, extra: { context } })).toEqual({
      extra: { context, goal_mode: true },
    });
  });

  it('strips extra.goal_mode for chat_steer payloads', () => {
    expect(withoutGoalMarker({ extra: { context, goal_mode: true } })).toEqual({ extra: { context } });
    expect(withoutGoalMarker({ goal_mode: true, extra: { context } })).toEqual({ extra: { context } });
  });

  it('reads a session_content response that only has extra.goal_mode', () => {
    expect(readGoalModeMarker({ extra: { context, goal_mode: true } })).toBe(true);
    expect(readGoalModeMarker({ extra: { context } })).toBeUndefined();
  });
});
