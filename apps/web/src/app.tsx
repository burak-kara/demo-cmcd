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

import { useState, useRef, useCallback } from 'preact/hooks';
import type { Tab } from '@/types';
import { Header } from '@/components/Header';
import { Sidebar } from '@/components/Sidebar';
import { VideoPlayer } from '@/components/VideoPlayer';
import { LocalPreview } from '@/components/LocalPreview';
import { usePlayback } from '@/hooks/usePlayback';
import { usePublisher } from '@/hooks/usePublisher';
import { VIDEO_TRACK } from '@/publish/encoding';

export function App() {
  const [tab, setTab] = useState<Tab>('watch');
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playback = usePlayback(videoRef);
  const publishing = usePublisher(tab);
  const resetPlayback = playback.reset;

  const handleTabChange = useCallback(
    async (next: Tab) => {
      if (next !== 'watch' && tab === 'watch') await resetPlayback();
      setTab(next);
    },
    [tab, resetPlayback],
  );

  // Derived state
  const hasTracks = playback.tracks.length > 0;
  const { sources, publishStatus, testStream } = publishing;
  const activeCameraStream = sources.find(s => s.kind === 'camera' && s.enabled)?.stream ?? null;
  const activeScreenStream = sources.find(s => s.kind === 'screen' && s.enabled)?.stream ?? null;
  const previewScreen = activeScreenStream && {
    stream: activeScreenStream,
    label: VIDEO_TRACK.screen,
  };
  const previewOther = activeCameraStream
    ? { stream: activeCameraStream, label: VIDEO_TRACK.camera }
    : testStream && { stream: testStream, label: VIDEO_TRACK.test };
  const showPreview =
    tab === 'publish' &&
    (publishStatus === 'publishing' || !!activeCameraStream || !!activeScreenStream) &&
    (!!previewOther || !!previewScreen);

  return (
    <div className="flex h-dvh w-dvw flex-col bg-neutral-950 font-sans text-neutral-100 antialiased">
      <Header status={playback.status} />

      <div className="flex h-full min-h-0 w-full flex-1 grow flex-col md:flex-row">
        <Sidebar
          tab={tab}
          onTabChange={handleTabChange}
          watch={{
            relayUrl: playback.relayUrl,
            onRelayUrlChange: playback.setRelayUrl,
            namespace: playback.namespace,
            onNamespaceChange: playback.setNamespace,
            status: playback.status,
            tracks: playback.tracks,
            selectedVideo: playback.selectedVideo,
            selectedAudio: playback.selectedAudio,
            onConnect: playback.connect,
            onTrackChange: playback.changeTrack,
            error: playback.error,
            cmcd: playback.cmcdTargets,
          }}
          publishProps={publishing}
        />

        {/* Main area */}
        {tab === 'watch' ? (
          <VideoPlayer ref={videoRef} hasTracks={hasTracks} mode="watch" />
        ) : showPreview ? (
          <main className="relative flex flex-1 flex-col items-center justify-center overflow-hidden bg-neutral-950 p-4 md:p-6">
            <div
              className="w-full overflow-hidden rounded-xl bg-black shadow-2xl shadow-black/60"
              style={{ aspectRatio: '16/9' }}
            >
              <LocalPreview screen={previewScreen} other={previewOther} />
            </div>
          </main>
        ) : (
          <VideoPlayer ref={videoRef} hasTracks={false} mode="publish" />
        )}
      </div>
    </div>
  );
}
