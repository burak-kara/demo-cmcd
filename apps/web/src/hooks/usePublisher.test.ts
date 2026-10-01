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

import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import type { PublisherConfig } from '@/publish/publisher';
import { usePublisher, type Publishing } from './usePublisher';

/** Every Publisher the hook creates; `start` fails like a rejected PUBLISH_NAMESPACE. */
const created = vi.hoisted(() => [] as { config: PublisherConfig; started: number }[]);

vi.mock('@/publish/publisher', () => ({
  Publisher: class {
    readonly entry: { config: PublisherConfig; started: number };
    constructor(config: PublisherConfig) {
      this.entry = { config, started: 0 };
      created.push(this.entry);
    }
    async start() {
      this.entry.started++;
      this.entry.config.onStatus('error', 'PUBLISH_NAMESPACE rejected');
    }
    async stop() {}
    get testStream() {
      return null;
    }
  },
}));

function renderHook(): { current: () => Publishing } {
  let latest: Publishing | undefined;
  const Probe = () => {
    latest = usePublisher('publish');
    return null;
  };
  render(h(Probe, null), document.body);
  return { current: () => latest! };
}

describe('usePublisher', () => {
  afterEach(() => {
    render(null, document.body);
    created.length = 0;
  });

  it('starts a new publisher on Go Live after a failed start', async () => {
    const hook = renderHook();
    await act(() => hook.current().onPublish());
    expect(hook.current().publishStatus).toBe('error');
    expect(hook.current().error).toBe('PUBLISH_NAMESPACE rejected');

    await act(() => hook.current().onPublish());
    expect(created.map(p => p.started)).toEqual([1, 1]);
  });
});
