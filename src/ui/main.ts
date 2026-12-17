import './styles.css';
import { dbToFraction, formatDb, gainToDb } from '../audio/units.ts';
import {
  buildChirp,
  findCorrelationPeak,
  loadStoredOffsetMs,
  measureLoopbackLatency,
  measureTapLatency,
  storeOffsetMs,
} from '../audio/latency.ts';
import { Looper } from '../state/looper.ts';
import { WaveformLane } from '../viz/waveformLane.ts';

/**
 * Phase 1 -- record a master loop and play it back.
 *
 * The visual design lands in Phase 4; this screen exists to prove the audio
 * path is correct. The drift readout is the real instrument here: if phase
 * error grows over a long run, the scheduling is wrong and nothing stacked on
 * top of it will stay in time.
 */

const looper = new Looper();
const engine = looper.engine;

if (import.meta.env.DEV) {
  // Verification harness: lets the latency null test drive real internals
  // rather than a reimplementation of them.
  (window as unknown as Record<string, unknown>).__dev = {
    looper,
    engine,
    buildChirp,
    findCorrelationPeak,
  };
}

const app = document.querySelector<HTMLDivElement>('#app')!;
app.innerHTML = `
  <div class="app">
    <h1 class="wordmark">guitarlooper</h1>
    <p class="tagline">Phase 2 — latency calibration</p>

    <div class="panel" id="start-panel">
      <h2>Audio</h2>
      <div class="row">
        <label for="start">Microphone</label>
        <button id="start" class="primary">Enable microphone</button>
      </div>
      <div class="notice info">
        Wear <b>wired</b> headphones before enabling monitoring — the built-in mic
        plus speakers makes a feedback loop. Bluetooth adds 100–200&nbsp;ms of
        latency and will not work for looping.
      </div>
    </div>

    <div class="panel hidden" id="transport-panel">
      <h2>Transport</h2>
      <div class="transport">
        <button id="record" class="rec-button" aria-label="Record">
          <span class="rec-dot"></span>
        </button>
        <button id="play" disabled>Play</button>
        <button id="stop" disabled>Stop</button>
        <button id="clear" disabled>Clear</button>
        <div class="transport-readout">
          <span id="transport-state">idle</span>
          <span class="timer" id="loop-timer">0.000s</span>
        </div>
      </div>
      <canvas id="wave" class="wave"></canvas>
      <div class="status">
        <span><b>Loop</b> <span id="stat-loop">—</span></span>
        <span><b>Cycles</b> <span id="stat-cycles">0</span></span>
        <span><b>Phase drift</b> <span id="stat-drift">—</span></span>
      </div>
      <div class="notice info">
        Press record, play a phrase, press record again to close the loop. Drift
        is measured against the audio clock across every cycle — it should stay
        flat, not grow.
      </div>
    </div>

    <div class="panel hidden" id="latency-panel">
      <h2>Latency</h2>
      <div class="row">
        <label for="offset">Compensation</label>
        <input type="range" id="offset" min="0" max="250" step="1" value="0" />
        <output id="offset-value">0 ms</output>
      </div>
      <div class="row">
        <label>Calibrate</label>
        <button id="calibrate">Speakers (accurate)</button>
        <button id="calibrate-tap">Tap along (headphones)</button>
        <span class="pill" id="calibrate-state">not measured</span>
      </div>
      <div class="status">
        <span><b>Measured</b> <span id="stat-rt">—</span></span>
        <span><b>Spread</b> <span id="stat-spread">—</span></span>
        <span><b>Confidence</b> <span id="stat-conf">—</span></span>
      </div>
      <div class="notice warn">
        <b>Speakers</b> is the accurate one: take your headphones off, keep the
        room quiet, and it plays five chirps and listens for them on the mic.
        About four seconds. It refuses to run if it cannot hear the output, so
        it will not hand you a wrong number.
        <br /><br />
        <b>Tap along</b> works with headphones on: tap the desk on each of eight
        clicks. It folds in your own timing bias, so prefer speakers when you can.
      </div>
      <div class="notice info">
        Recorded audio always arrives late. Uncorrected, each stacked part lands
        further behind the beat and it sounds like your playing is off rather
        than the app. The measured value is saved, so this is a one-time step
        unless you change audio hardware.
      </div>
    </div>

    <div class="panel hidden" id="input-panel">
      <h2>Input</h2>
      <div class="row">
        <label for="device">Device</label>
        <select id="device"></select>
      </div>
      <div class="row">
        <label for="trim">Input trim</label>
        <input type="range" id="trim" min="-24" max="24" step="0.5" value="0" />
        <output id="trim-value">+0.0 dB</output>
      </div>
      <div class="row">
        <label>Level (post-gate)</label>
        <div class="meter" id="meter">
          <div class="meter-rms" id="meter-rms"></div>
          <div class="meter-peak" id="meter-peak"></div>
        </div>
        <output id="peak-value">-inf</output>
      </div>
      <div class="notice warn hidden" id="rate-warning"></div>
    </div>

    <div class="panel hidden" id="gate-panel">
      <h2>Noise gate</h2>
      <div class="row">
        <label for="gate-enabled">Gate</label>
        <button id="gate-enabled" aria-pressed="true">On</button>
        <span class="pill" id="gate-state">closed</span>
      </div>
      <div class="row">
        <label for="gate-threshold">Threshold</label>
        <input type="range" id="gate-threshold" min="-80" max="-10" step="1" value="-42" />
        <output id="gate-threshold-value">-42.0 dB</output>
      </div>
      <div class="notice info">
        The browser's own noise suppression is disabled on purpose — it eats string
        detail and reverb tails. This gate replaces it. Set the threshold just above
        your room noise: every stacked layer adds another copy of the room.
      </div>
    </div>

    <div class="panel hidden" id="monitor-panel">
      <h2>Monitoring</h2>
      <div class="row">
        <label for="monitor-enabled">Hear input</label>
        <button id="monitor-enabled" aria-pressed="false">Off</button>
      </div>
      <div class="row">
        <label for="monitor-gain">Monitor level</label>
        <input type="range" id="monitor-gain" min="-40" max="6" step="0.5" value="-6" />
        <output id="monitor-gain-value">-6.0 dB</output>
      </div>
      <div class="status">
        <span><b>Context</b> <span id="stat-rate">—</span></span>
        <span><b>Base latency</b> <span id="stat-base">—</span></span>
        <span><b>Output latency</b> <span id="stat-output">—</span></span>
      </div>
    </div>
  </div>
`;

