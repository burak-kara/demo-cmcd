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
// E2E: publisher + viewer in a throwaway Chrome; hide both, check the viewer keeps playing.
//
// Needs the stack from README.md "Run it" (relay, collector, compose, vite dev server) and a
// throwaway Chrome:
//   chrome --user-data-dir=<tmp> --remote-debugging-port=9333 --webtransport-developer-mode --no-first-run \
//     --auto-select-tab-capture-source-by-title=moqtail-e2e-capture
// (the last flag only for SOURCE=screen: Chrome then shares the tab with that title, no picker)
// then: node dev/e2e/hidden-viewer.mjs
//   HIDDEN_MS   hidden time, default 60000
//   SOURCE      test (default): Test Source; screen: Screen Share of a tab with moving content,
//               opened in its own window so hiding the viewer does not hide it
//   CAPTURE     with SOURCE=screen: moving (default), or static: the shared tab never changes,
//               so Chrome delivers almost no frames
//   FULLSCREEN  1: once shown again, the viewer enters and leaves fullscreen (CMCD pe, then pc)
//   TARGETS     where the viewer reports CMCD: collector (default), relay, or both; the relay
//               route is stored only while the collector runs with --relay-url
//   SWITCHES    once shown again, toggle the audio track off and on this many times (track
//               switches on the same relay session), SWITCH_GAP_MS apart (default 3000)
//   RECONNECTS  then click Connect this many more times, each a new relay session that must
//               close the previous one (count the relay's sessions afterwards)

// Endpoints; the defaults match README.md "Run it".
const port = Number(process.env.CDP_PORT ?? 9333)
const app = process.env.APP_URL ?? 'http://localhost:5173/'
const relay = process.env.RELAY_URL ?? 'moqt://localhost:4433'
const collector = process.env.COLLECTOR_URL ?? 'moqt://localhost:4443'
const HIDDEN_MS = Number(process.env.HIDDEN_MS ?? 60000)
const SOURCE = process.env.SOURCE ?? 'test'
if (SOURCE !== 'test' && SOURCE !== 'screen') throw new Error(`SOURCE must be test or screen, not ${SOURCE}`)
const CAPTURE = process.env.CAPTURE ?? 'moving'
if (CAPTURE !== 'moving' && CAPTURE !== 'static') throw new Error(`CAPTURE must be moving or static, not ${CAPTURE}`)
const FULLSCREEN = process.env.FULLSCREEN === '1'
const TARGETS = process.env.TARGETS ?? 'collector'
const SWITCHES = Number(process.env.SWITCHES ?? 0)
const SWITCH_GAP_MS = Number(process.env.SWITCH_GAP_MS ?? 3000)
const RECONNECTS = Number(process.env.RECONNECTS ?? 0)
if (!['collector', 'relay', 'both'].includes(TARGETS))
  throw new Error(`TARGETS must be collector, relay or both, not ${TARGETS}`)
// The tracks each source publishes (apps/web/src/publish/encoding.ts); the publisher's preview
// is labelled with the video track.
const EXPECTED =
  SOURCE === 'screen' ? { video: 'screen', audio: 'screen-audio' } : { video: 'test-video', audio: 'test-audio' }
// The tab Screen Share captures; Chrome picks it by this title (--auto-select-tab-capture-source-by-title).
const CAPTURE_TITLE = 'moqtail-e2e-capture'
const capturePage = `data:text/html,${encodeURIComponent(
  CAPTURE === 'static'
    ? `<title>${CAPTURE_TITLE}</title><body style="margin:0;background:#246"><h1 style="color:#fff">still</h1>`
    : `<title>${CAPTURE_TITLE}</title><style>body{margin:0;background:#111}div{width:200px;height:200px;` +
        'background:#e33;animation:m 2s linear infinite alternate}@keyframes m{to{transform:translate(600px,300px) rotate(1turn)}}' +
        '</style><div></div>',
)}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const conn = (url) =>
  new Promise((res) => {
    const ws = new WebSocket(url)
    let id = 0
    const pending = new Map()
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data)
      if (pending.has(d.id)) {
        pending.get(d.id)(d)
        pending.delete(d.id)
      }
    }
    ws.onopen = () =>
      res({
        send: (method, params = {}) =>
          new Promise((r) => {
            const i = ++id
            pending.set(i, r)
            ws.send(JSON.stringify({ id: i, method, params }))
          }),
      })
  })
const browser = await conn((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl)
async function open(url, options = {}) {
  const {
    result: { targetId },
  } = await browser.send('Target.createTarget', { url, ...options })
  const t = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.id === targetId)
  const page = await conn(t.webSocketDebuggerUrl)
  page.targetId = targetId
  page.ev = async (expr, options = {}) => {
    const r = await page.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
      ...options,
    })
    if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails))
    return r.result.result.value
  }
  await sleep(2500)
  return page
}
const helpers = `
  window.__set = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
  window.__btn = t => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === t);
  window.__source = t => [...document.querySelectorAll('span')].find(s => s.textContent === t).closest('div');
  window.__check = (label, on) => { const b = [...document.querySelectorAll('button[role=checkbox]')].find(b => b.textContent.trim().startsWith(label)); if ((b.getAttribute('aria-checked') === 'true') !== on) b.click(); };
  window.__center = el => { const r = el.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; };
`
// A real click (Input.dispatchMouseEvent): el.click() carries no user activation, which
// getDisplayMedia and playback need.
async function click(page, [x, y]) {
  for (const type of ['mousePressed', 'mouseReleased'])
    await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
}
const windowOf = async (page) =>
  (await browser.send('Browser.getWindowForTarget', { targetId: page.targetId })).result.windowId

