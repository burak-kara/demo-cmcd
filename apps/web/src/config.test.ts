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
import { defaultCollectorUrl } from '@/config';

describe('defaultCollectorUrl', () => {
  it('names the collector on the host that serves the page', () => {
    expect(defaultCollectorUrl('cmcd.example.org', undefined)).toBe('moqt://cmcd.example.org');
  });

  it('keeps a configured URL, as vite dev sets', () => {
    expect(defaultCollectorUrl('localhost', 'moqt://localhost:4443')).toBe('moqt://localhost:4443');
  });
});
