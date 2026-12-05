// Attribution for old-generation controllers.
//
// A modern controller reports the exact command id attached to every action,
// so the gateway correlates a measured state with `sample.commandId`. A legacy
// controller can only expose its current program, mode and a per-boot switch
// counter. The counter increments after each program/mode switch since power
// on (some firmwares also increment it when playback ends naturally).
//
// Correlation rule for a start command: the measured running state may only
// be attributed to that command when the counter has advanced *past the
// counter observed at the command's first delivery*, and the measured
// (mode, program) matches the command. A reading whose counter is equal to or
// below the delivery baseline is the leftover state of an older action — the
// same program name alone must never decide the attribution.
//
// A counter moving backwards inside the same binding is a reboot/reset signal
// handled in devices.js (`stream.counterReset`); such a chain can no longer
// prove any outstanding action.

export function legacyObservation(signal) {
  const sample = signal?.sample;
  if (!sample || !Number.isSafeInteger(sample.counter)) {
    return null;
  }
  return {
    mode: sample.mode,
    program: sample.program ?? null,
    counter: sample.counter,
    observedAt: sample.observedAt ?? sample.at ?? null,
    seq: sample.seq ?? null,
  };
}

function verdict(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

export function evaluateLegacyStart(command, signal) {
  const legacy = command.legacy;
  const observed = legacyObservation(signal);
  if (!command || command.profile !== 'legacy' || !legacy) {
    return verdict('legacy_profile_missing', 'Command is not on the legacy counter protocol');
  }
  if (!observed) {
    return verdict('legacy_evidence_missing', 'The controller has not reported a counter observation');
  }
  if (signal.status !== 'fresh') {
    return verdict(`controller_${signal.status}`, 'Controller evidence is not fresh', { observed });
  }
  if (command.generation !== signal.generation) {
    return verdict('controller_binding_changed', 'The controller binding changed after the command', { observed });
  }
  if (observed.mode !== 'running') {
    return verdict('mode_not_running', 'The controller is not running the requested program', { observed });
  }
  if (observed.program !== command.program) {
    return verdict('program_mismatch', 'The running program differs from the requested program', {
      expectedProgram: command.program,
      observedProgram: observed.program,
      observed,
    });
  }
  if (command.firstDeliveredAt !== null && observed.observedAt !== null &&
      observed.observedAt < command.firstDeliveredAt) {
    return verdict('evidence_before_delivery', 'The observation predates the first command delivery', { observed });
  }
  const baseline = legacy.baselineCounter;
  if (baseline === null || baseline === undefined) {
    return verdict('counter_baseline_missing', 'No counter was known when the command was delivered', { observed });
  }
  if (observed.counter <= baseline) {
    return verdict('counter_before_delivery',
      'The switch counter did not advance after this command; the reading belongs to an earlier action',
      { baselineCounter: baseline, observedCounter: observed.counter, observed });
  }
  return {
    ok: true,
    code: 'legacy_counter_confirmed',
    message: 'The counter advanced across this start command',
    baselineCounter: baseline,
    observedCounter: observed.counter,
    observed,
  };
}

export function evaluateLegacyStop(command, signal) {
  const legacy = command.legacy;
  const observed = legacyObservation(signal);
  if (!command || command.profile !== 'legacy' || !legacy) {
    return verdict('legacy_profile_missing', 'Command is not on the legacy counter protocol');
  }
  if (!observed) {
    return verdict('legacy_evidence_missing', 'The controller has not reported a counter observation');
  }
  if (signal.status !== 'fresh') {
    return verdict(`controller_${signal.status}`, 'Controller evidence is not fresh', { observed });
  }
  if (command.generation !== signal.generation) {
    return verdict('controller_binding_changed', 'The controller binding changed after the command', { observed });
  }
  if (observed.mode !== 'idle') {
    return verdict('mode_not_idle', 'The controller is still running', { observed });
  }
  if (command.firstDeliveredAt !== null && observed.observedAt !== null &&
      observed.observedAt < command.firstDeliveredAt) {
    return verdict('evidence_before_delivery', 'The idle observation predates the first stop delivery', { observed });
  }
  return {
    ok: true,
    code: 'legacy_idle_confirmed',
    message: 'A post-delivery idle counter observation confirms the stop',
    baselineCounter: legacy.baselineCounter ?? null,
    observedCounter: observed.counter,
    observed,
  };
}

export function legacyDiagnostics(signals, command, sessionVerdict = null) {
  const controller = signals?.controller;
  const observed = legacyObservation(controller);
  return {
    profile: controller?.profile ?? 'modern',
    baselineCounter: command?.legacy?.baselineCounter ?? null,
    observedCounter: observed?.counter ?? null,
    observedMode: observed?.mode ?? null,
    observedProgram: observed?.program ?? null,
    counterReset: controller?.counterReset ?? null,
    verdict: sessionVerdict ? {
      code: sessionVerdict.code,
      message: sessionVerdict.message,
      at: sessionVerdict.at ?? null,
    } : null,
  };
}