const el = <T extends HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

const startButton = el<HTMLButtonElement>('start');
const startPanel = el<HTMLDivElement>('start-panel');
const inputPanel = el<HTMLDivElement>('input-panel');
const transportPanel = el<HTMLDivElement>('transport-panel');
const latencyPanel = el<HTMLDivElement>('latency-panel');
const gatePanel = el<HTMLDivElement>('gate-panel');
const monitorPanel = el<HTMLDivElement>('monitor-panel');
const deviceSelect = el<HTMLSelectElement>('device');
const rateWarning = el<HTMLDivElement>('rate-warning');

const meter = el<HTMLDivElement>('meter');
const meterRms = el<HTMLDivElement>('meter-rms');
const meterPeak = el<HTMLDivElement>('meter-peak');
const peakValue = el<HTMLOutputElement>('peak-value');
const gateState = el<HTMLSpanElement>('gate-state');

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
  labels: [onLabel: string, offLabel: string],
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

async function refreshDevices(): Promise<void> {
  const devices = await engine.listInputDevices();
  deviceSelect.innerHTML = '';
  for (const device of devices) {
    const option = document.createElement('option');
    option.value = device.deviceId;
    option.textContent = device.label;
    option.selected = device.deviceId === engine.deviceId;
    deviceSelect.append(option);
  }
}

function updateRateWarning(): void {
  const contextRate = engine.sampleRate;
  const inputRate = engine.inputSampleRate;
  if (inputRate !== null && inputRate !== contextRate) {
    rateWarning.textContent =
      `This input runs at ${inputRate} Hz but the audio context is at ${contextRate} Hz, ` +
      `so the browser is resampling. Harmless, but it is a quality loss — the context rate ` +
      `follows your output device, so matching the two means matching input and output hardware.`;
    rateWarning.classList.remove('hidden');
  } else {
    rateWarning.classList.add('hidden');
  }
}

function updateStats(): void {
  const ctx = engine.ctx;
  if (!ctx) return;
  el('stat-rate').textContent = `${ctx.sampleRate} Hz`;
  el('stat-base').textContent = `${(ctx.baseLatency * 1000).toFixed(1)} ms`;
  const outputLatency = (ctx as AudioContext & { outputLatency?: number }).outputLatency;
  el('stat-output').textContent =
    typeof outputLatency === 'number' ? `${(outputLatency * 1000).toFixed(1)} ms` : 'n/a';
}

