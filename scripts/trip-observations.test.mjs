import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { TripObservations, TripUploads, TripActionGate } from '../mobile/src/lib/trip-observations.ts'

const fix = (timestamp, speed, latitude = 47, accuracy = 5) => ({
  timestamp, coords: { speed, accuracy, latitude, longitude: 6 },
})
const min = 60_000

test('missing, invalid and stale speed are unknown; a valid zero is displayed', () => {
  const obs = new TripObservations(0)
  assert.equal(obs.snapshot(1).current_speed_kmh, null)
  for (const [index, value] of [null, -1, NaN, Infinity, 500].entries()) {
    obs.accept(fix(index * 1000, value), index * 1000)
    assert.equal(obs.snapshot(index * 1000).current_speed_kmh, null)
  }
  obs.accept(fix(5000, 0), 5000)
  assert.equal(obs.snapshot(5000).current_speed_kmh, 0)
  assert.equal(obs.snapshot(20_001).current_speed_kmh, null)
  assert.deepEqual(obs.snapshot(20_001).coverage, { accepted_fixes: 1, observed_seconds: 0 })
})

test('only distinct recent ordered fixes yield observed time; gaps, poor accuracy and pause break continuity', () => {
  const obs = new TripObservations(0)
  const add = (t, speed = 12, lat = 47, acc = 5) => obs.accept(fix(t, speed, lat, acc), t)
  add(1000); add(2000); add(2000); obs.accept(fix(1200, 12), 2100)
  add(4000, 12, 47, 80); add(6000); add(8000); add(24_000)
  add(25_000, null); add(26_000); add(27_000)
  obs.pause(28_000); add(29_000); obs.resume(30_000); obs.accept(fix(29_999, 12), 30_001)
  add(31_000, 12, 48); add(32_000, 12, 48)
  assert.deepEqual(obs.snapshot(32_000).coverage, { accepted_fixes: 9, observed_seconds: 5 })
  assert.equal(obs.snapshot(32_000).distance_m, 0)
  assert.equal(obs.snapshot(32_000).duration_sec, 30)
})

test('future, expired fixes and impossible coordinate jumps add no distance or observed time', () => {
  const obs = new TripObservations(1000)
  assert.equal(obs.accept(fix(0, 5), 1000), null)
  assert.equal(obs.accept(fix(3000, 5), 2000), null)
  assert.equal(obs.accept(fix(2000, 5), 18_000), null)
  obs.accept(fix(20_000, 5), 20_000); obs.accept(fix(21_000, 5, 48), 21_000)
  assert.equal(obs.snapshot(21_000).distance_m, 0)
  assert.equal(obs.snapshot(21_000).coverage.observed_seconds, 0)
})

test('receipt distance excludes displacement during an interval without usable speed', () => {
  const obs = new TripObservations(0)
  for (const [t, s, lat] of [[0, 10, 47], [1000, 10, 47.00009], [2000, null, 47.00018], [3000, 10, 47.00027]]) {
    obs.accept(fix(t, s, lat), t)
  }
  assert.equal(obs.snapshot(3000).observed_distance_m, 10)
  assert.equal(obs.snapshot(3000).distance_m, 30)
})

test('early passive break reminder resets only after a sustained manual tracking pause', () => {
  const obs = new TripObservations(0)
  assert.equal(obs.snapshot(104 * min).break_reminder_due, false)
  assert.equal(obs.snapshot(105 * min).break_reminder_due, true)
  obs.pause(105 * min); obs.resume(106 * min)
  assert.equal(obs.snapshot(106 * min).break_reminder_due, true)
  obs.pause(107 * min)
  assert.equal(obs.snapshot(125 * min).break_reminder_due, false)
  obs.resume(125 * min)
  assert.equal(obs.snapshot(229 * min).break_reminder_due, false)
  assert.equal(obs.snapshot(230 * min).break_reminder_due, true)
})

test('receipts are coalesced, expire on failure and finish drains all event batches', async () => {
  const ticks = (s) => ({ distance_m: s * 10, observed_distance_m: s * 9, coverage: { accepted_fixes: s + 1, observed_seconds: s } })
  const receipts = []
  let queued = 3
  const uploads = new TripUploads(async (receipt) => {
    assert.equal(receipt.distance_m, receipt.observed_seconds * 9)
    receipts.push(receipt.observed_seconds)
    if (receipts.length === 1) throw new Error('offline')
  }, async () => { queued--; return true }, () => queued)
  uploads.observe(ticks(59)); uploads.observe(ticks(60)); uploads.observe(ticks(60))
  await new Promise((done) => setImmediate(done))
  uploads.observe(ticks(80))
  assert.equal(await uploads.finish(ticks(120)), true)
  assert.deepEqual(receipts, [60, 120]); assert.equal(queued, 0)
  uploads.observe(ticks(180)); assert.deepEqual(receipts, [60, 120])
})

