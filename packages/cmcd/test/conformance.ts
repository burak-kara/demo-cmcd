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

/**
 * Loads `dev/conformance/cmcd/records.json`, the CMCD vectors this package and the Rust
 * collector both assert against.
 *
 * It lives outside `src/` so that Node's `fs` never reaches the bundle: in-source test
 * blocks import it dynamically, and `import.meta.vitest` is defined away at build time.
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const FIXTURE = resolve(dirname(fileURLToPath(import.meta.url)), '../../../dev/conformance/cmcd/records.json')
/** One value case of `dev/conformance/cmcd/records.json`. */
export interface CmcdValueCase {
  key: string
  value: unknown
  valid: boolean
  note?: string
}

/** `dev/conformance/cmcd/records.json`: how CMCD Event Timeline reports are validated. */
export interface CmcdFixture {
  keys: Record<string, string>
  tokens: Record<'e' | 'sta' | 'st' | 'ot', string[]>
  maxLength: Record<string, number>
  values: CmcdValueCase[]
  versions: { data: Record<string, unknown>; supported: boolean; note?: string }[]
  /** Whole Event Timeline documents: which records both receivers keep, and with which keys. */
  payloads: {
    note?: string
    /** Typed data whose encoding is `payload[0].data`, when the case pins encoder output. */
    input?: Record<string, unknown>
    payload: unknown
    kept: { t: number; keys: string[] }[]
  }[]
}

export const cmcd = (): CmcdFixture => JSON.parse(readFileSync(FIXTURE, 'utf8')) as CmcdFixture
