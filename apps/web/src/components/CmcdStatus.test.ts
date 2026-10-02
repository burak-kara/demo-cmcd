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

import { afterEach, describe, expect, it } from 'vitest';
import { h, render } from 'preact';
import type { CmcdTargetView } from '@demo-cmcd/cmcd';
import { CmcdStatus } from './CmcdStatus';

const target = (overrides: Partial<CmcdTargetView>): CmcdTargetView => ({
  namespace: 'cmcd/relay/moqtail/red-fox',
  name: 'player-1',
  url: 'moqt://127.0.0.1:4433',
  publishing: true,
  reports: 1,
  groups: 1,
  warnings: [],
  ...overrides,
});

describe('CmcdStatus', () => {
  afterEach(() => render(null, document.body));

  it('shows each target with the host it reports to', () => {
    render(
      h(CmcdStatus, {
        targets: [
          target({}),
          target({
            namespace: 'cmcd/collector/moqtail/red-fox',
            url: 'moqt://collector.test:4443/cmcd',
            reports: 2,
          }),
        ],
      }),
      document.body,
    );
    const lines = [...document.body.querySelectorAll('p[title]')].map(p => p.textContent);
    expect(lines).toEqual([
      '→ cmcd/relay/moqtail/red-fox · 127.0.0.1:4433',
      '→ cmcd/collector/moqtail/red-fox · collector.test:4443',
    ]);
    expect(document.body.textContent).toContain('2 reports');
  });
});
