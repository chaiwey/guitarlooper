import {
  loadStoredOffsetMs,
  measureLoopbackLatency,
  measureTapLatency,
  storeOffsetMs,
} from '../audio/latency.ts';
import { formatDb } from '../audio/units.ts';
import type { Looper } from '../state/looper.ts';

/** The Setup panel: input, gate, latency, monitoring. Set once, then collapsed. */

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

function bindSlider(
  id: string,
  format: (value: number) => string,
  onChange: (value: number) => void,
): void {
  const slider = el<HTMLInputElement>(id);
  const readout = el<HTMLOutputElement>(`${id}-value`);
  const apply = () => {
    const value = Number(slider.value);
    readout.textContent = format(value);
    onChange(value);
  };
  slider.addEventListener('input', apply);
  apply();
}

function bindToggle(
  id: string,
  initial: boolean,
  labels: [on: string, off: string],
  onChange: (enabled: boolean) => void,
): void {
  const button = el<HTMLButtonElement>(id);
  let enabled = initial;
  const apply = () => {
    button.setAttribute('aria-pressed', String(enabled));
    button.textContent = enabled ? labels[0] : labels[1];
    onChange(enabled);
  };
  button.addEventListener('click', () => {
    enabled = !enabled;
    apply();
  });
  apply();
}

export function bindSetup(looper: Looper): void {
  const engine = looper.engine;

  /* ---- input ---- */
  const deviceSelect = el<HTMLSelectElement>('device');

  const refreshDevices = async () => {
    const devices = await engine.listInputDevices();
    deviceSelect.innerHTML = '';
    for (const device of devices) {
      const option = document.createElement('option');
      option.value = device.deviceId;
      option.textContent = device.label;
      option.selected = device.deviceId === engine.deviceId;
      deviceSelect.append(option);
    }
  };

  const updateRateNote = () => {
    const note = el<HTMLParagraphElement>('rate-note');
    const contextRate = engine.sampleRate;
    const inputRate = engine.inputSampleRate;
    if (inputRate !== null && inputRate !== contextRate) {
      note.textContent =
        `This input runs at ${inputRate} Hz but the context is at ${contextRate} Hz, ` +
        `so the browser is resampling. Harmless, but a quality loss.`;
      note.classList.remove('hidden');
    } else {
      note.classList.add('hidden');
    }
  };

  void refreshDevices().then(updateRateNote);
  deviceSelect.addEventListener('change', async () => {
    await engine.setInputDevice(deviceSelect.value);
    updateRateNote();
  });
  navigator.mediaDevices?.addEventListener('devicechange', () => {
    void refreshDevices();
  });

  bindSlider('trim', (v) => formatDb(v), (v) => engine.setTrimDb(v));

  /* ---- gate ---- */
  bindSlider('gate-threshold', (v) => formatDb(v), (v) => engine.setGateThresholdDb(v));
  bindToggle('gate-enabled', true, ['On', 'Off'], (v) => engine.setGateEnabled(v));

  const gateState = el('gate-state');
  engine.onStatus((status) => {
    gateState.classList.toggle('is-on', status.gateOpen);
    gateState.textContent = status.gateOpen ? 'open' : 'closed';
  });

  /* ---- monitoring ---- */
  bindToggle('monitor-enabled', false, ['On', 'Off'], (v) => engine.setMonitorEnabled(v));
  bindSlider('monitor-gain', (v) => formatDb(v), (v) => engine.setMonitorDb(v));
  bindSlider('master-gain', (v) => formatDb(v), (v) => engine.setMasterDb(v));

  const ctx = engine.ctx;
  if (ctx) {
    const outputLatency =
      (ctx as AudioContext & { outputLatency?: number }).outputLatency ?? null;
    el('latency-note').textContent =
      `Context ${ctx.sampleRate} Hz · base ${(ctx.baseLatency * 1000).toFixed(1)} ms` +
      (outputLatency !== null ? ` · output ${(outputLatency * 1000).toFixed(1)} ms` : '');
  }

  /* ---- latency calibration ---- */
  const offsetSlider = el<HTMLInputElement>('offset');
  const offsetReadout = el<HTMLOutputElement>('offset-value');
  const calibrateButton = el<HTMLButtonElement>('calibrate');
  const tapButton = el<HTMLButtonElement>('calibrate-tap');
  const resultPill = el('calibrate-state');
  const calibrateNote = el('calibrate-note');
  const defaultNote = calibrateNote.innerHTML;

  const applyOffset = (ms: number, persist: boolean) => {
    offsetSlider.value = String(ms);
    offsetReadout.textContent = `${ms.toFixed(0)} ms`;
    looper.setLatencyOffsetMs(ms);
    if (persist) storeOffsetMs(ms);
  };

  const stored = loadStoredOffsetMs();
  applyOffset(stored ?? 0, false);
  if (stored !== null) {
    resultPill.textContent = `${stored} ms restored`;
    resultPill.classList.add('is-on');
  }

  offsetSlider.addEventListener('input', () => {
    applyOffset(Number(offsetSlider.value), true);
    resultPill.textContent = 'manual';
    resultPill.classList.remove('is-on');
  });

  const runCalibration = async (
    method: typeof measureLoopbackLatency | typeof measureTapLatency,
    label: string,
  ) => {
    const recorder = looper.recorder;
    if (!recorder) return;

    calibrateButton.disabled = true;
    tapButton.disabled = true;
    resultPill.classList.remove('is-on');
    calibrateNote.textContent =
      label === 'tap'
        ? 'Tap the desk firmly on each click.'
        : 'Measuring — keep the room quiet.';

    try {
      const result = await method(engine, recorder, {
        onProgress: (done, total) => {
          resultPill.textContent = `${label} ${done}/${total}`;
        },
      });

      const spread =
        result.measurementsMs.length > 1
          ? Math.max(...result.measurementsMs) - Math.min(...result.measurementsMs)
          : 0;

      // A weak or scattered result means it never really heard anything.
      // Refusing beats handing over a confident-looking wrong number.
      if (result.confidence < 0.3 || result.measurementsMs.length < 3) {
        resultPill.textContent = 'failed';
        calibrateNote.textContent =
          `Could not hear it clearly (confidence ${result.confidence.toFixed(2)}). ` +
          `Nothing was changed.`;
      } else if (spread > 15) {
        resultPill.textContent = 'too noisy';
        calibrateNote.textContent =
          `Measurements varied by ${spread.toFixed(0)} ms, so this was not trusted. ` +
          `Nothing was changed. Try again somewhere quieter.`;
      } else {
        applyOffset(Math.round(result.roundTripMs), true);
        resultPill.textContent = `${result.roundTripMs.toFixed(0)} ms`;
        resultPill.classList.add('is-on');
        calibrateNote.textContent =
          `Round trip ${result.roundTripMs.toFixed(1)} ms over ` +
          `${result.measurementsMs.length} readings, spread ${spread.toFixed(1)} ms. Saved.`;
      }
    } catch (cause) {
      resultPill.textContent = 'failed';
      calibrateNote.textContent =
        cause instanceof Error ? cause.message : 'Calibration failed.';
    } finally {
      calibrateButton.disabled = false;
      tapButton.disabled = false;
      window.setTimeout(() => {
        if (!calibrateButton.disabled) calibrateNote.innerHTML = defaultNote;
      }, 12000);
    }
  };

  calibrateButton.addEventListener('click', () =>
    runCalibration(measureLoopbackLatency, 'measuring'),
  );
  tapButton.addEventListener('click', () => runCalibration(measureTapLatency, 'tap'));
}
