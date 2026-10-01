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

import { logger, LogLevel, setLogLevel } from 'moqtail';
import { render } from 'preact';
import { App } from './app.tsx';
import { parseLogLevel } from './lib/utils';
import './index.css';

const initial = new URLSearchParams(window.location.search).get('logLevel') ?? 'warn';
setLogLevel(parseLogLevel(initial) ?? LogLevel.WARN);
window.setMOQtailLogLevel = raw => {
  const level = parseLogLevel(raw);
  if (level === null) logger.warn('app', `unknown log level "${raw}"`);
  else setLogLevel(level);
};

render(<App />, document.getElementById('app')!);