test('an incomplete event journal does not release coverage on finalisation', async () => {
  let done
  const uploads = new TripUploads(async () => {}, () => new Promise((resolve) => { done = resolve }), () => 1)
  const active = uploads.flush()
  assert.equal(active, uploads.flush())
  const closed = uploads.finish({ distance_m: 0, observed_distance_m: 0, coverage: { accepted_fixes: 0, observed_seconds: 0 } })
  done(false)
  assert.equal(await closed, false)
})

// Run both production adapters with deterministic location providers.
const sim = {}
globalThis.yanaTripTest = sim
const mocks = {
  'expo-location': `export const Accuracy={BestForNavigation:1,High:1};
    export async function watchPositionAsync(_, cb){globalThis.yanaTripTest.foreground=cb;return {remove(){}}}
    export async function startLocationUpdatesAsync(){}; export async function stopLocationUpdatesAsync(){}`,
  'expo-task-manager': `export function defineTask(_, f){globalThis.yanaTripTest.background=f}
    export async function isTaskRegisteredAsync(){return false}`,
  'react-native': "export const Platform={OS:'android'}",
  './constants': "export const BACKGROUND_LOCATION_TASK='test'",
  './event-queue': 'export function enqueueEvent(){}',
  './sensor-buffer': 'export class SensorBuffer{async start(){return false}stop(){}}',
}
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/trip-tracker.ts') && Object.hasOwn(mocks, specifier)) {
    return { url: 'data:text/javascript,' + encodeURIComponent(mocks[specifier]), shortCircuit: true }
  }
  if (specifier.endsWith('/trip-observations')) return next(specifier + '.ts', context)
  return next(specifier, context)
} })
const { TripTracker } = await import('../src/lib/tracking.ts')
const { TripTrackerRN } = await import('../mobile/src/lib/trip-tracker.ts')

for (const mobile of [false, true]) {
  test((mobile ? 'Expo' : 'web') + ' tracker does not infer speeding or acceleration from missing speed', async (t) => {
    let clock = 1_000_000
    t.mock.method(Date, 'now', () => clock)
    if (!mobile) {
      t.mock.getter(globalThis, 'navigator', () => ({ geolocation: {
        watchPosition(cb) { sim.foreground = cb; return 1 }, clearWatch() {},
      } }))
    }
    const events = []
    const tracker = mobile ? new TripTrackerRN() : new TripTracker()
    await tracker.start({ onEvent: (e) => events.push(e) }, true)
    try {
      const add = (s) => {
        clock += 1000
        const position = fix(clock, s)
        sim.foreground(position)
        if (mobile) sim.background({ data: { locations: [position] } })
      }
      add(40); add(40); add(null); add(40); add(40)
      assert.deepEqual(events, [])
      add(35)
      assert.equal(events.length, 1); assert.equal(events[0].event_type, 'harsh_brake')
      assert.equal(events[0].speed_limit_kmh, null)
      tracker.pause(); add(0)
      const tick = await tracker.stop()
      assert.equal(tick.coverage.accepted_fixes, 5)
      assert.equal(tick.coverage.observed_seconds, 3)
      assert.equal(tick.max_speed_kmh, 144)
    } finally {
      await tracker.stop()
    }
  })
}


const finalTick = { distance_m: 1200, observed_distance_m: 1000, coverage: { accepted_fixes: 121, observed_seconds: 120 } }

test('concurrent finalisations share one event drain, and flush is closed immediately', async () => {
  let release, calls = 0, queued = 1
  const gate = new Promise(resolve => { release = resolve })
  const uploads = new TripUploads(async () => {}, async () => {
    calls++
    await gate
    queued = 0
    return true
  }, () => queued)
  const a = uploads.finish(finalTick)
  const b = uploads.finish(finalTick)
  const lateFlush = uploads.flush()
  await new Promise(resolve => setImmediate(resolve))
  release()
  const results = await Promise.all([a, b, lateFlush])
  assert.deepEqual(results, [true, true, false])
  assert.equal(calls, 1)
})

