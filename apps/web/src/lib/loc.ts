/**
 * Copyright 2026 The MOQtail Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { LOCProperty, type MoqtObject } from 'moqtail';

/** Wall-clock time as a LOC Timestamp: µs since the Unix epoch, no Timescale (draft-ietf-moq-loc-04). */
export function wallClockUs(nowMs: number = Date.now()): bigint {
  return BigInt(Math.round(nowMs * 1000));
}

/**
 * Wall-clock ms of an object's LOC Timestamp. Without a Timescale property the Timestamp is
 * wall-clock µs since the Unix epoch; with one it is media time, which says nothing about the
 * wall clock (draft-ietf-moq-loc-04).
 */
export function locWallClockMs(properties: MoqtObject['properties']): number | undefined {
  let timestampUs: bigint | undefined;
  for (const pair of properties ?? []) {
    const property = LOCProperty.fromKeyValuePair(pair);
    if (property === undefined) continue;
    if (LOCProperty.isTimescale(property)) return undefined;
    if (LOCProperty.isTimestamp(property)) timestampUs ??= property.timestamp;
  }
  return timestampUs === undefined ? undefined : Number(timestampUs) / 1000;
}
