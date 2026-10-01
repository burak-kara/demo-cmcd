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

/** Relay the Watch and Publish tabs start with; set VITE_DEFAULT_RELAY_URL to change it. */
export const DEFAULT_RELAY_URL =
  import.meta.env.VITE_DEFAULT_RELAY_URL ?? 'moqt://relay.moqtail.dev';

/**
 * CMCD collector the Publish tab starts with; set VITE_DEFAULT_CMCD_COLLECTOR_URL to change it.
 * Empty in the form means the relay.
 */
export const DEFAULT_CMCD_COLLECTOR_URL =
  import.meta.env.VITE_DEFAULT_CMCD_COLLECTOR_URL ?? 'moqt://cmcd-collector.moqtail.dev';