test('cancel while finalisation waits for a receipt never starts another send', async () => {
  let release, receipts = 0, batches = 0
  const gate = new Promise(resolve => { release = resolve })
  const uploads = new TripUploads(async () => { receipts++; await gate }, async () => {
    batches++
    return true
  }, () => batches === 0 ? 1 : 0)
  uploads.observe({ ...finalTick, coverage: { accepted_fixes: 61, observed_seconds: 60 } })
  const finish = uploads.finish(finalTick)
  const cancel = uploads.cancel()
  release()
  assert.equal(await finish, false)
  await cancel
  assert.equal(receipts, 1)
  assert.equal(batches, 0)
})

test('finalisation stops if an acknowledged batch makes no queue progress', async () => {
  let calls = 0
  const uploads = new TripUploads(async () => {}, async () => ++calls < 4, () => 1)
  assert.equal(await uploads.finish(finalTick), false)
  assert.equal(calls, 1)
})

test('a synchronously failing transport cannot throw out of observe or flush', async () => {
  const uploads = new TripUploads(() => { throw Error('receipt offline') },
    () => { throw Error('events offline') }, () => 1)
  assert.doesNotThrow(() => uploads.observe(finalTick))
  assert.equal(await uploads.flush(), false)
  assert.equal(await uploads.finish(finalTick), false)
})


test('cancel waits for the final batch already in flight and prevents subsequent batches', async () => {
  let release, entered, calls = 0, queued = 2
  const gate = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  const uploads = new TripUploads(async () => {}, async () => {
    calls++
    entered()
    await gate
    queued--
    return true
  }, () => queued)
  const finish = uploads.finish(finalTick)
  await started
  let cancelled = false
  const cancel = uploads.cancel().then(() => { cancelled = true })
  await new Promise(resolve => setImmediate(resolve))
  const early = cancelled
  release()
  assert.equal(await finish, false)
  await cancel
  assert.equal(early, false)
  assert.equal(calls, 1)
  assert.equal(queued, 1)
  assert.equal(await uploads.finish(finalTick), false)
})

test('a failed in-flight flush remains a failure even if it settles during final coverage', async () => {
  let releaseReceipt, releaseBatch, calls = 0
  const receipt = new Promise(resolve => { releaseReceipt = resolve })
  const batch = new Promise(resolve => { releaseBatch = resolve })
  const uploads = new TripUploads(async () => { await receipt }, async () => {
    calls++
    return calls === 1 ? batch : false
  }, () => 1)
  const flush = uploads.flush()
  const finish = uploads.finish(finalTick)
  releaseBatch(false)
  assert.equal(await flush, false)
  releaseReceipt()
  assert.equal(await finish, false)
  assert.equal(calls, 1)
})


// Execute the actual hook bodies with deterministic React state/ref and transport
// boundaries. This tests same-render races without requiring a GPS or a server.
const hookMocks = {
  react: `export const useState = initial => globalThis.yanaHookTest.useState(initial);
    export const useRef = initial => globalThis.yanaHookTest.useRef(initial);
    export const useCallback = fn => fn; export const useEffect = () => {};`,
  '@/lib/tracking': `export class TripTracker {
    async start() { globalThis.yanaHookTest.trackerStarts++ }
    stop() { globalThis.yanaHookTest.trackerStops++; return globalThis.yanaHookTest.tick }
    pause() {} resume() {} }`,
  '@/lib/trip-tracker': `export class TripTrackerRN {
    async start() { globalThis.yanaHookTest.trackerStarts++ }
    async stop() { globalThis.yanaHookTest.trackerStops++; return globalThis.yanaHookTest.tick }
    areSensorsActive() { return false } pause() {} resume() {} }`,
  '@/lib/trip-api': `export const apiTripStart = opts => globalThis.yanaHookTest.start(opts);
    export const apiTripEvents = async () => {}; export const apiTripCoverage = async () => {};
    export const apiTripEnd = opts => globalThis.yanaHookTest.end(opts);
    export const apiTripCancel = opts => globalThis.yanaHookTest.end({ ...opts, cancel: true });`,
  '@/lib/event-queue': `export const drain = () => []; export const enqueueEvent = () => {};
    export const requeue = () => {}; export const restoreQueue = async () => ({ events: [] });
    export const setActiveTrip = id => { globalThis.yanaHookTest.activeTrip = id };
    export const getActiveTrip = () => globalThis.yanaHookTest.activeTrip;
    export const resetQueue = async () => { globalThis.yanaHookTest.activeTrip = null };
    export const queueSize = () => 0;`,
  '@/lib/screen-time': `export const isNoPhoneEnabled = async () => false; export const startPhoneUseWatcher = () => () => {};`,
}
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/hooks/useTrip.ts') && Object.hasOwn(hookMocks, specifier)) {
    return { url: 'data:text/javascript,' + encodeURIComponent(hookMocks[specifier]), shortCircuit: true }
  }
  return next(specifier, context)
} })
const webHook = (await import('../src/hooks/useTrip.ts')).useTrip
const mobileHook = (await import('../mobile/src/hooks/useTrip.ts')).useTrip

