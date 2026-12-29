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
import type { IMessageProperty } from './type';

function extraOf(property?: IMessageProperty): Record<string, unknown> | undefined {
  const extra = property?.extra;
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return;
  return extra as Record<string, unknown>;
}

/** extra.goal_mode 优先于旧的顶层字段。 */
export function readGoalModeMarker(property?: IMessageProperty): boolean | undefined {
  const extra = extraOf(property);
  if (typeof extra?.goal_mode === 'boolean') return extra.goal_mode;
  if (typeof property?.goal_mode === 'boolean') return property.goal_mode;
}

/** session_content 入参和回包：goal_mode 只放 extra，保留 context 等已有字段。 */
export function nestGoalModeInExtra(property?: IMessageProperty): IMessageProperty | undefined {
  if (!property) return;
  const marker = readGoalModeMarker(property);
  if (marker === undefined) {
    if (!('goal_mode' in property)) return property;
    const rest = { ...property };
    delete rest.goal_mode;
    return Object.keys(rest).length ? rest : undefined;
  }
  const { goal_mode: _top, extra: _extra, ...rest } = property;
  return {
    ...rest,
    extra: { ...extraOf(property), goal_mode: marker },
  };
}

/** 读历史 / 回包：平台只给 extra.goal_mode，提升到顶层供展示；旧顶层仅作兼容。 */
export function liftGoalModeFromExtra(property?: IMessageProperty): IMessageProperty | undefined {
  if (!property) return;
  const marker = readGoalModeMarker(property);
  if (marker === undefined) return property;
  return { ...property, goal_mode: marker };
}

/** chat_steer / 普通发送不要带目标来源标记。 */
export function withoutGoalMarker(property?: IMessageProperty): IMessageProperty | undefined {
  if (!property) return;
  const extra = extraOf(property);
  if (!('goal_mode' in property) && extra?.goal_mode === undefined) return property;
  const rest = { ...property };
  delete rest.goal_mode;
  if (extra && 'goal_mode' in extra) {
    const nextExtra = { ...extra };
    delete nextExtra.goal_mode;
    if (Object.keys(nextExtra).length) rest.extra = nextExtra;
    else delete rest.extra;
  }
  return Object.keys(rest).length ? rest : undefined;
}
