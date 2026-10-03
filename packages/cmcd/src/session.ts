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

import { resolveCmcdConfig, type CmcdConfig } from './config'
import {
  CMCD_EVENT_TYPE,
  EVENT_TIMELINE_MIME_TYPE,
  EVENT_TIMELINE_PACKAGING,
  type CmcdEvent,
  type CmcdKey,
} from './keys'
import { CmcdReporter, type CmcdPlayerSnapshot, type CmcdReportData } from './reporter'
import type { CmcdTimelineRecord } from './timeline'
import type { CMSFPublishTrack } from '@demo-cmcd/msf'
import {
  AuthorizationToken,
  FullTrackName,
  LiveTrackSource,
  Location,
  MOQtailClient,
  MoqtObject,
  ObjectForwardingPreference,
  PublishDoneStatusCode,
  PublishPublication,
  RequestError,
  type Track,
  logger,
} from 'moqtail'

/** Namespace prefix under which this app publishes and monitors CMCD tracks. */
export const CMCD_NAMESPACE_PREFIX = 'cmcd'

/** Priority of CMCD objects: below media (1) and catalog (0). */
const CMCD_PUBLISHER_PRIORITY = 2

/** How long connecting, and then the PUBLISH round trip, may each take before a target fails. */
const CMCD_START_TIMEOUT_MS = 10_000

/** How long stopping waits for a publication to write its last group before PUBLISH_DONE. */
const CMCD_END_TIMEOUT_MS = 6_000

/** How often stopping checks whether the last group has been written. */
const WRITE_POLL_MS = 20

/** Groups kept while a target is not publishing yet; older ones are dropped first. */
const MAX_BACKLOG_GROUPS = 64

/** Default report configuration used by the Publish tab and the `?cmcd=1` fallback. */
export const DEFAULT_CMCD_CONFIG = {
  events: ['t', 'ps', 'e', 'bc', 'b', 'm', 'um', 'pe', 'pc'],
  interval: 5000,
  enabledKeys: [
    'bg',
    'bl',
    'br',
    'bs',
    'bsa',
    'bsd',
    'bsda',
    'cid',
    'dfa',
    'ec',
    'lb',
    'ltc',
    'msd',
    'mtp',
    'pb',
    'pr',
    'pt',
    'sid',
    'sn',
    'st',
    'sta',
    'tb',
    'tbl',
  ],
} satisfies CmcdConfig & { events: CmcdEvent[]; enabledKeys: CmcdKey[] }

/**
 * Publish track that asks each viewer to report CMCD for `contentNamespace`
 * (draft-wilaw-moq-cmcd-event-timeline-00 §4.2). The track name is resolved per player.
 * `depends` lists the media tracks the reports describe (draft-ietf-moq-msf-01 §8.2).
 * `connectionUri` names the collector viewers connect to for publishing it (MSF-01
 * §5.2.36); without one they publish it on the connection that delivered the catalog.
 * The namespace names the target, `cmcd/relay/…` or `cmcd/collector/…`, so that a catalog
 * asking for both keeps track names unique per namespace (MSF-01 §5.2.3).
 */
export function cmcdPublishTrack(
  contentNamespace: string,
  depends: string[],
  connectionUri?: string,
): CMSFPublishTrack {
  const uri = connectionUri?.trim()
  return {
    namespace: `${CMCD_NAMESPACE_PREFIX}/${uri ? 'collector' : 'relay'}/${contentNamespace}`,
    name: '%player-id%',
    packaging: EVENT_TIMELINE_PACKAGING,
    eventType: CMCD_EVENT_TYPE,
    mimeType: EVENT_TIMELINE_MIME_TYPE,
    depends,
    cmcdConfig: DEFAULT_CMCD_CONFIG,
    ...(uri ? { connectionUri: uri } : {}),
  }
}

/** Where viewers report CMCD: the relay they watch from, a collector, or both. */
export interface CmcdTargets {
  /** Report on the relay: a publish track without `connectionUri`. */
  relay: boolean
  /** Collector to report to; blank means none. */
  collectorUrl?: string | undefined
}

/**
 * One CMCD publish track per target (see {@link cmcdPublishTrack}): none for the relay,
 * `connectionUri` for a collector. A viewer reports to each, so it sends every report
 * once per target.
 */