// Screen Share: opens the capture tab in its own window, then toggles the source with a real click.
async function shareScreen(pub) {
  const capture = await open(capturePage, { newWindow: true })
  await pub.send('Page.bringToFront')
  await click(pub, await pub.ev(`__center(__source('Screen Share'))`))
  const sharing = `document.body.innerText.includes('Embed timestamp')`
  for (let i = 0; i < 20 && !(await pub.ev(sharing)); i++) await sleep(500)
  if (!(await pub.ev(sharing)))
    throw new Error(
      `Screen Share did not start: is Chrome running with --auto-select-tab-capture-source-by-title=${CAPTURE_TITLE}?`,
    )
  // Starting a capture can focus the captured window, and new tabs open in the focused window.
  await pub.send('Page.bringToFront')
  return capture
}

// Publisher
const pub = await open(app)
await pub.ev(helpers + `__btn('Publish').click()`)
await sleep(500)
const relayInput = `document.querySelector('input[placeholder="https://relay.example.com:443"]')`
const collectorInput = `document.querySelector('input[placeholder^="moqt://collector.example.com"]')`
console.log(
  'publish defaults:',
  JSON.stringify(await pub.ev(`({ relay: ${relayInput}.value, collector: ${collectorInput}.value })`)),
)
const ns = await pub.ev(`
  __set(${relayInput}, ${JSON.stringify(relay)});
  ${SOURCE === 'test' ? `__source('Test Source').click();` : ''}
  __set(${collectorInput}, ${JSON.stringify(collector)});
  __check('Relay', ${TARGETS !== 'collector'});
  __check('Collector', ${TARGETS !== 'relay'});
  document.querySelector('input[placeholder="moqtail/blue-fox"]').value`)
const capture = SOURCE === 'screen' ? await shareScreen(pub) : null
await sleep(300)
await pub.ev(`__btn('Go Live').click()`)
await sleep(5000)
console.log(
  'publisher:',
  ns,
  await pub.ev(`document.body.innerText.includes('Stop') ? 'live' : document.body.innerText.slice(0, 300)`),
)
const previewLabels = await pub.ev(
  `[...document.querySelectorAll('main video')].map(v => v.parentElement.querySelector('span')?.textContent ?? null)`,
)
console.log('preview labels:', JSON.stringify(previewLabels))
if (!previewLabels.includes(EXPECTED.video)) throw new Error(`the preview is not labelled ${EXPECTED.video}`)

// Viewer
const view = await open(app)
await view.send('Page.bringToFront')
const box = await view.ev(
  helpers +
    `
  __set(document.querySelector('input[type=url]'), ${JSON.stringify(relay)});
  __set(document.querySelector('input[placeholder="org/channel"]'), ${JSON.stringify(ns)});
  window.__log = [];
  const v = document.querySelector('video');
  for (const e of ['play', 'playing', 'pause', 'waiting', 'seeking', 'seeked']) v.addEventListener(e, () => __log.push([Math.round(performance.now()), e, document.hidden]));
  document.addEventListener('visibilitychange', () => __log.push([Math.round(performance.now()), 'vis', document.hidden]));
  __center(__btn('Connect'))`,
)
await sleep(300)
await click(view, box)
await sleep(8000)
{
  // The viewer plays the source's video track; it reports the audio track it plays alongside.
  const tracks = `(() => {
    const rows = [...document.querySelectorAll('label')].filter(l => l.querySelector('input[type=checkbox]')).map(l => ({
      role: l.parentElement.parentElement.firstElementChild.textContent.startsWith('Video') ? 'video' : 'audio',
      name: l.querySelector('.truncate').textContent, checked: l.querySelector('input').checked, l }));
    const selected = role => rows.find(r => r.role === role && r.checked)?.name ?? null;
    return { tracks: rows.map(r => r.role + ':' + r.name), video: selected('video'), audio: selected('audio'),
      expected: (r => r && __center(r.l))(rows.find(r => r.role === 'video' && r.name === ${JSON.stringify(EXPECTED.video)})) }; })()`
  let selected = await view.ev(tracks)
  if (selected.video !== EXPECTED.video && selected.expected) {
    await click(view, selected.expected)
    await sleep(5000)
    selected = await view.ev(tracks)
  }
  console.log('viewer tracks:', JSON.stringify({ ...selected, expected: undefined }))
  if (selected.video !== EXPECTED.video || selected.audio !== EXPECTED.audio)
    throw new Error(`the viewer does not play ${EXPECTED.video} with ${EXPECTED.audio}`)
}
const state = `(() => { const v = document.querySelector('video');
  const sid = (document.body.innerText.match(/sid ([0-9a-f-]{8,})/) || [])[1];
  return { hidden: document.hidden, paused: v.paused, t: +v.currentTime.toFixed(2), audioBytes: v.webkitAudioDecodedByteCount, videoBytes: v.webkitVideoDecodedByteCount,
    ahead: v.buffered.length ? +(v.buffered.end(v.buffered.length - 1) - v.currentTime).toFixed(2) : null,
    sid, log: __log }; })()`
