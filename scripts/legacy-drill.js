// 现场演练：合成旧代（计数式）播放器的三幕办理。
//
//   第一幕：旧机确已执行开场，但确认帧的批量应答在途中丢失 —— 网关凭已提交的
//           计数证据确认本次开场，重传只返回幂等结果，不重复开场。
//   第二幕：重试同节目时读到的运行状态来自旧动作（计数未超过本次指令下发时的
//           基线）—— 网关拒绝把它归到重试场次，会话进入待核/留置并留下判定轨迹。
//   第三幕：检修发现旧机重启、计数清零 —— 网关记录计数重置并说明无法确认的原因；
//           值班员接手、主管按现场新证据解除留置与检修，下一场在新计数链上正常开场。
//
// 运行：npm run drill
// 脚本在临时目录建立网关库与设备队列，启动仅监听 127.0.0.1 的真实 HTTP 服务，
// 用可控逻辑时钟驱动超时，网络丢失用注入 fetch 模拟。
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpServer } from '../src/edge/http.js';
import { ExhibitEdge } from '../src/edge/service.js';
import { DeviceSpool } from '../src/node/spool.js';
import { LegacyPlayback } from '../src/node/legacy-playback.js';
import { Uplink } from '../src/node/uplink.js';
import { EdgeStore } from '../src/store/database.js';
import { readCredentials, readLayout } from '../src/wire/config.js';

const ZONE = 'tour';
const PANEL = 'tour-panel';
const COUNT = 'tour-count';
const DOOR = 'tour-door';

const layout = readLayout(JSON.parse(await readFile(new URL('../samples/layout-mixed.json', import.meta.url), 'utf8')));
assert.equal(layout.devices.get(PANEL).profile, 'legacy', 'mixed layout must include the legacy touring controller');

const temp = await mkdtemp(join(tmpdir(), 'exhibit-legacy-drill-'));
const secret = () => randomBytes(25).toString('base64url');
const credentials = {
  operators: [
    { id: 'venue-lead', role: 'supervisor', token: secret() },
    { id: 'duty-clerk', role: 'operator', token: secret() },
  ],
  devices: Object.fromEntries([...layout.devices.keys()].map(id => [id, secret()])),
};

let store;
let server;
let edge;
let origin;
let now = 2_000_000;
let requestSeq = 0;
const spools = new Map();
const players = new Map();
const report = { acts: {} };

function log(line) {
  console.log(`[drill t=${now}] ${line}`);
}

async function closeServer() {
  if (server?.listening) {
    await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  }
  if (store) {
    store.close();
    store = null;
  }
}

async function openServer() {
  store = new EdgeStore(join(temp, 'venue.sqlite'), layout.fingerprint);
  edge = new ExhibitEdge(layout, store, () => now);
  edge.tick();
  server = createHttpServer(edge, readCredentials(credentials, layout));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
}

async function staff(path, body, { actor = 'venue-lead', key } = {}) {
  const operator = credentials.operators.find(person => person.id === actor);
  const response = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${operator.token}`,
      'content-type': 'application/json',
      ...(body !== undefined ? { 'idempotency-key': key ?? `drill-${++requestSeq}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(response.status, 200, `${path} -> ${response.status} ${JSON.stringify(data)}`);
  return data;
}

function deviceLink(id, fetchImpl) {
  return new Uplink(origin, spools.get(id), credentials.devices[id], fetchImpl ? { fetchImpl } : {});
}

async function pairDevice(id, boot, expectedGeneration = 0) {
  const assigned = (await staff(`/v1/devices/${id}/pair`, { expectedGeneration, boot })).value;
  const identity = layout.devices.get(id);
  const spool = new DeviceSpool(join(temp, `${id}.sqlite`), {
    id, role: identity.role, profile: identity.profile ?? 'modern',
  });
  spool.bind({ generation: assigned.generation, boot: assigned.boot });
  spools.set(id, spool);
  if (identity.role === 'controller') {
    players.set(id, new LegacyPlayback(spool));
  }
  return assigned;
}

async function sensorSample(id, data) {
  spools.get(id).sample(now, data);
  const result = await deviceLink(id).flush();
  assert.equal(result.confirmed, 1, `${id} sensor upload should be accepted`);
  return result;
}

async function legacyObservation(clock, snapshot) {
  return players.get(PANEL).observe(clock, snapshot);
}

async function flushPanel(fetchImpl) {
  return deviceLink(PANEL, fetchImpl).flush();
}