export function cmcdPublishTracks(
  contentNamespace: string,
  depends: string[],
  targets: CmcdTargets,
): CMSFPublishTrack[] {
  const collectorUrl = targets.collectorUrl?.trim()
  return [
    ...(targets.relay ? [cmcdPublishTrack(contentNamespace, depends)] : []),
    ...(collectorUrl ? [cmcdPublishTrack(contentNamespace, depends, collectorUrl)] : []),
  ]
}

/**
 * Resolves `true` once `publication` has written an Object of `group` or later, or `false`
 * after `timeoutMs`. The pinned moqtail has no event for this, so its latest written
 * location is polled.
 */
function writtenUpTo(publication: PublishPublication, group: bigint, timeoutMs: number): Promise<boolean> {
  let checksLeft = Math.ceil(timeoutMs / WRITE_POLL_MS)
  return new Promise((resolve) => {
    const check = () => {
      const latest = publication.latestLocation
      if (latest !== undefined && latest.group >= group) {
        clearInterval(timer)
        resolve(true)
      } else if (checksLeft-- <= 0) {
        clearInterval(timer)
        resolve(false)
      }
    }
    const timer = setInterval(check, WRITE_POLL_MS)
    check()
  })
}

/**
 * Settles like `promise`, or rejects once `ms` have passed. A value that arrives after the
 * timeout is handed to `onLate`, so it can be released.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, what: string, onLate?: (value: T) => void): Promise<T> {
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      reject(new Error(`${what} timed out after ${ms} ms`))
    }, ms)
  })
  promise.then(
    (value) => {
      if (timedOut) onLate?.(value)
    },
    () => {},
  )
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** Resolves `%variable%` references (draft-ietf-moq-msf-01 §5.4). Throws on unknown variables. */
function substitute(value: string, variables: Record<string, string>): string {
  return value.replace(/%([A-Za-z0-9_-]+)%/g, (_, name: string) => {
    const resolved = variables[name]
    if (resolved === undefined) throw new Error(`unresolved catalog variable %${name}%`)
    return resolved
  })
}

export interface CmcdTargetView {
  namespace: string
  name: string
  /** Endpoint the target publishes to: the collector, or the relay without `connectionUri`. */
  url: string
  /** Session id this target reports in `sid`: the configured one, else the generated one. */
  sid?: string | undefined
  /** False until the PUBLISH is accepted; reports made before then are held back. */
  publishing: boolean
  reports: number
  groups: number
  lastRecord?: CmcdTimelineRecord
  warnings: readonly string[]
  error?: string
}

/** The part of {@link MOQtailClient} a CMCD target publishes with; tests supply a fake. */
export type CmcdPublisher = Pick<MOQtailClient, 'addOrUpdateTrack' | 'publish' | 'publishDone' | 'publications'>

/** A connection the session opens itself, to a collector, and so also closes. */
export type CmcdClient = CmcdPublisher & Pick<MOQtailClient, 'disconnect' | 'webTransport' | 'onSessionTerminated'>

/**
 * The connection that delivered the catalog. Targets without a `connectionUri` publish on it
 * (MSF-01 §5.2.36); its owner, the viewer's Connect (`usePlayback`), closes it, so the session
 * never does.
 */
export interface CmcdRelay {
  url: string
  client: CmcdPublisher
  /** Resolves once the connection has ended. */
  closed: Promise<unknown>
}

/**
 * Lifecycle of one target. Reports are held in `pending` until the PUBLISH is accepted;
 * `failed` and `ended` are final.
 */
type TargetState =
  | { kind: 'pending'; backlog: MoqtObject[]; dropped: number }
  | {
      kind: 'live'
      client: CmcdPublisher
      requestId: bigint
      controller: ReadableStreamDefaultController<MoqtObject>
      publication?: PublishPublication | undefined
      /** The last group handed to the publication. */
      lastGroup?: bigint
    }
  | { kind: 'failed' }
  | { kind: 'ended' }

interface Target {
  view: CmcdTargetView
  /** Publishes on the relay connection, having no `connectionUri`. */
  onRelay: boolean
  reporter?: CmcdReporter | undefined
  state: TargetState
  /** Settles when the target is publishing or has failed. */
  started: Promise<void>
}

