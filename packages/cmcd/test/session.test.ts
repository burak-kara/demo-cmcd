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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { decodeTimelinePayload } from '../src/timeline'
import type { CMSFPublishTrack } from '@demo-cmcd/msf'
import {
  PublishPublication,
  ReasonPhrase,
  RequestError,
  RequestErrorCode,
  type FullTrackName,
  type MoqtObject,
  type Track,
} from 'moqtail'
import {
  CmcdSession,
  cmcdPublishTrack,
  cmcdPublishTracks,
  type CmcdClient,
  type CmcdPublisher,
  type CmcdRelay,
} from '../src/session'

interface FakeOptions {
  /** Answer PUBLISH with this error instead of accepting it. */
  reject?: RequestError
  /** The publication never writes what it is given, as when sending stalls. */
  stall?: boolean
}

/** A client whose PUBLISH is answered when `accept()` is called. */
class FakeClient {
  readonly tracks: Track[] = []
  readonly objects: MoqtObject[] = []
  readonly log: string[] = []
  readonly publications = new Map<bigint, unknown>()
  onSessionTerminated?: (reason?: unknown) => void
  accept!: () => void
  readonly #accepted = new Promise<void>((resolve) => (this.accept = resolve))
  readonly #options: FakeOptions
  #nextRequestId = 7n

  constructor(options: FakeOptions = {}) {
    this.#options = options
  }

  addOrUpdateTrack(track: Track) {
    track.trackAlias ??= 1n
    this.tracks.push(track)
  }

