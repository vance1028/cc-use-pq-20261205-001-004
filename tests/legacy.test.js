import test from 'node:test';
import assert from 'node:assert/strict';
import { DeviceSpool } from '../src/node/spool.js';
import { LegacyPlayback } from '../src/node/legacy-playback.js';
import { Uplink } from '../src/node/uplink.js';
import { httpRig, layoutData, observer, operator, rig, staffAction, supervisor } from './site-support.js';

const code = value => ({ code: value });
const ZONE = 'tour';
const PANEL = 'tour-panel';

// The shipped samples/layout.json stays the original two modern cabins; the
// legacy suite exercises the mixed-generation layout used by the field drill.
function mixedLayout() {
  const data = layoutData();
  data.zones.push({
    id: ZONE,
    name: '流动展演舱（旧代计数播放器）',
    capacity: 6,
    freshMs: 5_000,
    startTimeoutMs: 6_000,
    stopTimeoutMs: 8_000,
    retryMs: 300,
    maxRunMs: 1_800_000,
    requiresEmptyMaintenanceRelease: true,
    devices: [
      { id: PANEL, role: 'controller', profile: 'legacy' },
      { id: 'tour-count', role: 'occupancy' },
      { id: 'tour-door', role: 'guard' },
    ],
  });
  return data;
}

function legacyRig(t, options = {}) {
  return rig(t, { mutableLayout: mixedLayout(), ...options });
}

function pairTour(h) {
  h.pair(PANEL);
  h.pair('tour-count');
  h.pair('tour-door');
}

function freshTour(h, panel = { mode: 'idle', program: null, counter: 0 }, guests = 2) {
  pairTour(h);
  h.frame(PANEL, panel);
  h.frame('tour-count', { count: guests });
  h.frame('tour-door', { closed: true });
}

function beginTour(h, body = { program: 'starlight', guests: 2, durationMs: 5_000 }, key) {
  return h.edge.begin(operator, ZONE, key ?? h.nextKey(), body).value;
}

function sessionEvents(h, id) {
  return h.edge.events(observer, { after: 0, limit: 200, session: id }).events;
}

test('legacy controller confirms a start from the counter transition and closes the stop by idle evidence', t => {
  const h = legacyRig(t);
  freshTour(h);
  assert.equal(h.edge.zone(observer, ZONE).canOpen, true);

  const session = beginTour(h);
  const start = h.poll(PANEL);
  assert.equal(start.action, 'start');
  assert.equal(start.ordinal, 1);
  const delivered = h.edge.session(observer, session.id);
  assert.equal(delivered.controllerProfile, 'legacy');
  assert.equal(delivered.command.profile, 'legacy');
  assert.equal(delivered.command.legacy.baselineCounter, 0);

  // The old player executes: idle counter 0 -> running starlight counter 1.
  h.frame(PANEL, { mode: 'running', program: 'starlight', counter: 1 });
  const running = h.edge.session(observer, session.id);
  assert.equal(running.phase, 'running');
  assert.equal(running.startedBy, start.id);
  assert.equal(running.command.resolution, 'running_confirmed');
  assert.equal(running.command.legacy.confirmedCounter, 1);
  assert.equal(running.command.legacy.baselineCounter, 0);
  assert.ok(sessionEvents(h, session.id).some(e => e.kind === 'legacy_start_confirmed'));

  h.edge.end(operator, session.id, h.nextKey(), staffAction);
  const stop = h.poll(PANEL);
  assert.equal(stop.action, 'stop');
  assert.equal(stop.ordinal, 2);
  const stopping = h.edge.session(observer, session.id);
  assert.equal(stopping.command.legacy.baselineCounter, 1);

  // Stop switch: running counter 1 -> idle counter 2, program retained.
  h.frame(PANEL, { mode: 'idle', program: 'starlight', counter: 2 });
  const ended = h.edge.session(observer, session.id);
  assert.equal(ended.phase, 'ended');
  assert.equal(ended.outcome, 'stopped');
  assert.equal(ended.command.resolution, 'legacy_idle_confirmed');
  const zoneAfter = h.edge.zone(observer, ZONE);
  assert.deepEqual(zoneAfter.reasons, []);
  assert.equal(zoneAfter.canOpen, true);
});

