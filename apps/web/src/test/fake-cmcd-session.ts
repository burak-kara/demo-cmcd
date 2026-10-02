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

import type { CmcdSession, CmcdSessionOptions, CmcdTargetView } from '@demo-cmcd/cmcd';

export interface FakeReport {
  event: string;
  extra: unknown;
  /** The player state when the report was made. */
  sta: unknown;
  /** How many times `stop` had run when the report was made. */
  stoppedBefore: number;
}

/** Every session the code under test created, oldest first; empty it after each test. */
export const fakeSessions: FakeCmcdSession[] = [];

/**
 * Stands in for {@link CmcdSession}: no MOQT connection, it records what reaches it.
 * Install with `vi.mock('@demo-cmcd/cmcd', …)` (see the hook tests).
 */
export class FakeCmcdSession {
  /** When set, the next construction throws this error instead. */
  static failNext: Error | null = null;
  /** While set, every `stop` waits for it (the last reports and PUBLISH_DONE in flight). */
  static holdStop: Promise<void> | null = null;

  readonly reports: FakeReport[] = [];
  stopped = 0;
  targets: CmcdTargetView[];

  constructor(readonly options: CmcdSessionOptions) {
    const failure = FakeCmcdSession.failNext;
    if (failure) {
      FakeCmcdSession.failNext = null;
      throw failure;
    }
    this.targets = options.tracks.map(t => ({
      namespace: t.namespace ?? options.catalogNamespace,
      name: t.name,
      url: t.connectionUri ?? options.relay.url,
      publishing: false,
      reports: 0,
      groups: 0,
      warnings: [],
    }));
    fakeSessions.push(this);
  }

  report(event: string, extra?: unknown): void {
    this.reports.push({
      event,
      extra,
      sta: this.options.snapshot().sta,
      stoppedBefore: this.stopped,
    });
  }

  async stop(): Promise<void> {
    this.stopped++;
    if (FakeCmcdSession.holdStop) await FakeCmcdSession.holdStop;
  }

  /** Simulates every target's PUBLISH being accepted. */
  settle(): void {
    this.targets = this.targets.map(t => ({ ...t, publishing: true }));
    this.options.onUpdate?.(this as unknown as CmcdSession);
  }
}
