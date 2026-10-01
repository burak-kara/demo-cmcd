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

/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BUILD_COMMIT?: string;
  readonly VITE_BUILD_DATE?: string;
  /** Relay the Watch and Publish tabs start with. */
  readonly VITE_DEFAULT_RELAY_URL?: string;
  /** CMCD collector the Publish tab starts with. */
  readonly VITE_DEFAULT_CMCD_COLLECTOR_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** Chrome's MediaStreamTrackProcessor (not in lib.dom). */
declare class MediaStreamTrackProcessor<T extends VideoFrame | AudioData = VideoFrame> {
  constructor(init: { track: MediaStreamTrack; maxBufferSize?: number });
  readonly readable: ReadableStream<T>;
}

interface Window {
  /** Changes the log level from the console, e.g. `setMOQtailLogLevel('debug')`. */
  setMOQtailLogLevel?: (raw: string) => void;
}