test('a same-program reading whose counter does not advance past the delivery baseline is the old action', t => {
  const h = legacyRig(t);
  // Controller already carries one switch from before this session's chain.
  freshTour(h, { mode: 'idle', program: 'previous', counter: 1 });

  const session = beginTour(h, { program: 'starlight', guests: 2, durationMs: 5_000 });
  const start = h.poll(PANEL);
  assert.equal(h.edge.session(observer, session.id).command.legacy.baselineCounter, 1);

  // A delayed status query returns the old running state at the same counter.
  h.frame(PANEL, { mode: 'running', program: 'starlight', counter: 1 });
  const stuck = h.edge.session(observer, session.id);
  assert.equal(stuck.phase, 'starting');
  assert.equal(stuck.legacyVerdict.code, 'counter_before_delivery');
  assert.equal(stuck.legacyVerdict.baselineCounter, 1);
  assert.equal(stuck.legacyVerdict.observedCounter, 1);
  assert.ok(stuck.legacyVerdictTrail.some(v => v.code === 'counter_before_delivery'));
  const verdicts = sessionEvents(h, session.id).filter(e => e.kind === 'legacy_attribution');
  assert.ok(verdicts.some(e => e.data.verdict.code === 'counter_before_delivery'));
  assert.ok(!sessionEvents(h, session.id).some(e => e.kind === 'legacy_start_confirmed'));

  // The pending window expires; the gateway issues the serial stop and then
  // opens a safety hold with the attribution trail attached.
  h.advance(6_000);
  h.edge.tick();
  assert.equal(h.edge.session(observer, session.id).phase, 'stopping');
  h.advance(8_000);
  h.edge.tick();

  const zone = h.edge.zone(observer, ZONE);
  assert.equal(zone.currentSession, null);
  assert.ok(zone.incident);
  assert.equal(zone.incident.reason, 'stop_confirmation_timeout');
  const codes = zone.incident.diagnostics.verdictTrail.map(v => v.code);
  assert.ok(codes.includes('counter_before_delivery'));
  assert.equal(h.edge.session(observer, session.id).outcome, 'unconfirmed');

  // The old player reboots and clears its counter while still bound to the
  // previous boot: the gateway records the reset and annotates the hold.
  h.advance(1);
  h.frame(PANEL, { mode: 'idle', program: null, counter: 0 });
  const device = h.edge.device(observer, PANEL);
  assert.equal(device.counterReset.from, 1);
  assert.equal(device.counterReset.to, 0);
  assert.ok(h.edge.events(observer, { after: 0, limit: 50, device: PANEL, kind: 'legacy_counter_reset' }).events.length === 1);
  const annotated = h.edge.zone(observer, ZONE).incident;
  assert.equal(annotated.diagnostics.counterReset.to, 0);

  // Supervisor pairs the rebooted controller with a fresh boot generation.
  const holdId = zone.incident.id;
  const paired = h.pair(PANEL, 1, 'tour-reboot-boot').value;
  assert.equal(paired.generation, 2);

  // Ack, then release only with fresh post-fence empty-cabin evidence.
  h.edge.acknowledgeIncident(operator, ZONE, holdId, h.nextKey(), staffAction);
  h.advance(20_000);
  h.frame(PANEL, { mode: 'idle', program: null, counter: 0 }, { generation: 2, boot: 'tour-reboot-boot' });
  h.frame('tour-door', { closed: true });
  h.frame('tour-count', { count: 0 });
  const cleared = h.edge.clearIncident(supervisor, ZONE, holdId, h.nextKey(), staffAction).value;
  assert.equal(cleared.cleared.actor, 'supervisor');
  assert.equal(h.edge.zone(observer, ZONE).incident, null);

  // The next reception runs on the new counter chain and confirms normally.
  h.frame('tour-count', { count: 2 });
  const next = beginTour(h, { program: 'newjourney', guests: 2, durationMs: 5_000 });
  const nextStart = h.poll(PANEL);
  assert.equal(nextStart.ordinal, 3);
  h.frame(PANEL, { mode: 'running', program: 'newjourney', counter: 1 }, { generation: 2, boot: 'tour-reboot-boot' });
  const running = h.edge.session(observer, next.id);
  assert.equal(running.phase, 'running');
  assert.equal(running.startedBy, nextStart.id);
  assert.equal(running.command.legacy.confirmedCounter, 1);
});

