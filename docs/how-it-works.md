# How it works

The publisher and the viewers are the browser app (`apps/web`). The publisher sends a catalog and
media tracks to the relay, and each viewer reports CMCD on the targets that the catalog names. The
README has the [diagram](../README.md).

## Catalog and media

- **Publisher.** **Go Live** announces the namespace and publishes a `catalog` track and the tracks of each source ([Sources](#sources)).
  - Media is CMAF, as CMSF-01 packages it: each object holds one CMAF chunk (a video frame, or a few Opus packets), and each group starts with a keyframe.
  - Each track's init segment is in the catalog's `initDataList`, named by the track's `initRef` (CMSF-01 §3.1). Every media track is marked `isLive`.
  - The catalog goes out as soon as every track has its init segment, and no media object goes before it (MSF-01 §11.2). An unchanged catalog is sent again every 10 s, for caches.
  - Group IDs start at the wall clock in ms, so a later **Go Live** under the same namespace continues above the earlier groups (MSF-01 §6.1).
- **Viewer.** **Connect** opens one session to the relay and subscribes once to the catalog, from the Next Object with a fill of the current group (MOQT §3.5), so the latest catalog arrives at once. MSF-01 §5 asks for a Joining FETCH (offset 0), which draft-22 no longer has; the fill is its replacement.
  - The latest catalog arrives at once: 30–42 ms after **Connect** against the local relay.
  - Later catalogs come over the subscription and refresh the track list.
  - Track switches play from the catalog the session already holds.
  - The viewer reads catalogs of version `draft-01` only (MSF-01 §5.1.1).
- **Watch URL.** The app's address with `?url=` and an MSF URL that names the catalog track: `moqt://<relay>#msf:<namespace>--catalog` (MSF-01 §11.1).

## How viewers report CMCD

### Targets

On the **Publish** tab, under **CMCD**, the publisher asks viewers to report and chooses where: **Relay**, **Collector**, or both (Collector alone by default). The catalog then lists one CMCD publish track per target (draft-wilaw-moq-cmcd-event-timeline §4.1), each in its own namespace, because MSF-01 §5.2.3 requires track names unique per namespace:

| Target    | Track                             | `connectionUri` | Reaches the collector                                                                                                             |
| --------- | --------------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Relay     | `cmcd/relay/<ns>/<player-id>`     | none            | through the relay: the collector, run with `--relay-url`, sends `SUBSCRIBE_TRACKS cmcd`, and the relay pushes it every CMCD track |
| Collector | `cmcd/collector/<ns>/<player-id>` | the collector   | directly: the viewer connects to the collector and publishes the track there                                                      |

The relay knows nothing about CMCD: it re-publishes the track like any other.

### Connections

MSF-01 §5.2.36 decides where a viewer publishes each track: with a `connectionUri`, it MUST open a new connection to that URI; without one, it SHOULD publish on the connection that delivered the catalog. Each viewer therefore opens:

| Targets   | WebTransport session to the relay | WebTransport session to the collector |
| --------- | --------------------------------- | ------------------------------------- |
| Relay     | catalog, media, `cmcd/relay/…`    | none                                  |
| Collector | catalog, media                    | `cmcd/collector/…`                    |
| Both      | catalog, media, `cmcd/relay/…`    | `cmcd/collector/…`                    |

- The viewer opens its relay session on **Connect** and keeps it, with its one catalog subscription, across track switches. On a new **Connect** or a reset, it closes the session only after the CMCD session has sent its last report and PUBLISH_DONE. The demo closes the WebTransport session itself, as the pinned library's `disconnect()` leaves it open; so does the Collector target.
- If the relay session ends, playback stops with an error, and the targets still connected report `e` with `ec` `RELAY_CONNECTION_LOST`, then `sta=f`; the Relay target ends with the session (see [Known limitations](known-limitations.md)).
- The publisher has one session to the relay. The collector has one raw-QUIC connection to it (ALPN `moqt-22`), which carries every viewer's Relay target.
- Measured with `dev/e2e/hidden-viewer.mjs`:
  - with `TARGETS=relay` and `both`, the relay sees one WebTransport session for the publisher and one per viewer;
  - with `RECONNECTS`, each new **Connect** ends the previous session at the relay and at the collector.

### Duplicate reports

With both targets, a viewer sends every report twice, once per target, with the same `sid`. Each copy belongs to its own report stream: `sn` is numbered, `bs` and `bsd` derived, and `msd` sent once per target (CTA-5004-B), so the copies are never merged. The collector stores each record with its route in `target` (`collector` or `relay`). The dashboard's **Target** variable shows one route at a time, so no panel counts a viewer twice, and **Reports per target** compares what each route delivered. Filter by `target` in your own queries too ([Storage](../apps/collector/README.md#storage)).

## Sources

| Source       | Tracks                     | Video                                                          |
| ------------ | -------------------------- | -------------------------------------------------------------- |
| Camera       | `camera`                   | the camera's size and frame rate, keyframe every 2 s           |
| Screen share | `screen`, `screen-audio`   | up to 1280×720 at the capture's frame rate, keyframe every 2 s |
| Test Source  | `test-video`, `test-audio` | 1280×720 at 10 fps, keyframe every second                      |

- The `-audio` tracks are silent. They keep a viewer in a background tab playing: Chrome pauses video-only media in hidden tabs. A muted viewer can still be paused there, and reports the pause.
- Screen share encodes the latest captured frame on a steady clock, because Chrome delivers frames only when the screen changes: a viewer can join a still screen.
- **Embed timestamp** stamps the wall-clock time on the camera or screen video; the Test Source always shows it.
