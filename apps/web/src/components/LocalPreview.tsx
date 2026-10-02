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

import { useEffect, useRef } from 'preact/hooks';

/** A local stream and its label: the name of the track it is published as. */
export interface PreviewSource {
  stream: MediaStream;
  label: string;
}

interface LocalPreviewProps {
  screen: PreviewSource | null;
  /** The camera or the Test Source: picture-in-picture over a screen share. */
  other: PreviewSource | null;
}

function PreviewVideo({
  stream,
  className,
  label,
}: {
  stream: MediaStream;
  className?: string;
  label?: string;
}) {
  const ref = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream;
    el.play().catch(() => {});
    return () => {
      el.srcObject = null;
    };
  }, [stream]);

  return (
    <div className={`relative overflow-hidden ${className ?? ''}`}>
      <video ref={ref} autoPlay muted playsInline className="h-full w-full object-cover" />
      {label && (
        <span className="absolute bottom-2 left-2 rounded bg-black/60 px-2 py-0.5 font-mono text-[10px] text-white/70">
          {label}
        </span>
      )}
    </div>
  );
}

export function LocalPreview({ screen, other }: LocalPreviewProps) {
  if (screen && other) {
    // Screen as main, the other source PiP in bottom-right
    return (
      <div className="relative h-full w-full overflow-hidden rounded-xl bg-black">
        <PreviewVideo stream={screen.stream} className="h-full w-full" label={screen.label} />
        <div className="absolute right-4 bottom-4 h-[22%] w-[25%] overflow-hidden rounded-lg border-2 border-white/20 shadow-lg">
          <PreviewVideo stream={other.stream} className="h-full w-full" label={other.label} />
        </div>
      </div>
    );
  }

  const only = screen ?? other;
  if (!only) return null;
  return (
    <div className="h-full w-full overflow-hidden rounded-xl bg-black">
      <PreviewVideo stream={only.stream} className="h-full w-full" label={only.label} />
    </div>
  );
}
