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
import {
  cameraBitrate,
  keyframeEvery,
  SCREEN_AUDIO_TRACK,
  TEST_AUDIO_TRACK,
  VIDEO_TRACK,
} from './encoding';

describe('encoding', () => {
  it('spaces keyframes by time, whatever the frame rate', () => {
    expect(keyframeEvery(30, 2)).toBe(60);
    expect(keyframeEvery(60, 2)).toBe(120);
    expect(keyframeEvery(10, 1)).toBe(10);
    expect(keyframeEvery(0.4, 1)).toBe(1);
  });

  it('sizes the camera bitrate at ~0.04 bits per pixel, capped at 4 Mbps', () => {
    expect(cameraBitrate(1280, 720, 30)).toBe(1_106_000);
    expect(cameraBitrate(640, 480, 15)).toBe(184_000);
    expect(cameraBitrate(1920, 1080, 60)).toBe(4_000_000);
  });

  it('names each track after its source', () => {
    expect(VIDEO_TRACK).toEqual({ camera: 'camera', screen: 'screen', test: 'test-video' });
    expect(TEST_AUDIO_TRACK).toBe('test-audio');
    expect(SCREEN_AUDIO_TRACK).toBe('screen-audio');
  });
});
