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

import { describe, expect, it } from 'vitest';
import { LOCProperties } from 'moqtail';
import { locWallClockMs, wallClockUs } from './loc';

describe('LOC wall clock (draft-ietf-moq-loc-04)', () => {
  it('writes the Timestamp in microseconds', () => {
    expect(wallClockUs(1_756_885_678_361)).toBe(1_756_885_678_361_000n);
  });

  it('reads a Timestamp without Timescale as wall-clock microseconds', () => {
    const properties = new LOCProperties().addTimestamp(wallClockUs(1_756_885_678_361)).build();
    expect(locWallClockMs(properties)).toBe(1_756_885_678_361);
  });

  it('ignores a Timestamp that a Timescale turns into media time', () => {
    const properties = new LOCProperties().addTimestamp(90_000n).addTimescale(90_000n).build();
    expect(locWallClockMs(properties)).toBeUndefined();
  });

  it('returns undefined without a Timestamp', () => {
    expect(locWallClockMs(null)).toBeUndefined();
    expect(locWallClockMs(new LOCProperties().addVideoFrameMarking(1).build())).toBeUndefined();
  });
});