export interface CmcdSessionOptions {
  /** CMCD publish tracks from the catalog (or a fallback). */
  tracks: CMSFPublishTrack[]
  /** Namespace of the catalog track, inherited by publish tracks without one (MSF-01 §5.2.2). */
  catalogNamespace: string
  /** The connection that delivered the catalog, for tracks without a `connectionUri`. */
  relay: CmcdRelay
  snapshot: () => CmcdPlayerSnapshot
  /** Called whenever a report is produced or a target changes state. */
  onUpdate?: (session: CmcdSession) => void
  /** Opens a MOQT connection to a collector. Defaults to {@link MOQtailClient.new}. */
  connect?: (url: string) => Promise<CmcdClient>
  /** Overrides {@link CMCD_START_TIMEOUT_MS}. */
  startTimeoutMs?: number
}

const targetLabel = (view: CmcdTargetView) => `${view.namespace}/${view.name}`

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * Publishes CMCD reports for one playback session to every configured target.
 *
 * Construction returns at once and never delays playback: each target connects and
 * PUBLISHes in the background, and its reports are held until the publication is live (a
 * live track source drops what is produced before publishing starts). Connecting and the
 * PUBLISH round trip each get {@link CMCD_START_TIMEOUT_MS}; a target that runs out fails
 * without affecting the others, as does one whose connection or publication is lost.
 * Targets without a `connectionUri` publish on the relay connection the player watches on;
 * the session opens one connection per collector endpoint and closes those it opened.
 */
export class CmcdSession {
  /** Generated session id, used as `%player-id%` and as `sid` unless a target configures one. */
  readonly sid = crypto.randomUUID()
  /** Settles when every target is publishing or has failed. */
  readonly ready: Promise<void>

  readonly #options: CmcdSessionOptions
  readonly #startTimeoutMs: number
  readonly #targets: Target[] = []
  readonly #clients = new Map<string, Promise<CmcdClient>>()
  #stopping = false