function advance(ms) {
  now += ms;
}

function tick() {
  edge.tick();
}

async function zoneView() {
  return staff(`/v1/zones/${ZONE}`);
}

try {
  await openServer();

  // ---- 场地准备：计数式旧舱三个设备配对，传感器新鲜 -----------------------
  await pairDevice(COUNT, 'count-boot-1');
  await pairDevice(DOOR, 'door-boot-1');
  const panelGen1 = await pairDevice(PANEL, 'legacy-boot-1');
  await sensorSample(COUNT, { count: 2 });
  await sensorSample(DOOR, { closed: true });
  await legacyObservation(now, { mode: 'idle', program: null, counter: 0 });
  await flushPanel();
  assert.equal((await zoneView()).canOpen, true, 'legacy zone should be admissible');
  log('场地就绪：tour 舱为 legacy 计数协议，门闭、2 人、控制器 idle counter=0');

  // ================= 第一幕：已执行 + 应答丢失 ==============================
  log('第一幕：旧机开场 starlight，执行后确认帧的批量应答丢失一次');
  const act1Start = (await staff(`/v1/zones/${ZONE}/sessions`, {
    program: 'starlight', guests: 2, durationMs: 120_000,
  }, { key: 'act1-start' })).value;
  assert.equal(act1Start.phase, 'starting');

  let act1Lost = false;
  const loseAct1Batch = async (url, options) => {
    const response = await fetch(url, options);
    if (!act1Lost && String(url).includes('/batch')) {
      await response.arrayBuffer(); // 网关事务已提交
      act1Lost = true;
      throw new Error('模拟链路：批量应答在途中丢失');
    }
    return response;
  };
  const act1Control = await deviceLink(PANEL, loseAct1Batch)
    .controlOnce(players.get(PANEL), () => now)
    .catch(error => {
      assert.match(error.message, /批量应答在途中丢失/);
      return { lost: true };
    });
  assert.equal(act1Control.lost, true, 'the injected response loss must surface to the node');

  // 网关在收到帧时已在同一事务内完成计数归属，场次已正常进入播放。
  const act1Session = await staff(`/v1/sessions/${act1Start.id}`);
  assert.equal(act1Session.phase, 'running', 'committed counter evidence must confirm the opening');
  assert.equal(act1Session.startedBy, act1Session.command.id);
  assert.equal(act1Session.command.profile, 'legacy');
  assert.equal(act1Session.command.legacy.baselineCounter, 0);
  assert.equal(act1Session.command.legacy.confirmedCounter, 1);
  log(`第一幕：网关已凭 counter 0->1 确认 ${act1Start.id} 播放（command ${act1Session.command.id}）`);

  // 节点重传未确认前缀：同一帧幂等返回 replay，不产生第二次开场。
  const act1Replay = await flushPanel();
  assert.deepEqual(
    { confirmed: act1Replay.confirmed, replayed: act1Replay.replayed },
    { confirmed: 1, replayed: 1 },
  );
  const act1AfterReplay = await staff(`/v1/sessions/${act1Start.id}`);
  assert.equal(act1AfterReplay.phase, 'running');
  assert.equal(act1AfterReplay.startedBy, act1Session.startedBy);
  report.acts.act1LostReplyConfirmed = {
    session: act1Start.id,
    command: act1Session.command.id,
    baselineCounter: 0,
    confirmedCounter: 1,
    replay: act1Replay.replayed,
    phase: act1AfterReplay.phase,
  };
  log(`第一幕完成：重传幂等（replayed=${act1Replay.replayed}），归属不变`);

  // 干净停场，为第二幕换新计数链做准备。
  await staff(`/v1/sessions/${act1Start.id}/stop`, { reason: '第一幕演练结束' }, { key: 'act1-stop' });
  const act1Stop = await deviceLink(PANEL).controlOnce(players.get(PANEL), () => now);
  assert.equal(act1Stop.status, 'applied');
  const act1Ended = await staff(`/v1/sessions/${act1Start.id}`);
  assert.equal(act1Ended.outcome, 'stopped');
  assert.equal(act1Ended.command.resolution, 'legacy_idle_confirmed');
  log('第一幕收尾：停场经 idle 计数证据确认，outcome=stopped');

  // ================= 第二幕：相同节目来自旧动作 ==============================
  log('第二幕：主管为旧机重启后的新上电身份配对 act2-boot（generation 2）');
  const panelGen2 = await staff(`/v1/devices/${PANEL}/pair`, {
    expectedGeneration: panelGen1.generation, boot: 'act2-boot',
  }, { actor: 'venue-lead', key: 'act2-pair' }).then(data => data.value);
  spools.get(PANEL).bind({ generation: panelGen2.generation, boot: panelGen2.boot }, { discardPending: true });
  players.set(PANEL, new LegacyPlayback(spools.get(PANEL)));
  advance(100_000);

  await sensorSample(COUNT, { count: 2 });
  await sensorSample(DOOR, { closed: true });
  // 新链路上的一次既有切换使计数停在 1（模拟本场之前旧动作留下的计数）。
  await legacyObservation(now, { mode: 'idle', program: 'previous-show', counter: 1 });
  await flushPanel();

  const act2Start = (await staff(`/v1/zones/${ZONE}/sessions`, {
    program: 'starlight', guests: 2, durationMs: 120_000,
  }, { key: 'act2-retry' })).value;
  assert.equal(act2Start.phase, 'starting');
  const act2Binding = spools.get(PANEL).status().binding;
  const act2Command = (await deviceLink(PANEL).send('poll', act2Binding)).command;
  assert.equal(act2Command.action, 'start');
  assert.equal(act2Command.ordinal, 3);
  const act2Baseline = (await staff(`/v1/sessions/${act2Start.id}`)).command.legacy.baselineCounter;
  assert.equal(act2Baseline, 1);
  log(`第二幕：重试场次 ${act2Start.id} 的开始指令 ordinal=${act2Command.ordinal}，下发基线 counter=${act2Baseline}`);

  // 稍后读到相同节目正在运行，但计数仍是旧动作的 1，没有越过本次基线。
  await legacyObservation(now, { mode: 'running', program: 'starlight', counter: 1 });
  await flushPanel();
  const act2Ambiguous = await staff(`/v1/sessions/${act2Start.id}`);
  assert.equal(act2Ambiguous.phase, 'starting', '旧动作读数不得确认重试场次');
  assert.equal(act2Ambiguous.legacyVerdict.code, 'counter_before_delivery');
  assert.equal(act2Ambiguous.legacyVerdict.baselineCounter, 1);
  assert.equal(act2Ambiguous.legacyVerdict.observedCounter, 1);
  report.acts.act2OldActionRejected = {
    session: act2Start.id,
    command: act2Command.id,
    program: 'starlight',
    baselineCounter: 1,
    observedCounter: 1,
    verdict: act2Ambiguous.legacyVerdict.code,
    phase: act2Ambiguous.phase,
  };
  log(`第二幕：相同节目读数被拒：${act2Ambiguous.legacyVerdict.message}`);

  // 值班员选择走完待核期限（也可随时停场或缩短 startTimeoutMs）。
  advance(6_001);
  tick();
  const act2Stopping = await staff(`/v1/sessions/${act2Start.id}`);
  assert.equal(act2Stopping.phase, 'stopping');
  advance(8_001);
  tick();
  let zone = await zoneView();
  assert.ok(zone.incident, '超时未确认应进入安全留置');
  const holdId = zone.incident.id;
  const act2Unconfirmed = await staff(`/v1/sessions/${act2Start.id}`);
  assert.equal(act2Unconfirmed.outcome, 'unconfirmed');
  const trailCodes = zone.incident.diagnostics.verdictTrail.map(item => item.code);
  assert.ok(trailCodes.includes('counter_before_delivery'));
  report.acts.act2Hold = {
    hold: holdId,
    reason: zone.incident.reason,
    verdictTrail: trailCodes,
    diagnostics: zone.incident.diagnostics,
  };
  log(`第二幕：待核超时进入留置 ${holdId}（reason=${zone.incident.reason}），判定轨迹=${trailCodes.join(' -> ')}`);

  // ================= 第三幕：重启重置计数与留置解除 ==========================
  log('第三幕：主管开启检修，现场发现旧机重启、计数归零');
  await staff(`/v1/zones/${ZONE}/maintenance`, { enabled: true, reason: '巡检发现旧播放器重启，计数重置' }, {
    actor: 'venue-lead', key: 'act3-maintenance-on',
  });
  advance(1_000);
  const rebooted = await players.get(PANEL).reboot(now);
  assert.equal(rebooted.status, 'rebooted');
  assert.equal(rebooted.media.counter, 0);
  assert.equal(rebooted.sample.counter, 0);
  await flushPanel();
  const panelDevice = await staff(`/v1/devices/${PANEL}`);
  assert.equal(panelDevice.counterReset.from, 1);
  assert.equal(panelDevice.counterReset.to, 0);
  zone = await zoneView();
  assert.equal(zone.incident.diagnostics.counterReset.to, 0);
  report.acts.act3ResetDiscovered = {
    counterReset: panelDevice.counterReset,
    event: 'legacy_counter_reset',
    holdDiagnostics: zone.incident.diagnostics,
  };
  log(`第三幕：检测到计数重置 ${panelDevice.counterReset.from} -> ${panelDevice.counterReset.to}，` +
    '留置证据链已标注，工作人员可据此说明当时为何无法确认');

  // 主管按新上电身份配对，节点以新 generation/boot 重新登记。
  const panelGen3 = await staff(`/v1/devices/${PANEL}/pair`, {
    expectedGeneration: panelGen2.generation, boot: 'act3-reboot',
  }, { actor: 'venue-lead', key: 'act3-pair' }).then(data => data.value);
  assert.equal(panelGen3.generation, 3);
  spools.get(PANEL).bind({ generation: panelGen3.generation, boot: panelGen3.boot }, { discardPending: true });
  players.set(PANEL, new LegacyPlayback(spools.get(PANEL)));

  // 值班员接手登记。
  await staff(`/v1/zones/${ZONE}/holds/${holdId}/ack`, { reason: '已现场核对：旧机重启计数归零，舱内无观众、门闭' }, {
    actor: 'duty-clerk', key: 'act3-ack',
  });
  log(`第三幕：值班员 duty-clerk 已接手留置 ${holdId}`);

  // 越过旧交付窗口（fence）后，提交同舱全新的空舱/门闭/控制器待机证据。
  advance(20_000);
  await legacyObservation(now, { mode: 'idle', program: null, counter: 0 });
  await flushPanel();
  await sensorSample(DOOR, { closed: true });
  await sensorSample(COUNT, { count: 0 });
  const clearedEnvelope = await staff(`/v1/zones/${ZONE}/holds/${holdId}/clear`, {
    reason: '现场状态符合恢复条件：新计数链 idle、门闭、空舱',
  }, { actor: 'venue-lead', key: 'act3-clear' });
  const cleared = clearedEnvelope.value;
  assert.equal(cleared.cleared.actor, 'venue-lead');
  zone = await zoneView();
  assert.equal(zone.incident, null);
  log(`第三幕：主管已解除留置 ${holdId}`);

  await staff(`/v1/zones/${ZONE}/maintenance`, { enabled: false, reason: '检修完成，设备与舱况正常，恢复接待' }, {
    actor: 'venue-lead', key: 'act3-maintenance-off',
  });

  // 下一场：观众到场（2 人），同节目链路在新 boot 上正常完成开场归属。
  advance(1_000);
  await sensorSample(COUNT, { count: 2 });
  await sensorSample(DOOR, { closed: true });
  const act3Next = (await staff(`/v1/zones/${ZONE}/sessions`, {
    program: 'newjourney', guests: 2, durationMs: 120_000,
  }, { actor: 'duty-clerk', key: 'act3-next-start' })).value;
  const nextControl = await deviceLink(PANEL).controlOnce(players.get(PANEL), () => now);
  assert.equal(nextControl.status, 'applied');
  assert.equal(nextControl.counter, 1);
  const act3Running = await staff(`/v1/sessions/${act3Next.id}`);
  assert.equal(act3Running.phase, 'running');
  assert.equal(act3Running.startedBy, act3Running.command.id);
  assert.equal(act3Running.command.generation, 3);
  assert.equal(act3Running.command.legacy.confirmedCounter, 1);
  zone = await zoneView();
  assert.equal(zone.currentSession.id, act3Next.id);
  assert.equal(zone.incident, null);
  report.acts.act3NextSession = {
    session: act3Next.id,
    command: act3Running.command.id,
    generation: 3,
    counter: 1,
    phase: act3Running.phase,
  };
  log(`第三幕完成：下一场 ${act3Next.id} 在重启后的新计数链上正常开场`);

  report.ok = true;
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.ok = false;
  report.error = { code: error.code ?? 'drill_failed', message: error.message };
  console.error(JSON.stringify(report, null, 2));
  throw error;
} finally {
  await closeServer();
  for (const spool of spools.values()) {
    spool.close();
  }
  await rm(temp, { recursive: true, force: true });
}