  async publish(_ftn: FullTrackName) {
    await this.#accepted
    if (this.#options.reject) return this.#options.reject
    const live = this.tracks.at(-1)!.trackSource.live!
    // Stands in for the publication the library creates on PUBLISH_OK, which records the
    // location of each Object it has written.
    const publication: PublishPublication = Object.create(PublishPublication.prototype, {
      latestLocation: { value: undefined, writable: true },
    })
    live.onNewObject((object) => {
      this.objects.push(object)
      if (!this.#options.stall) publication.latestLocation = object.location
    })
    const requestId = this.#nextRequestId++
    this.publications.set(requestId, publication)
    return { requestId, trackAlias: 1n }
  }

  async publishDone(_requestId: bigint, statusCode?: number) {
    this.log.push(`publishDone ${statusCode}`)
  }

  async disconnect() {
    this.log.push('disconnect')
  }

  /** Closed after disconnect: the pinned disconnect() leaves the session open. */
  readonly webTransport = { close: () => void this.log.push('close') }

  /** The relay went away. */
  terminate() {
    this.onSessionTerminated?.(new Error('relay closed'))
  }
}

const cmcdTrack = (overrides: Partial<CMSFPublishTrack> = {}): CMSFPublishTrack => ({
  namespace: 'cmcd/moqtail/red-fox',
  name: '%player-id%',
  packaging: 'eventtimeline',
  cmcdConfig: { events: ['ps'], enabledKeys: ['sta'] },
  connectionUri: 'moqt://collector.test',
  ...overrides,
})

/** The connection that delivered the catalog; `close` ends it. */
function relayConnection(client = new FakeClient()) {
  let close!: (reason: unknown) => void
  const closed = new Promise<unknown>((resolve) => (close = resolve))
  const relay: CmcdRelay = { url: 'moqt://relay.test', client: client as unknown as CmcdPublisher, closed }
  return { client, relay, close }
}

function session(
  client: FakeClient | (() => Promise<CmcdClient>),
  tracks: CMSFPublishTrack[] = [cmcdTrack()],
  startTimeoutMs?: number,
) {
  let state = 's'
  let snapshotError: Error | undefined
  const updates: number[] = []
  const s = new CmcdSession({
    tracks,
    catalogNamespace: 'moqtail/red-fox',
    relay: relayConnection().relay,
    snapshot: () => {
      if (snapshotError) throw snapshotError
      return { sta: state as 'p' }
    },
    onUpdate: (session) => updates.push(session.targets[0]?.reports ?? 0),
    connect: typeof client === 'function' ? client : async () => client as unknown as CmcdClient,
    ...(startTimeoutMs === undefined ? {} : { startTimeoutMs }),
  })
  return {
    s,
    updates,
    setState: (next: string) => (state = next),
    breakSnapshot: () => (snapshotError = new Error('snapshot broke')),
  }
}

const states = (client: FakeClient) => client.objects.map((o) => decodeTimelinePayload(o.payload!)[0]!.data['sta'])

describe('CmcdSession', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('holds reports until the PUBLISH is accepted, then sends them in order', async () => {
    const client = new FakeClient()
    const { s, setState } = session(client)
    s.report('ps')
    setState('p')
    s.report('ps')
    expect(s.targets[0]!.publishing).toBe(false)
    expect(client.objects).toHaveLength(0)

    client.accept()
    await s.ready
    expect(s.targets[0]!.publishing).toBe(true)
    await vi.waitFor(() => expect(states(client)).toEqual(['s', 'p']))
    expect(client.objects.map((o) => o.location.group)).toEqual([0n, 1n])
  })

  it('keeps only the latest groups while not publishing', async () => {
    const client = new FakeClient()
    const { s } = session(client)
    for (let i = 0; i < 70; i++) s.report('ps')
    expect(s.targets[0]!.warnings).toHaveLength(1)

    client.accept()
    await s.ready
    await vi.waitFor(() => expect(client.objects).toHaveLength(64))
    expect(client.objects[0]!.location.group).toBe(6n)
    expect(client.objects.at(-1)!.location.group).toBe(69n)
  })

  it('fails a target that does not connect in time, without throwing', async () => {
    vi.useFakeTimers()
    const { s } = session(() => new Promise<CmcdClient>(() => {}), undefined, 1000)
    s.report('ps')
    await vi.advanceTimersByTimeAsync(1000)
    await s.ready
    expect(s.targets[0]!.error).toMatch(/timed out/)
    expect(s.targets[0]!.publishing).toBe(false)
  })

  it('disconnects a client that connects after the timeout', async () => {
    vi.useFakeTimers()
    const client = new FakeClient()
    let connected!: (c: CmcdClient) => void
    const { s } = session(() => new Promise<CmcdClient>((resolve) => (connected = resolve)), undefined, 1000)
    await vi.advanceTimersByTimeAsync(1000)
    await s.ready
    connected(client as unknown as CmcdClient)
    await vi.waitFor(() => expect(client.log).toEqual(['disconnect', 'close']))
  })

  it('ends a PUBLISH accepted after the timeout', async () => {
    vi.useFakeTimers()
    const client = new FakeClient()
    const { s } = session(client, undefined, 1000)
    await vi.advanceTimersByTimeAsync(1000)
    await s.ready
    expect(s.targets[0]!.error).toMatch(/PUBLISH .* timed out/)

    client.accept()
    await vi.waitFor(() => expect(client.log).toEqual(['publishDone 2']))
  })

  it('fails only the target whose PUBLISH is rejected or whose connection fails', async () => {
    const good = new FakeClient()
    const rejecting = new FakeClient({
      reject: new RequestError(RequestErrorCode.Unauthorized, 0n, new ReasonPhrase('no')),
    })
    const clients: Record<string, () => Promise<CmcdClient>> = {
      'moqt://collector.test': async () => good as unknown as CmcdClient,
      'moqt://rejecting.test': async () => rejecting as unknown as CmcdClient,
      'moqt://down.test': async () => {
        throw new Error('connection refused')
      },
    }
    const s = new CmcdSession({
      tracks: [
        cmcdTrack(),
        cmcdTrack({ connectionUri: 'moqt://rejecting.test' }),
        cmcdTrack({ connectionUri: 'moqt://down.test' }),
      ],
      catalogNamespace: 'moqtail/red-fox',
      relay: relayConnection().relay,
      snapshot: () => ({}),
      connect: (url) => clients[url]!(),
    })
    good.accept()
    rejecting.accept()
    await s.ready
    expect(s.targets.map((t) => [t.publishing, t.error])).toEqual([
      [true, undefined],
      [false, 'PUBLISH rejected: no'],
      [false, 'connection refused'],
    ])
  })

  it('reports on the relay connection it is given and connects to the collector (MSF-01 §5.2.36)', async () => {
    const { client: relay, relay: connection } = relayConnection()
    const collector = new FakeClient()
    const connected: string[] = []
    const s = new CmcdSession({
      tracks: cmcdPublishTracks('moqtail/red-fox', ['video'], { relay: true, collectorUrl: 'moqt://collector.test' }),
      catalogNamespace: 'moqtail/red-fox',
      relay: connection,
      snapshot: () => ({ sta: 'p' }),
      connect: async (url) => {
        connected.push(url)
        return collector as unknown as CmcdClient
      },
    })
    s.report('ps')
    relay.accept()
    collector.accept()
    await s.ready
    s.report('ps')
    expect(connected).toEqual(['moqt://collector.test'])
    expect(s.targets.map((t) => [t.url, t.name, t.sid, t.reports, t.publishing])).toEqual([
      ['moqt://relay.test', s.sid, s.sid, 2, true],
      ['moqt://collector.test', s.sid, s.sid, 2, true],
    ])
    await vi.waitFor(() => expect(relay.objects.map((o) => o.location.group)).toEqual([0n, 1n]))
    await vi.waitFor(() => expect(collector.objects.map((o) => o.location.group)).toEqual([0n, 1n]))
    await s.stop()
    expect(relay.log).toEqual(['publishDone 2'])
    expect(collector.log).toEqual(['publishDone 2', 'disconnect', 'close'])
  })

  it('fails only the relay targets when the relay connection closes', async () => {
    const { client: relay, relay: connection, close } = relayConnection()
    const collector = new FakeClient()
    const s = new CmcdSession({
      tracks: cmcdPublishTracks('moqtail/red-fox', ['video'], { relay: true, collectorUrl: 'moqt://collector.test' }),
      catalogNamespace: 'moqtail/red-fox',
      relay: connection,
      snapshot: () => ({ sta: 'p' }),
      connect: async () => collector as unknown as CmcdClient,
    })
    relay.accept()
    collector.accept()
    await s.ready
    close(new Error('relay went away'))
    await vi.waitFor(() => expect(s.targets[0]!.error).toBe('relay connection lost: relay went away'))
    expect(s.targets[1]!.publishing).toBe(true)
    await s.stop()
  })

  it('ignores the relay connection closing after stop', async () => {
    const { client: relay, relay: connection, close } = relayConnection()
    const s = new CmcdSession({
      tracks: cmcdPublishTracks('moqtail/red-fox', ['video'], { relay: true }),
      catalogNamespace: 'moqtail/red-fox',
      relay: connection,
      snapshot: () => ({ sta: 'p' }),
    })
    relay.accept()
    await s.ready
    await s.stop()
    close(new Error('disconnected by its owner'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(s.targets[0]!.error).toBeUndefined()
  })

  it('numbers and derives starvation per target (CTA-5004-B sn, bs, bsd)', async () => {
    const { client: relay, relay: connection } = relayConnection()
    const collector = new FakeClient()
    let starvations: number[] = []
    const s = new CmcdSession({
      tracks: cmcdPublishTracks('moqtail/red-fox', ['video'], { relay: true, collectorUrl: 'moqt://collector.test' }),
      catalogNamespace: 'moqtail/red-fox',
      relay: connection,
      snapshot: () => ({ starvationDurationsMs: starvations }),
      connect: async () => collector as unknown as CmcdClient,
    })
    relay.accept()
    collector.accept()
    await s.ready
    s.report('ps')
    starvations = [300]
    s.report('ps')
    const reported = (client: FakeClient) =>
      client.objects.map((o) => {
        const { sn, bs, bsd } = decodeTimelinePayload(o.payload!)[0]!.data
        return { sn, bs, bsd }
      })
    const expected = [
      { sn: 0, bs: undefined, bsd: undefined },
      { sn: 1, bs: true, bsd: '(300)' },
    ]
    await vi.waitFor(() => expect(reported(relay)).toEqual(expected))
    await vi.waitFor(() => expect(reported(collector)).toEqual(expected))
    await s.stop()
  })

  it('keeps reporting to the relay when the collector cannot be reached', async () => {
    const { client: relay, relay: connection } = relayConnection()
    const s = new CmcdSession({
      tracks: cmcdPublishTracks('moqtail/red-fox', ['video'], { relay: true, collectorUrl: 'moqt://down.test' }),
      catalogNamespace: 'moqtail/red-fox',
      relay: connection,
      snapshot: () => ({ sta: 'p' }),
      connect: async () => {
        throw new Error('connection refused')
      },
    })
    relay.accept()
    await s.ready
    s.report('ps')
    expect(s.targets.map((t) => [t.url, t.publishing, t.error])).toEqual([
      ['moqt://relay.test', true, undefined],
      ['moqt://down.test', false, 'connection refused'],
    ])
    await vi.waitFor(() => expect(relay.objects).toHaveLength(1))
    await s.stop()
  })

  it('fails a target with an unusable configuration instead of throwing', async () => {
    const client = new FakeClient()
    const { s } = session(client, [cmcdTrack({ cmcdConfig: { events: [] } }), cmcdTrack({ name: '%unknown%' })])
    await s.ready
    expect(s.targets[0]!.error).toMatch(/events/)
    expect(s.targets[1]!.error).toMatch(/unresolved catalog variable %unknown%/)
  })

  it('publishes a track without a namespace under the catalog namespace (MSF-01 §5.2.2)', async () => {
    const client = new FakeClient()
    const track = cmcdTrack()
    delete track.namespace
    const { s } = session(client, [track])
    client.accept()
    await s.ready
    expect(s.targets[0]!.namespace).toBe('moqtail/red-fox')
    expect(client.tracks[0]!.fullTrackName.name).toEqual(new TextEncoder().encode(s.sid))
  })

  it('sends the last report, then PUBLISH_DONE, then disconnects', async () => {
    const client = new FakeClient()
    const { s, setState } = session(client)
    client.accept()
    await s.ready
    setState('q')
    s.report('ps')
    await s.stop()
    expect(states(client)).toEqual(['q'])
    // TRACK_ENDED (0x2), not the library default INTERNAL_ERROR (0x0).
    expect(client.log).toEqual(['publishDone 2', 'disconnect', 'close'])
  })

  it('sends reports made before PUBLISH_OK when stopped early', async () => {
    const client = new FakeClient()
    const { s } = session(client)
    s.report('ps')
    const stopping = s.stop()
    client.accept()
    await stopping
    expect(states(client)).toEqual(['s'])
    expect(client.log).toEqual(['publishDone 2', 'disconnect', 'close'])
  })

  it('waits for the last group to be written, then sends PUBLISH_DONE even if it never is', async () => {
    vi.useFakeTimers()
    const client = new FakeClient({ stall: true })
    const { s } = session(client)
    client.accept()
    await s.ready
    s.report('ps')
    const stopping = s.stop()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(client.log).toEqual([])
    await vi.advanceTimersByTimeAsync(1_100)
    await stopping
    expect(client.log).toEqual(['publishDone 2', 'disconnect', 'close'])
  })

  it('does not end a failed target but still disconnects', async () => {
    const client = new FakeClient({
      reject: new RequestError(RequestErrorCode.Unauthorized, 0n, new ReasonPhrase('no')),
    })
    const { s } = session(client)
    client.accept()
    await s.ready
    await s.stop()
    expect(client.log).toEqual(['disconnect', 'close'])
  })

  it('fails a live target when its connection is lost', async () => {
    const client = new FakeClient()
    const { s } = session(client)
    client.accept()
    await s.ready
    client.terminate()
    expect(s.targets[0]!.publishing).toBe(false)
    expect(s.targets[0]!.error).toMatch(/connection to moqt:\/\/collector.test lost: relay closed/)
    // Attempted anyway: on a lost connection the library rejects it, which is only logged.
    expect(client.log).toContain('publishDone 0')
  })

  it('announces reports made by the interval timer', async () => {
    vi.useFakeTimers()
    const client = new FakeClient()
    const { s, updates } = session(client, [
      cmcdTrack({ cmcdConfig: { events: ['t'], interval: 5000, enabledKeys: [] } }),
    ])
    await vi.advanceTimersByTimeAsync(5000)
    expect(s.targets[0]!.reports).toBe(1)
    expect(updates).toContain(1)
    client.accept()
    await s.stop()
  })

  it('fails the target instead of throwing when the snapshot throws', () => {
    const client = new FakeClient()
    const { s, breakSnapshot } = session(client)
    breakSnapshot()
    expect(() => s.report('ps')).not.toThrow()
    expect(s.targets[0]!.error).toBe('snapshot broke')
  })

  it('reports the configured sid on the target', async () => {
    const client = new FakeClient()
    const { s } = session(client, [
      cmcdTrack({ cmcdConfig: { events: ['ps'], enabledKeys: ['sid'], sid: 'from-catalog' } }),
    ])
    expect(s.targets[0]!.sid).toBe('from-catalog')
  })
})

describe('cmcdPublishTrack', () => {
  it.each(['pe', 'pc'] as const)('requests the %s event by default', async (event) => {
    const client = new FakeClient()
    const { s } = session(client, [cmcdTrack(cmcdPublishTrack('moqtail/red-fox', ['video']))])
    s.report(event)
    expect(s.targets[0]!.reports).toBe(1)
    client.accept()
    await s.stop()
  })

  it('points viewers at the collector only when one is given (MSF-01 §5.2.36)', () => {
    const at = (uri?: string) => cmcdPublishTrack('moqtail/red-fox', ['video'], uri)
    expect(at('moqt://collector.test:4443').connectionUri).toBe('moqt://collector.test:4443')
    expect(at(' moqt://collector.test ').connectionUri).toBe('moqt://collector.test')
    expect(at()).not.toHaveProperty('connectionUri')
    expect(at('  ')).not.toHaveProperty('connectionUri')
  })
})

describe('cmcdPublishTracks', () => {
  const tracks = (targets: Parameters<typeof cmcdPublishTracks>[2]) =>
    cmcdPublishTracks('moqtail/red-fox', ['video'], targets).map((t) => [t.namespace, t.name, t.connectionUri])

  it('asks for one track per target, each in its own namespace (MSF-01 §5.2.3, §5.2.36)', () => {
    expect(tracks({ relay: true, collectorUrl: 'moqt://collector.test' })).toEqual([
      ['cmcd/relay/moqtail/red-fox', '%player-id%', undefined],
      ['cmcd/collector/moqtail/red-fox', '%player-id%', 'moqt://collector.test'],
    ])
  })

  it('asks for the relay or the collector alone', () => {
    expect(tracks({ relay: true })).toEqual([['cmcd/relay/moqtail/red-fox', '%player-id%', undefined]])
    expect(tracks({ relay: false, collectorUrl: ' moqt://collector.test ' })).toEqual([
      ['cmcd/collector/moqtail/red-fox', '%player-id%', 'moqt://collector.test'],
    ])
  })

  it('asks for no collector track without a collector URL', () => {
    expect(tracks({ relay: true, collectorUrl: '  ' })).toEqual([
      ['cmcd/relay/moqtail/red-fox', '%player-id%', undefined],
    ])
    expect(tracks({ relay: false, collectorUrl: '' })).toEqual([])
  })
})
