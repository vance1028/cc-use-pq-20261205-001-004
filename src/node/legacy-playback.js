import { conflict, digest, integer } from '../wire/values.js';
import { decodeCommand } from './playback.js';

function initialMedia(clock = 0) {
  return {
    mode: 'idle',
    program: null,
    counter: 0,
    runningUntil: null,
    ordinal: 0,
    lastCommand: null,
    lastTickAt: clock,
  };
}

// Advances local playback to `clock`. When a run reaches its local duration the
// player returns to idle. Some old firmware increments the shared switch
// counter at that natural end; the synthetic player models that firmware
// variant so the gateway must not treat such a bump as a command action.
function advanceMedia(media, clock, bumpOnNaturalEnd) {
  if (media.mode !== 'running' || clock < media.runningUntil) {
    return { expired: false, bumped: false };
  }
  media.mode = 'idle';
  media.runningUntil = null;
  let bumped = false;
  if (bumpOnNaturalEnd) {
    media.counter += 1;
    bumped = true;
  }
  return { expired: true, bumped };
}

function currentSnapshot(media) {
  return { mode: media.mode, program: media.program, counter: media.counter };
}

function enqueueObservation(tx, media, clock, snapshot = null) {
  const data = snapshot ?? currentSnapshot(media);
  const receipt = tx.enqueue('sample', clock, data);
  return { receipt, sample: data };
}

// Synthetic replica of a generation-one touring controller. It accepts serial
// commands with ordinal de-duplication, but cannot report command ids or
// acknowledgements: every action is observable only through the current
// program/mode and the per-boot switch counter.
export class LegacyPlayback {
  constructor(spool, { bumpOnNaturalEnd = true } = {}) {
    if (spool.role !== 'controller' || spool.profile !== 'legacy') {
      throw new TypeError('LegacyPlayback requires a legacy controller spool');
    }
    this.spool = spool;
    this.bumpOnNaturalEnd = bumpOnNaturalEnd === true;
  }

  watchdog(clock) {
    integer(clock, 'watchdog clock');
    return this.spool.write(tx => {
      const media = tx.state.media;
      const at = Math.max(clock, media.lastTickAt ?? 0);
      media.lastTickAt = at;
      const { expired, bumped } = advanceMedia(media, at, this.bumpOnNaturalEnd);
      let receipt = null;
      if (expired) {
        ({ receipt } = enqueueObservation(tx, media, at));
      }
      return {
        expired, bumped, at,
        mode: media.mode, program: media.program, counter: media.counter,
        runningUntil: media.runningUntil, receipt,
      };
    });
  }

  // Emits a status-query observation. An explicit snapshot lets a drill replay
  // a delayed/old cached query result (the "same program from an old action"
  // case) without changing the player's live media.
  observe(clock, snapshot = null) {
    integer(clock, 'observe clock');
    if (snapshot !== null) {
      integer(snapshot.counter, 'snapshot.counter', 0);
    }
    return this.spool.write(tx => {
      const media = tx.state.media;
      advanceMedia(media, Math.max(clock, media.lastTickAt ?? 0), this.bumpOnNaturalEnd);
      media.lastTickAt = Math.max(clock, media.lastTickAt ?? 0);
      return { status: 'observed', ...enqueueObservation(tx, media, clock, snapshot) };
    });
  }

  // Models an uncommanded power cycle of the old player: its counter clears
  // and the current program/mode state is lost. The gateway binding is still
  // the previous boot until the supervisor pairs a new boot identity.
  reboot(clock) {
    integer(clock, 'reboot clock');
    return this.spool.write(tx => {
      tx.state.media = initialMedia(clock);
      const media = tx.state.media;
      const observation = enqueueObservation(tx, media, clock);
      return { status: 'rebooted', ...observation, media: currentSnapshot(media) };
    });
  }

  apply(value, { observedAt, latestServerTime }) {
    const command = decodeCommand(value);
    integer(observedAt, 'observedAt');
    integer(latestServerTime, 'latestServerTime');
    return this.spool.write(tx => {
      if (command.generation !== tx.binding().generation) {
        return { status: 'wrong_generation' };
      }
      const media = tx.state.media;
      const advanced = advanceMedia(media, observedAt, this.bumpOnNaturalEnd);
      if (advanced.expired) {
        // Report the natural-end transition once (the counter bump, if this
        // firmware variant performs one, is part of this snapshot).
        enqueueObservation(tx, media, observedAt);
      }
      if (command.ordinal < media.ordinal) {
        return { status: 'superseded', ...currentSnapshot(media) };
      }
      if (command.ordinal === media.ordinal) {
        if (digest(command) !== media.lastCommand?.digest) {
          conflict('ordinal_conflict', 'A different instruction used the same command ordinal');
        }
        return { status: 'duplicate', result: media.lastCommand?.result ?? 'applied', ...currentSnapshot(media) };
      }
      const expiredCommand = latestServerTime >= command.expiresAt;
      const alreadyRunningOtherProgram = command.action === 'start' &&
        media.mode === 'running' && media.program !== command.program;
      const reason = expiredCommand ? 'Command validity elapsed'
        : alreadyRunningOtherProgram ? 'Playback is already running another program' : null;
      if (reason) {
        // The legacy firmware has no acknowledgement channel; a rejected serial
        // instruction leaves the media untouched and the gateway settles by
        // timeout/counter evidence.
        media.ordinal = command.ordinal;
        media.lastCommand = { digest: digest(command), result: 'rejected', reason };
        return { status: 'rejected', reason, ...currentSnapshot(media) };
      }
      let switched = false;
      if (command.action === 'start') {
        if (media.mode !== 'running') {
          media.mode = 'running';
          switched = true;
        }
        if (media.program !== command.program) {
          media.program = command.program;
          switched = true;
        }
        media.runningUntil = observedAt + command.durationMs;
      } else {
        if (media.mode !== 'idle') {
          media.mode = 'idle';
          switched = true;
        }
        media.runningUntil = null;
      }
      if (switched) {
        media.counter += 1;
      }
      media.ordinal = command.ordinal;
      media.lastCommand = { digest: digest(command), result: 'applied' };
      const observation = enqueueObservation(tx, media, observedAt);
      return {
        status: 'applied',
        switched,
        counter: media.counter,
        ...observation,
      };
    });
  }
}