let meterRaf = 0;
function runMeter(): void {
  const { peak, rms } = engine.readLevel();
  const peakDb = gainToDb(peak);
  meterRms.style.width = `${dbToFraction(gainToDb(rms)) * 100}%`;
  meterPeak.style.left = `${dbToFraction(peakDb) * 100}%`;
  peakValue.textContent = formatDb(peakDb);
  meter.classList.toggle('clipping', peak >= 0.99);
  meterRaf = requestAnimationFrame(runMeter);
}

startButton.addEventListener('click', async () => {
  startButton.disabled = true;
  startButton.textContent = 'Starting…';
  try {
    await looper.start();
    await refreshDevices();
    updateRateWarning();
    updateStats();

    startPanel.classList.add('hidden');
    for (const panel of [
      transportPanel, latencyPanel, inputPanel, gatePanel, monitorPanel,
    ]) {
      panel.classList.remove('hidden');
    }

    bindSlider('trim', (v) => `${formatDb(v)} dB`, (v) => engine.setTrimDb(v));
    bindSlider(
      'gate-threshold',
      (v) => `${formatDb(v)} dB`,
      (v) => engine.setGateThresholdDb(v),
    );
    bindSlider(
      'monitor-gain',
      (v) => `${formatDb(v)} dB`,
      (v) => engine.setMonitorDb(v),
    );
    bindToggle('gate-enabled', true, ['On', 'Off'], (v) => engine.setGateEnabled(v));
    bindToggle('monitor-enabled', false, ['On', 'Off'], (v) =>
      engine.setMonitorEnabled(v),
    );

    engine.onStatus((status) => {
      gateState.classList.toggle('open', status.gateOpen);
      gateState.textContent = status.gateOpen ? 'open' : 'closed';
    });

    setupTransport();
    setupLatency();
    runMeter();
  } catch (error) {
    startButton.disabled = false;
    startButton.textContent = 'Enable microphone';
    const message = error instanceof Error ? error.message : String(error);
    const notice = document.createElement('div');
    notice.className = 'notice warn';
    notice.textContent = `Could not start audio: ${message}`;
    startPanel.append(notice);
  }
});

deviceSelect.addEventListener('change', async () => {
  await engine.setInputDevice(deviceSelect.value);
  updateRateWarning();
});

navigator.mediaDevices?.addEventListener('devicechange', () => {
  if (engine.isRunning) void refreshDevices();
});

window.addEventListener('beforeunload', () => {
  cancelAnimationFrame(meterRaf);
});

/* ---------------------------------------------------------------- transport */

let wave: WaveformLane | null = null;
let transportRaf = 0;

/** Wrap-rate measurement. Cycles are detected by the phase resetting, and the
 *  average measured period is compared against the nominal loop length -- a
 *  growing error would mean the loop is being rescheduled rather than looped. */
const drift = { lastPhase: 0, firstWrapTime: 0, wraps: 0, errorMs: 0 };

function resetDrift(): void {
  drift.lastPhase = 0;
  drift.firstWrapTime = 0;
  drift.wraps = 0;
  drift.errorMs = 0;
}

function setupTransport(): void {
  const canvas = el<HTMLCanvasElement>('wave');
  wave = new WaveformLane(canvas, {
    color: '#4cc9f0',
    background: getComputedStyle(document.body).getPropertyValue('--lane').trim() || '#13161c',
  });
  window.addEventListener('resize', () => wave?.resize());

  const recordButton = el<HTMLButtonElement>('record');
  const playButton = el<HTMLButtonElement>('play');
  const stopButton = el<HTMLButtonElement>('stop');
  const clearButton = el<HTMLButtonElement>('clear');

  recordButton.addEventListener('click', () => {
    looper.toggleRecord();
    if (looper.transportState === 'playing') {
      wave?.setSamples(looper.samplesForTrack(0));
      resetDrift();
    }
  });
  playButton.addEventListener('click', () => {
    resetDrift();
    looper.play();
  });
  stopButton.addEventListener('click', () => looper.stop());
  clearButton.addEventListener('click', () => {
    looper.clearAll();
    wave?.setSamples(null);
    resetDrift();
  });

  document.addEventListener('keydown', (event) => {
    if (event.target instanceof HTMLInputElement) return;
    if (event.code === 'Space') {
      event.preventDefault();
      recordButton.click();
    } else if (event.code === 'Escape') {
      looper.stop();
    }
  });

  looper.onChange(renderTransport);
  renderTransport();
  runTransport();
}

