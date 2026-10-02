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

import type { CmcdTargetView } from '@demo-cmcd/cmcd';
import { plural } from '@/lib/utils';

function TargetState({ target }: { target: CmcdTargetView }) {
  if (target.error) return <p className="text-[11px] text-red-400">{target.error}</p>;
  if (!target.publishing) {
    return (
      <p className="text-[11px] text-amber-400/80 tabular-nums">
        connecting… {plural(target.reports, 'report')} held back
      </p>
    );
  }
  return (
    <p className="text-[11px] text-neutral-400 tabular-nums">
      {plural(target.reports, 'report')} in {plural(target.groups, 'group')}
    </p>
  );
}

/** The host and port a target reports to: its namespace already names the target. */
const host = (target: CmcdTargetView) =>
  target.url.replace(/^[a-z]+:\/\//i, '').replace(/[/?#].*$/, '');

/** Watch-tab summary of the CMCD reports this player is publishing. */
export function CmcdStatus({ targets }: { targets: CmcdTargetView[] }) {
  return (
    <div className="space-y-2 border-t border-white/6 p-4">
      <div className="flex items-center gap-2">
        <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
        <span className="text-[11px] font-semibold tracking-widest text-neutral-500 uppercase">
          CMCD reporting
        </span>
      </div>
      {targets.map(target => (
        <div
          key={`${target.url} ${target.namespace}/${target.name}`}
          className="space-y-1 rounded-lg border border-neutral-800 bg-neutral-900/60 p-2"
        >
          <p
            className="truncate font-mono text-[10px] text-neutral-300"
            title={`${target.namespace} via ${target.url}`}
          >
            → {target.namespace} · {host(target)}
          </p>
          {target.sid && (
            <p className="truncate font-mono text-[10px] text-neutral-500" title={target.sid}>
              sid {target.sid}
            </p>
          )}
          <TargetState target={target} />
          {target.warnings.map(w => (
            <p key={w} className="text-[10px] text-amber-400/80">
              {w}
            </p>
          ))}
          {target.lastRecord && (
            <pre className="overflow-x-auto rounded bg-black/40 p-1.5 font-mono text-[10px] leading-4 text-neutral-400">
              {Object.entries(target.lastRecord.data)
                .map(([k, v]) => `${k}=${String(v)}`)
                .join('\n')}
            </pre>
          )}
        </div>
      ))}
    </div>
  );
}
