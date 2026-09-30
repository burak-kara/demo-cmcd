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
import { buildMsfUrl, parseMsfUrl } from './msf-url';

describe('MSF URL', () => {
  it('round-trips relay, namespace and track name', () => {
    const url = buildMsfUrl('moqt://127.0.0.1:4433', 'moqtail/red-fox', 'video 1');
    expect(parseMsfUrl(url)).toEqual({
      relayUrl: 'moqt://127.0.0.1:4433',
      namespace: 'moqtail/red-fox',
      trackName: 'video 1',
    });
  });

  it('encodes hyphens so they are not read as field separators', () => {
    const url = buildMsfUrl('moqt://relay.example', 'a-b/c');
    expect(url).toContain('#msf:a.2db-c');
    expect(parseMsfUrl(url)?.namespace).toBe('a-b/c');
  });

  it('rejects URLs that are not MSF URLs', () => {
    expect(parseMsfUrl('moqt://relay.example')).toBeNull();
    expect(parseMsfUrl('not a url')).toBeNull();
  });
});
