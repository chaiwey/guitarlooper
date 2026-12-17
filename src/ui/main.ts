import './styles.css';
import { AudioEngine } from '../audio/engine.ts';
import { dbToFraction, formatDb, gainToDb } from '../audio/units.ts';

/**
 * Phase 0 -- the signal chain only. No looping yet.
 *
 * The point of this screen is to prove audio flows and let you set mic distance
 * and trim before any loop logic exists. If the meter doesn't move here, nothing
 * built on top of it can work.
 */

const engine = new AudioEngine();

const app = document.querySelector<HTMLDivElement>('#app')!;
app.innerHTML = `
  <div class="app">
    <h1 class="wordmark">guitarlooper</h1>
    <p class="tagline">Phase 0 — input signal chain</p>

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
    await engine.start();
    await refreshDevices();
    updateRateWarning();
    updateStats();

    startPanel.classList.add('hidden');
    for (const panel of [inputPanel, gatePanel, monitorPanel]) {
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
