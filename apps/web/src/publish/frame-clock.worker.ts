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

/**
 * Frame clock for timer-driven sources. Browsers throttle page timers in hidden or
 * occluded tabs (down to one tick per second), but not timers in a dedicated worker,
 * and worker messages reach the page unthrottled. Posts the frame index at `fps`,
 * scheduled against the start time so jitter does not accumulate. When the clock falls
 * more than a second behind (the process was suspended), the missed frames are skipped:
 * a live source resumes at the present instead of replaying the backlog in a burst.
 *
 * Messages in: `{ fps }` starts (or restarts) the clock; the page stops it by terminating
 * the worker. Messages out: the frame index, starting at 0.
 */

let timer: ReturnType<typeof setTimeout> | undefined;

self.onmessage = (e: MessageEvent<{ fps: number }>) => {
  if (timer !== undefined) clearTimeout(timer);

  const { fps } = e.data;
  const interval = 1000 / fps;
  const start = performance.now();
  let frame = 0;
  const tick = () => {
    const due = Math.floor((performance.now() - start) / interval);
    if (due - frame > fps) frame = due;
    self.postMessage(frame);
    frame++;
    timer = setTimeout(tick, Math.max(0, start + frame * interval - performance.now()));
  };
  tick();
};