function deferred() {
  let release
  const promise = new Promise(resolve => { release = resolve })
  return { promise, release }
}

for (const [label, hook] of [['web', webHook], ['Expo', mobileHook]]) {
  test(label + ' hook serializes starts and terminal actions even in the same render', async (t) => {
    const startGate = deferred(), endGate = deferred()
    const ctx = {
      slots: [], cursor: 0, activeTrip: null, starts: 0, ends: [], trackerStarts: 0, trackerStops: 0,
      tick: { distance_m: 0, observed_distance_m: 0, duration_sec: 0, max_speed_kmh: 0,
        coverage: { accepted_fixes: 0, observed_seconds: 0 }, last_position: null },
      useState(initial) {
        const i = this.cursor++
        if (!(i in this.slots)) this.slots[i] = initial
        return [this.slots[i], value => { this.slots[i] = typeof value === 'function' ? value(this.slots[i]) : value }]
      },
      useRef(initial) {
        const i = this.cursor++
        if (!(i in this.slots)) this.slots[i] = { current: initial }
        return this.slots[i]
      },
      async start() { this.starts++; await startGate.promise; return { trip_id: 'fixture-trip' } },
      async end(opts) { this.ends.push(opts); await endGate.promise; return { score: { safety_score: null } } },
    }
    globalThis.yanaHookTest = ctx
    t.mock.method(globalThis, 'setInterval', () => 1)
    t.mock.method(globalThis, 'clearInterval', () => {})
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      const body = JSON.parse(opts.body)
      const result = url.endsWith('/start') ? await ctx.start(body) :
        url.endsWith('/end') ? await ctx.end(body) : {}
      return { ok: true, json: async () => result }
    })
    const render = () => { ctx.cursor = 0; return hook() }
    const first = render()
    const a = first.start({ vehicle_id: 'fixture-vehicle' })
    const b = first.start({ vehicle_id: 'fixture-vehicle' })
    startGate.release()
    const starts = await Promise.all([a, b])
    assert.equal(ctx.starts, 1)
    assert.equal(ctx.trackerStarts, 1)
    assert.equal(starts[0].error, null)
    assert.ok(starts[1].error)
    const active = render()
    assert.equal(active.state.status, 'active')
    const ending = active.stop()
    const duplicate = active.stop()
    const cancellation = active.cancel()
    const newStart = active.start({ vehicle_id: 'fixture-vehicle' })
    endGate.release()
    const [done, denied, cancelled, restarted] = await Promise.all([ending, duplicate, cancellation, newStart])
    assert.equal(ctx.trackerStops, 1)
    assert.equal(ctx.ends.length, 1)
    assert.equal(ctx.ends[0].cancel, undefined)
    assert.equal(done.error, null)
    assert.ok(denied.error)
    assert.ok(cancelled.error)
    assert.ok(restarted.error)
    assert.equal(render().state.status, 'idle')
    const second = render()
    assert.equal((await second.start({ vehicle_id: 'fixture-vehicle' })).error, null)
    const again = render()
    const cancelling = again.cancel()
    const conflictingStop = again.stop()
    const conflictingCancel = again.cancel()
    const [cancelDone, stopDenied, cancelDenied] = await Promise.all([cancelling, conflictingStop, conflictingCancel])
    assert.equal(cancelDone.error, null)
    assert.ok(stopDenied.error)
    assert.ok(cancelDenied.error)
    assert.equal(ctx.ends.length, 2)
    assert.equal(ctx.ends[1].cancel, true)
    assert.equal(ctx.trackerStops, 2)
    assert.equal(render().state.status, 'idle')
  })
}


test('the action gate releases after a failed action, and refuses reentrant admission', async () => {
  const gate = new TripActionGate()
  await assert.rejects(gate.run(async () => {
    assert.equal(gate.busy, true)
    assert.equal(await gate.run(async () => 'unexpected', 'busy'), 'busy')
    throw new Error('fixture transport failure')
  }, 'busy'), /fixture transport failure/)
  assert.equal(gate.busy, false)
  assert.equal(await gate.run(async () => 'retry', 'busy'), 'retry')
})