  constructor(options: CmcdSessionOptions) {
    this.#options = options
    this.#startTimeoutMs = options.startTimeoutMs ?? CMCD_START_TIMEOUT_MS
    for (const track of options.tracks) this.#targets.push(this.#createTarget(track))
    this.ready = Promise.all(this.#targets.map((t) => t.started)).then(() => {})
    void options.relay.closed.then((reason) => this.#relayLost(reason))
  }

  /** A snapshot of every target; later changes are announced through `onUpdate`. */
  get targets(): CmcdTargetView[] {
    return this.#targets.map((t) => ({ ...t.view }))
  }

  /**
   * Reports `event` to every target whose configuration enables it. A target whose report
   * fails is failed on its own; reporting never throws into playback.
   */
  report(event: CmcdEvent, extra?: CmcdReportData): void {
    for (const target of this.#targets) {
      try {
        target.reporter?.report(event, extra)
      } catch (err) {
        this.#fail(target, err)
      }
    }
  }

  /**
   * Publishes the pending reports, ends every live track with PUBLISH_DONE once its last
   * group is sent (or after {@link CMCD_END_TIMEOUT_MS}), then disconnects.
   */
  async stop(): Promise<void> {
    this.#stopping = true
    for (const target of this.#targets) target.reporter?.stop()
    await this.ready
    await Promise.all(this.#targets.map((target) => this.#endTarget(target)))
    const clients = await Promise.allSettled(this.#clients.values())
    await Promise.all(clients.map((c) => (c.status === 'fulfilled' ? this.#disconnect(c.value) : null)))
  }

  #update(): void {
    this.#options.onUpdate?.(this)
  }

  /**
   * Disconnects `client`, then closes its WebTransport session: the pinned moqtail-ts
   * `disconnect()` never closes it. Drop the `close()` once the
   * pin has the fix.
   */
  async #disconnect(client: CmcdClient): Promise<void> {
    await client.disconnect().catch((err) => logger.debug('cmcd', `disconnect failed: ${errorMessage(err)}`))
    try {
      client.webTransport.close()
    } catch (err) {
      // Already closed: by the peer, or by a disconnect() that does it.
      logger.debug('cmcd', `WebTransport close failed: ${errorMessage(err)}`)
    }
  }

  #client(url: string): Promise<CmcdClient> {
    let client = this.#clients.get(url)
    if (!client) {
      const connect = this.#options.connect ?? ((u) => MOQtailClient.new({ url: u }))
      client = withTimeout(
        connect(url),
        this.#startTimeoutMs,
        `connecting to ${url}`,
        (late) => void this.#disconnect(late),
      ).then((c) => {
        c.onSessionTerminated = (reason) => this.#connectionLost(url, reason)
        return c
      })
      this.#clients.set(url, client)
    }
    return client
  }

  #relayLost(reason: unknown): void {
    if (this.#stopping) return
    for (const target of this.#targets) {
      if (!target.onRelay) continue
      if (target.state.kind !== 'pending' && target.state.kind !== 'live') continue
      this.#fail(target, new Error(`relay connection lost: ${errorMessage(reason)}`))
    }
  }

  #connectionLost(url: string, reason: unknown): void {
    if (this.#stopping) return
    for (const target of this.#targets) {
      if (target.onRelay || target.view.url !== url) continue
      if (target.state.kind !== 'pending' && target.state.kind !== 'live') continue
      this.#fail(target, new Error(`connection to ${url} lost: ${errorMessage(reason)}`))
    }
  }

  #createTarget(track: CMSFPublishTrack): Target {
    const namespaceTemplate = track.namespace ?? this.#options.catalogNamespace
    const target: Target = {
      view: {
        namespace: namespaceTemplate,
        name: track.name,
        url: track.connectionUri ?? this.#options.relay.url,
        publishing: false,
        reports: 0,
        groups: 0,
        warnings: [],
      },
      onRelay: track.connectionUri === undefined,
      state: { kind: 'pending', backlog: [], dropped: 0 },
      started: Promise.resolve(),
    }
    try {
      const config = resolveCmcdConfig(track.cmcdConfig)
      target.view.warnings = config.warnings
      const variables = { 'player-id': this.sid, sid: this.sid }
      const namespace = substitute(namespaceTemplate, variables)
      const name = substitute(track.name, variables)
      if (!namespace) throw new Error('publish track has no namespace')
      target.view.namespace = namespace
      target.view.name = name
      const ftn = FullTrackName.tryNew(namespace, name)

      target.reporter = new CmcdReporter({
        config,
        snapshot: this.#options.snapshot,
        sid: this.sid,
        onReport: (record) => {
          target.view.reports = target.reporter?.reportCount ?? target.view.reports + 1
          target.view.lastRecord = record
          this.#update()
        },
        onError: (err) => this.#fail(target, err),
        sink: (groupId, payload) => {
          target.view.groups = Number(groupId) + 1
          this.#deliver(
            target,
            MoqtObject.newWithPayload(
              ftn,
              new Location(groupId, 0n),
              CMCD_PUBLISHER_PRIORITY,
              ObjectForwardingPreference.Subgroup,
              0n,
              null,
              payload,
            ),
          )
          this.#update()
        },
      })
      target.view.sid = target.reporter.sid
      target.reporter.start()
      target.started = this.#startPublishing(target, track, ftn)
    } catch (err) {
      this.#fail(target, err)
    }
    return target
  }

  async #startPublishing(target: Target, track: CMSFPublishTrack, ftn: FullTrackName) {
    const label = targetLabel(target.view)
    try {
      // A connectionUri equal to the relay's still gets a connection of its own (MSF-01 §5.2.36).
      const client = target.onRelay ? this.#options.relay.client : await this.#client(target.view.url)
      let controller!: ReadableStreamDefaultController<MoqtObject>
      const stream = new ReadableStream<MoqtObject>({ start: (c) => (controller = c) })
      const trackEntry: Track = {
        fullTrackName: ftn,
        trackSource: { live: new LiveTrackSource(stream) },
        publisherPriority: CMCD_PUBLISHER_PRIORITY,
      }
      client.addOrUpdateTrack(trackEntry)
      const parameters = track.token
        ? [AuthorizationToken.newUseValue(0, new TextEncoder().encode(track.token))]
        : undefined
      const result = await withTimeout(
        client.publish(ftn, true, trackEntry.trackAlias!, parameters),
        this.#startTimeoutMs,
        `PUBLISH ${label}`,
        (late) => {
          // Accepted after the target gave up: end the track instead of leaving it open.
          if (late instanceof RequestError) return
          logger.warn('cmcd', `${label}: PUBLISH accepted after the timeout, ending it`)
          client
            .publishDone(late.requestId, PublishDoneStatusCode.TrackEnded)
            .catch((err) => logger.debug('cmcd', `${label}: ${errorMessage(err)}`))
        },
      )
      if (result instanceof RequestError) {
        throw new Error(`PUBLISH rejected: ${result.reasonPhrase.phrase}`)
      }
      // Stopped or failed while the PUBLISH was in flight.
      if (target.state.kind !== 'pending') {
        await client
          .publishDone(result.requestId, PublishDoneStatusCode.TrackEnded)
          .catch((err) => logger.debug('cmcd', `${label}: ${errorMessage(err)}`))
        return
      }
      const publication = client.publications.get(result.requestId)
      const { backlog } = target.state
      target.state = {
        kind: 'live',
        client,
        requestId: result.requestId,
        controller,
        publication: publication instanceof PublishPublication ? publication : undefined,
      }
      for (const object of backlog) this.#deliver(target, object)
      target.view.publishing = true
      logger.log('cmcd', `reporting to ${label} (sid=${target.view.sid})`)
      this.#update()
    } catch (err) {
      this.#fail(target, err)
    }
  }

  #deliver(target: Target, object: MoqtObject): void {
    const { state } = target
    if (state.kind === 'pending') {
      state.backlog.push(object)
      if (state.backlog.length > MAX_BACKLOG_GROUPS) {
        state.backlog.shift()
        if (state.dropped++ === 0) {
          const warning = `not publishing yet: keeping only the latest ${MAX_BACKLOG_GROUPS} groups`
          target.view.warnings = [...target.view.warnings, warning]
          logger.warn('cmcd', `${targetLabel(target.view)}: ${warning}`)
        }
      }
      return
    }
    if (state.kind !== 'live') return
    try {
      state.controller.enqueue(object)
      state.lastGroup = object.location.group
    } catch {
      logger.warn('cmcd', `${targetLabel(target.view)}: track closed, dropping report`)
    }
  }

  /** Ends a live target: its last groups are sent, then PUBLISH_DONE, even if sending stalls. */
  async #endTarget(target: Target): Promise<void> {
    const { state } = target
    if (state.kind !== 'live') return
    const label = targetLabel(target.view)
    target.state = { kind: 'ended' }
    target.view.publishing = false
    try {
      // The pinned moqtail drops Objects still queued when the source closes, so the track
      // is closed only once its last group has been written.
      const { publication, lastGroup } = state
      if (publication && lastGroup !== undefined) {
        const written = await writtenUpTo(publication, lastGroup, CMCD_END_TIMEOUT_MS)
        if (!written) logger.warn('cmcd', `${label}: last reports not sent in time, ending anyway`)
      }
      state.controller.close()
    } catch (err) {
      logger.warn('cmcd', `${label}: ${errorMessage(err)}, sending PUBLISH_DONE anyway`)
    } finally {
      await state.client
        .publishDone(state.requestId, PublishDoneStatusCode.TrackEnded)
        .catch((err) => logger.warn('cmcd', `${label}: PUBLISH_DONE failed: ${errorMessage(err)}`))
    }
  }

  #fail(target: Target, err: unknown): void {
    if (target.state.kind === 'failed' || target.state.kind === 'ended') return
    const { state } = target
    target.state = { kind: 'failed' }
    target.reporter?.stop()
    target.reporter = undefined
    target.view.publishing = false
    target.view.error = errorMessage(err) || 'unknown error'
    if (state.kind === 'live') {
      try {
        state.controller.close()
      } catch {
        // Already closed by the library.
      }
      // End the track on the collector too; this fails harmlessly when the connection is gone.
      state.client
        .publishDone(state.requestId, PublishDoneStatusCode.InternalError, 'CMCD reporting failed')
        .catch((err) => logger.debug('cmcd', `${targetLabel(target.view)}: ${errorMessage(err)}`))
    }
    logger.error('cmcd', `CMCD target ${targetLabel(target.view)}: ${target.view.error}`)
    this.#update()
  }
}