test('legacy attribution and the open hold survive a gateway restart', t => {
  const h = legacyRig(t, { disk: true });
  freshTour(h, { mode: 'idle', program: 'previous', counter: 1 });
  const session = beginTour(h);
  h.poll(PANEL);
  h.frame(PANEL, { mode: 'running', program: 'starlight', counter: 1 });
  assert.equal(h.edge.session(observer, session.id).legacyVerdict.code, 'counter_before_delivery');
  h.advance(6_000);
  h.edge.tick();
  h.advance(8_000);
  h.edge.tick();
  const holdId = h.edge.zone(observer, ZONE).incident.id;

  h.reopen();
  const reopenedZone = h.edge.zone(observer, ZONE);
  assert.equal(reopenedZone.incident.id, holdId);
  assert.equal(h.edge.session(observer, session.id).outcome, 'unconfirmed');
  assert.ok(reopenedZone.incident.diagnostics.verdictTrail.some(v => v.code === 'counter_before_delivery'));
});

test('a pending legacy opening keeps its attribution baseline across a gateway restart and then confirms', t => {
  const h = legacyRig(t, { disk: true });
  freshTour(h);
  const session = beginTour(h, { program: 'starlight', guests: 2, durationMs: 5_000 });
  const command = h.poll(PANEL);
  assert.equal(h.edge.session(observer, session.id).command.legacy.baselineCounter, 0);

  // Restart before the confirming observation arrives; no renegotiation happens.
  h.reopen();
  assert.equal(h.edge.session(observer, session.id).phase, 'starting');

  h.frame(PANEL, { mode: 'running', program: 'starlight', counter: 1 });
  const running = h.edge.session(observer, session.id);
  assert.equal(running.phase, 'running');
  assert.equal(running.startedBy, command.id);
  assert.equal(running.command.profile, 'legacy');
  assert.equal(running.command.legacy.baselineCounter, 0);
  assert.equal(running.command.legacy.confirmedCounter, 1);
});

test('profile contracts are strict across generations', t => {
  const h = legacyRig(t);
  h.pair(PANEL);
  assert.throws(() => h.frame(PANEL, { mode: 'running', commandId: 'cmd-1' }), code('invalid_input'));
  assert.throws(() => h.frame(PANEL, { commandId: 'cmd-1', result: 'applied' }, { kind: 'ack' }), code('invalid_input'));
  h.pair('reef-panel');
  assert.throws(() => h.frame('reef-panel', { mode: 'idle', program: 'p', counter: 1 }), code('invalid_input'));
  h.pair('tour-count');
  h.frame('tour-count', { count: 1 });
});

test('lost legacy batch response replays the committed counter evidence and confirms once over HTTP', async t => {
  const h = legacyRig(t);
  const { call, origin, credentials } = await httpRig(t, h);

  const paired = await call(`/v1/devices/${PANEL}/pair`, {
    actor: 'supervisor', key: 'pair-tour-panel',
    body: { boot: 'legacy-http-boot', expectedGeneration: 0 },
  });
  assert.equal(paired.status, 200, JSON.stringify(paired.data));
  const assigned = paired.data.value;

  const panelBox = new DeviceSpool(':memory:', { id: PANEL, role: 'controller', profile: 'legacy' });
  t.after(() => panelBox.close());
  panelBox.bind({ generation: assigned.generation, boot: assigned.boot });
  const player = new LegacyPlayback(panelBox);

  h.pair('tour-count');
  h.pair('tour-door');
  h.frame('tour-count', { count: 2 });
  h.frame('tour-door', { closed: true });
  await new Uplink(origin, panelBox, credentials.devices[PANEL]).flush(); // no frames yet
  player.observe(h.now, { mode: 'idle', program: null, counter: 0 });
  const initial = await new Uplink(origin, panelBox, credentials.devices[PANEL]).flush();
  assert.equal(initial.confirmed, 1);

  const begin = await call(`/v1/zones/${ZONE}/sessions`, {
    actor: 'operator', key: 'act1-http-start',
    body: { program: 'starlight', guests: 2, durationMs: 120_000 },
  });
  assert.equal(begin.status, 200, JSON.stringify(begin.data));
  const sessionId = begin.data.value.id;

  let loseBatch = true;
  const faulty = new Uplink(origin, panelBox, credentials.devices[PANEL], {
    fetchImpl: async (url, options) => {
      const response = await fetch(url, options);
      if (loseBatch && String(url).includes('/batch')) {
        await response.arrayBuffer();
        loseBatch = false;
        throw new Error('transport lost the batch response after commit');
      }
      return response;
    },
  });
  await assert.rejects(() => faulty.controlOnce(player, () => h.now), /transport lost/);

  const confirmed = h.edge.session(observer, sessionId);
  assert.equal(confirmed.phase, 'running');
  assert.equal(confirmed.command.legacy.confirmedCounter, 1);

  const retry = await new Uplink(origin, panelBox, credentials.devices[PANEL]).flush();
  assert.deepEqual({ confirmed: retry.confirmed, replayed: retry.replayed }, { confirmed: 1, replayed: 1 });
  const after = h.edge.session(observer, sessionId);
  assert.equal(after.phase, 'running');
  assert.equal(after.startedBy, confirmed.startedBy);
});

