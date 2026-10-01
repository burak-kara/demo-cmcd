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

/** One sample of a {@link Fragment}. */
export interface FragmentSample {
  /** In the track's timescale. */
  duration: number
  /** A sync sample decodes on its own (a keyframe, or any Opus packet). */
  isSync: boolean
  data: Uint8Array
}

/** A CMAF fragment of one track: a run of samples with consecutive decode times. */
export interface Fragment {
  /** `mfhd` sequence number: starts at 1 and rises by 1 per fragment of the track. */
  sequenceNumber: number
  /** The `track_ID` of the track in the init segment. */
  trackId: number
  /** Decode time of the first sample, in the track's timescale (`tfdt`). */
  baseMediaDecodeTime: number
  samples: readonly FragmentSample[]
}

// ISO/IEC 14496-12 §8.8.7.1: base offsets are relative to the start of the moof.
const TFHD_DEFAULT_BASE_IS_MOOF = 0x020000
// §8.8.8.1: data-offset-present, sample-duration-present, sample-size-present, sample-flags-present.
const TRUN_FLAGS = 0x000001 | 0x000100 | 0x000200 | 0x000400
// §8.8.3.1 sample_flags: sample_depends_on (bits 25-24) and sample_is_non_sync_sample (bit 16).
const SYNC_SAMPLE_FLAGS = 2 << 24
const NON_SYNC_SAMPLE_FLAGS = (1 << 24) | (1 << 16)

const BOX_HEADER = 8
const FULL_BOX_HEADER = 12
const MFHD_SIZE = FULL_BOX_HEADER + 4
const TFHD_SIZE = FULL_BOX_HEADER + 4
// Version 1: a 64-bit decode time, so a long-running track never wraps.
const TFDT_SIZE = FULL_BOX_HEADER + 8
const TRUN_HEADER_SIZE = FULL_BOX_HEADER + 4 + 4
const TRUN_ENTRY_SIZE = 12

/**
 * Writes a fragment as one `moof` (mfhd, traf(tfhd, tfdt, trun)) followed by its `mdat`
 * (ISO/IEC 14496-12 §8.8). Every sample's duration, size and flags are in the trun, so the
 * fragment depends on the init segment only for the track ID and timescale.
 */
export function writeFragment({ sequenceNumber, trackId, baseMediaDecodeTime, samples }: Fragment): Uint8Array {
  if (!Number.isSafeInteger(baseMediaDecodeTime) || baseMediaDecodeTime < 0) {
    throw new RangeError(`invalid baseMediaDecodeTime ${baseMediaDecodeTime}`)
  }
  const trunSize = TRUN_HEADER_SIZE + TRUN_ENTRY_SIZE * samples.length
  const trafSize = BOX_HEADER + TFHD_SIZE + TFDT_SIZE + trunSize
  const moofSize = BOX_HEADER + MFHD_SIZE + trafSize
  const payloadSize = samples.reduce((sum, s) => sum + s.data.byteLength, 0)
  const out = new Uint8Array(moofSize + BOX_HEADER + payloadSize)
  const view = new DataView(out.buffer)
  let pos = 0

  const u32 = (value: number) => {
    view.setUint32(pos, value)
    pos += 4
  }
  const box = (size: number, type: string) => {
    u32(size)
    for (let i = 0; i < 4; i++) out[pos++] = type.charCodeAt(i)
  }
  const fullBox = (size: number, type: string, version: number, flags: number) => {
    box(size, type)
    u32((version << 24) | flags)
  }

  box(moofSize, 'moof')
  fullBox(MFHD_SIZE, 'mfhd', 0, 0)
  u32(sequenceNumber)
  box(trafSize, 'traf')
  fullBox(TFHD_SIZE, 'tfhd', 0, TFHD_DEFAULT_BASE_IS_MOOF)
  u32(trackId)
  fullBox(TFDT_SIZE, 'tfdt', 1, 0)
  view.setBigUint64(pos, BigInt(baseMediaDecodeTime))
  pos += 8
  fullBox(trunSize, 'trun', 0, TRUN_FLAGS)
  u32(samples.length)
  // data_offset: from the start of the moof to the first sample, past the mdat header.
  u32(moofSize + BOX_HEADER)
  for (const sample of samples) {
    u32(sample.duration)
    u32(sample.data.byteLength)
    u32(sample.isSync ? SYNC_SAMPLE_FLAGS : NON_SYNC_SAMPLE_FLAGS)
  }
  box(BOX_HEADER + payloadSize, 'mdat')
  for (const sample of samples) {
    out.set(sample.data, pos)
    pos += sample.data.byteLength
  }
  return out
}

if (import.meta.vitest) {
  const { describe, expect, it } = import.meta.vitest

  const boxAt = (bytes: Uint8Array, offset: number) => ({
    size: new DataView(bytes.buffer).getUint32(offset),
    type: String.fromCharCode(...bytes.subarray(offset + 4, offset + 8)),
  })

  describe('writeFragment', () => {
    const fragment = writeFragment({
      sequenceNumber: 7,
      trackId: 1,
      baseMediaDecodeTime: 2 ** 33,
      samples: [
        { duration: 960, isSync: true, data: new Uint8Array([1, 2, 3]) },
        { duration: 960, isSync: false, data: new Uint8Array([4, 5]) },
      ],
    })
    const view = new DataView(fragment.buffer)

    it('writes a moof followed by an mdat holding every sample', () => {
      const moof = boxAt(fragment, 0)
      expect(moof).toEqual({ size: 8 + 16 + 8 + 16 + 20 + 20 + 2 * 12, type: 'moof' })
      expect(boxAt(fragment, moof.size)).toEqual({ size: 8 + 5, type: 'mdat' })
      expect(moof.size + 8 + 5).toBe(fragment.byteLength)
    })

    it('points the trun data offset at the first sample', () => {
      const trun = 8 + 16 + 8 + 16 + 20
      expect(boxAt(fragment, trun).type).toBe('trun')
      const dataOffset = view.getUint32(trun + 16)
      expect([...fragment.subarray(dataOffset)]).toEqual([1, 2, 3, 4, 5])
    })

    it('writes a 64-bit decode time', () => {
      const tfdt = 8 + 16 + 8 + 16
      expect(boxAt(fragment, tfdt).type).toBe('tfdt')
      expect(view.getBigUint64(tfdt + 12)).toBe(2n ** 33n)
    })

    it('rejects a negative decode time', () => {
      expect(() => writeFragment({ sequenceNumber: 1, trackId: 1, baseMediaDecodeTime: -1, samples: [] })).toThrow(
        RangeError,
      )
    })
  })
}