function renderTransport(): void {
  const snapshot = looper.snapshot();
  el('transport-state').textContent = snapshot.state;
  el<HTMLButtonElement>('play').disabled = !looper.hasLoop || snapshot.state === 'playing';
  el<HTMLButtonElement>('stop').disabled = snapshot.state !== 'playing';
  el<HTMLButtonElement>('clear').disabled = !looper.hasLoop;
  el('record').classList.toggle(
    'recording',
    snapshot.state === 'recording-master' || snapshot.state === 'recording-track',
  );
  el('stat-loop').textContent = looper.hasLoop
    ? `${looper.loopDuration.toFixed(3)} s (${snapshot.loopFrames} frames)`
    : '—';
}

function runTransport(): void {
  const ctx = engine.ctx;
  const state = looper.transportState;

  if (ctx && looper.hasLoop && state === 'playing') {
    const phase = looper.playheadSeconds();
    const duration = looper.loopDuration;

    if (phase < drift.lastPhase) {
      drift.wraps++;
      if (drift.wraps === 1) drift.firstWrapTime = ctx.currentTime - phase;
      else {
        const measured =
          (ctx.currentTime - phase - drift.firstWrapTime) / (drift.wraps - 1);
        drift.errorMs = (measured - duration) * 1000;
      }
    }
    drift.lastPhase = phase;

    el('loop-timer').textContent = `${phase.toFixed(3)}s`;
    el('stat-cycles').textContent = String(drift.wraps);
    el('stat-drift').textContent =
      drift.wraps > 1 ? `${drift.errorMs >= 0 ? '+' : ''}${drift.errorMs.toFixed(4)} ms/cycle` : '—';
    wave?.drawFrame(duration > 0 ? phase / duration : null);
  } else if (state === 'recording-master' || state === 'recording-track') {
    el('loop-timer').textContent = 'recording';
    wave?.drawFrame(null);
  } else {
    wave?.drawFrame(null);
  }

  transportRaf = requestAnimationFrame(runTransport);
}

window.addEventListener('beforeunload', () => cancelAnimationFrame(transportRaf));

/* ---------------------------------------------------------------- latency */

function setupLatency(): void {
  const slider = el<HTMLInputElement>('offset');
  const readout = el<HTMLOutputElement>('offset-value');
  const button = el<HTMLButtonElement>('calibrate');
  const state = el<HTMLSpanElement>('calibrate-state');

  const applyOffset = (ms: number, persist: boolean) => {
    slider.value = String(ms);
    readout.textContent = `${ms.toFixed(0)} ms`;
    looper.setLatencyOffsetMs(ms);
    if (persist) storeOffsetMs(ms);
  };

  const stored = loadStoredOffsetMs();
  applyOffset(stored ?? 0, false);
  if (stored !== null) {
    state.textContent = 'restored';
    state.classList.add('open');
  }

  slider.addEventListener('input', () => {
    applyOffset(Number(slider.value), true);
    state.textContent = 'manual';
    state.classList.remove('open');
  });

  const tapButton = el<HTMLButtonElement>('calibrate-tap');

  const runCalibration = async (
    method: typeof measureLoopbackLatency | typeof measureTapLatency,
    label: string,
  ) => {
    const recorder = looper.recorder;
    if (!recorder) return;

    button.disabled = true;
    tapButton.disabled = true;
    state.classList.remove('open');
    try {
      const result = await method(engine, recorder, {
        onProgress: (done, total) => {
          state.textContent = `${label} ${done}/${total}`;
        },
      });

      const spread =
        result.measurementsMs.length > 1
          ? Math.max(...result.measurementsMs) - Math.min(...result.measurementsMs)
          : 0;

      el('stat-rt').textContent = `${result.roundTripMs.toFixed(1)} ms`;
      el('stat-spread').textContent = `${spread.toFixed(1)} ms`;
      el('stat-conf').textContent = result.confidence.toFixed(2);

      // A weak or scattered result means it never really heard the chirps.
      if (result.confidence < 0.3 || result.measurementsMs.length < 3) {
        state.textContent = 'failed — check speakers';
      } else if (spread > 15) {
        state.textContent = 'noisy — retry';
      } else {
        applyOffset(Math.round(result.roundTripMs), true);
        state.textContent = 'calibrated';
        state.classList.add('open');
      }
    } catch (error) {
      state.textContent = error instanceof Error ? error.message : 'failed';
    } finally {
      button.disabled = false;
      tapButton.disabled = false;
    }
  };

  button.addEventListener('click', () =>
    runCalibration(measureLoopbackLatency, 'measuring'),
  );
  tapButton.addEventListener('click', () =>
    runCalibration(measureTapLatency, 'tap'),
  );
}