const visible = await view.ev(state)
console.log('viewer visible:', JSON.stringify(visible))

// Hide publisher and viewer behind a blank tab
const blank = await open('about:blank')
await blank.send('Page.bringToFront')
if (capture) {
  const windows = { capture: await windowOf(capture), viewer: await windowOf(view), blank: await windowOf(blank) }
  console.log('windows:', JSON.stringify(windows))
  if (windows.capture === windows.viewer || windows.blank !== windows.viewer)
    throw new Error('the blank tab must hide the viewer, not the captured tab')
}
const t0 = Date.now()
await sleep(HIDDEN_MS)
const hidden = await view.ev(state)
console.log(
  'viewer hidden:',
  JSON.stringify({
    ...hidden,
    wall: +((Date.now() - t0) / 1000).toFixed(2),
    advanced: +(hidden.t - visible.t).toFixed(2),
  }),
)
console.log('VIEWER_SID', hidden.sid)
await browser.send('Target.closeTarget', { targetId: blank.targetId })
await view.send('Page.bringToFront')
await sleep(1500)
const shown = await view.ev(state)
console.log(
  'viewer shown again:',
  JSON.stringify({ hidden: shown.hidden, paused: shown.paused, t: shown.t, log: shown.log.slice(visible.log.length) }),
)
if (FULLSCREEN) {
  // requestFullscreen needs a user gesture (userGesture: true); CMCD reports pe, then pc.
  for (const [step, call] of [
    ['enter', `document.querySelector('video').requestFullscreen()`],
    ['exit', 'document.exitFullscreen()'],
  ]) {
    const outcome = await view.ev(`${call}.then(() => 'ok', e => e.name + ': ' + e.message)`, { userGesture: true })
    await sleep(3000)
    console.log(
      `fullscreen ${step}:`,
      JSON.stringify({ outcome, fullscreen: await view.ev('!!document.fullscreenElement') }),
    )
  }
}
if (SWITCHES > 0) {
  // Each toggle disposes the player and builds another on the Connect's relay session.
  const audioRow = `__center([...document.querySelectorAll('label')].find(l => l.querySelector('input[type=checkbox]')
    && l.querySelector('.truncate')?.textContent === ${JSON.stringify(EXPECTED.audio)}))`
  const playing = `(() => { const v = document.querySelector('video');
    return { paused: v.paused, t: +v.currentTime.toFixed(2),
      error: (document.body.innerText.match(/.*(?:connection lost|Subscription failed|already subscribed).*/) || [])[0] ?? null }; })()`
  const before = await view.ev(playing)
  for (let i = 1; i <= SWITCHES; i++) {
    await click(view, await view.ev(audioRow))
    await sleep(SWITCH_GAP_MS)
    await click(view, await view.ev(audioRow))
    await sleep(SWITCH_GAP_MS)
    console.log(`switch ${i}:`, JSON.stringify(await view.ev(playing)))
  }
  await sleep(4000)
  const after = await view.ev(playing)
  console.log('after switches:', JSON.stringify({ ...after, advanced: +(after.t - before.t).toFixed(2) }))
  if (after.paused || after.error || after.t <= before.t) throw new Error('playback did not survive the switches')
}
if (RECONNECTS > 0) {
  // Each Connect opens a new relay session (and Collector target session) and releases the
  // previous one, which must then be closed.
  const playing = `(() => { const v = document.querySelector('video'); return { paused: v.paused, t: +v.currentTime.toFixed(2) }; })()`
  for (let i = 1; i <= RECONNECTS; i++) {
    await click(view, await view.ev(`__center(__btn('Connect'))`))
    await sleep(6000)
    console.log(`reconnect ${i}:`, JSON.stringify(await view.ev(playing)))
  }
}
const cmcdTargets = await view.ev(`(document.body.innerText.match(/.*cmcd\\/.*/g) || []).slice(0, 3)`)
console.log('cmcd targets:', JSON.stringify(cmcdTargets))
if (cmcdTargets.length !== (TARGETS === 'both' ? 2 : 1)) throw new Error(`expected CMCD targets for ${TARGETS}`)
// Leaving the Watch tab quits playback: the last report (sta=q) goes out, then PUBLISH_DONE.
await view.ev(`__btn('Publish').click()`)
await sleep(8000)
console.log(
  'after quit:',
  JSON.stringify(await view.ev(`(document.body.innerText.match(/.*cmcd\\/.*/g) || []).slice(0, 3)`)),
)
process.exit(0)