test('modern command-id controllers and legacy counter controllers run in different zones at once', t => {
  const h = legacyRig(t);
  // Modern reef cabin keeps the original receipt/command-id contract.
  h.fresh();
  const modern = h.begin('reef', 2, 5_000);
  const modernCmd = h.poll('reef-panel');
  h.ack(modernCmd);
  h.frame('reef-panel', { mode: 'running', commandId: modernCmd.id });
  assert.equal(h.edge.session(observer, modern.id).phase, 'running');

  // Legacy tour cabin opens the same business flow with counter attribution.
  freshTour(h);
  const legacy = beginTour(h);
  const legacyCmd = h.poll(PANEL);
  h.frame(PANEL, { mode: 'running', program: 'starlight', counter: 1 });
  const legacyState = h.edge.session(observer, legacy.id);
  assert.equal(legacyState.phase, 'running');
  assert.equal(legacyState.startedBy, legacyCmd.id);

  const zones = h.edge.zones(observer).zones;
  const reef = zones.find(zone => zone.id === 'reef');
  const tour = zones.find(zone => zone.id === ZONE);
  assert.equal(reef.currentSession.id, modern.id);
  assert.equal(tour.currentSession.id, legacy.id);
  assert.equal(reef.currentSession.command.profile, 'modern');
  assert.equal(tour.currentSession.command.profile, 'legacy');
  assert.equal(reef.currentSession.command.legacy, null);
  assert.equal(tour.currentSession.command.legacy.confirmedCounter, 1);
});

test('synthetic legacy player guards ordinal replay and natural-end counter bumps', t => {
  const box = new DeviceSpool(':memory:', { id: PANEL, role: 'controller', profile: 'legacy', capacity: 8 });
  t.after(() => box.close());
  box.bind({ generation: 1, boot: 'boot' });
  const player = new LegacyPlayback(box);

  const start = {
    id: 'cmd-start', session: 's', generation: 1, ordinal: 1, action: 'start',
    expiresAt: 5_000, attempt: 1, durationMs: 700, program: 'parade',
  };
  assert.equal(player.apply(start, { observedAt: 1_000, latestServerTime: 1_000 }).status, 'applied');
  assert.equal(box.status().playback.counter, 1);
  // Duplicate delivery of the same ordinal is idempotent and reports no new switch.
  const duplicate = player.apply({ ...start, attempt: 2 }, { observedAt: 1_100, latestServerTime: 1_100 });
  assert.equal(duplicate.status, 'duplicate');
  assert.equal(duplicate.counter, 1);
  // Natural end at runningUntil = 1700 bumps the firmware counter and queues a sample.
  const watchdog = player.watchdog(1_700);
  assert.equal(watchdog.expired, true);
  assert.equal(watchdog.counter, 2);
  assert.equal(box.status().queued, 2); // start sample and natural-end sample
  // A stop arriving after natural end is a no-op mode switch: counter stays.
  const stop = { id: 'cmd-stop', session: 's', generation: 1, ordinal: 2, action: 'stop', expiresAt: 9_000, attempt: 1 };
  assert.equal(player.apply(stop, { observedAt: 1_800, latestServerTime: 1_800 }).status, 'applied');
  assert.equal(box.status().playback.mode, 'idle');
  assert.equal(box.status().playback.counter, 2);
  assert.equal(box.status().queued, 3);
  // A later start switches idle -> running again and increments the counter.
  const restart = { ...start, id: 'cmd-start-2', ordinal: 3, expiresAt: 9_000, durationMs: 700 };
  assert.equal(player.apply(restart, { observedAt: 1_900, latestServerTime: 1_900 }).status, 'applied');
  assert.equal(box.status().playback.mode, 'running');
  assert.equal(box.status().playback.counter, 3);
});
