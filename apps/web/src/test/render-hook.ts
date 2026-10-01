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

import { h, render } from 'preact';
import { act } from 'preact/test-utils';

/**
 * Renders `hook` in a probe component on document.body and runs its effects; unmount with
 * `render(null, document.body)`.
 */
export function renderHook<T>(hook: () => T): { current(): T } {
  let latest: { value: T } | undefined;
  const Probe = () => {
    latest = { value: hook() };
    return null;
  };
  act(() => {
    render(h(Probe, null), document.body);
  });
  return {
    current() {
      if (!latest) throw new Error('hook did not render');
      return latest.value;
    },
  };
}
