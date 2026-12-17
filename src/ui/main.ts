import './styles.css';
import { buildChirp, findCorrelationPeak } from '../audio/latency.ts';
import { dbToFraction, formatDb, gainToDb } from '../audio/units.ts';
import { Looper, TRACK_COUNT } from '../state/looper.ts';
import { bindSetup } from './setup.ts';
import { TrackLane } from './trackLane.ts';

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
    <section class="start-screen" id="start-screen">
      <div>
        <h2>guitarlooper</h2>
        <p>
          Six tracks, built-in mic, headphones. Put wired headphones on before
          you start — the mic and the speakers together make a feedback loop.
        </p>
        <button class="start-button" id="start">Enable microphone</button>
        <p class="error hidden" id="start-error"></p>
      </div>
    </section>

    <main class="hidden" id="main">
      <div class="transport">
        <h1 class="wordmark">guitarlooper</h1>
        <button class="rec-button" id="record" aria-label="Record (space)">
          <span class="rec-dot"></span>
        </button>
        <button class="t-button" id="play" disabled>Play</button>
        <button class="t-button" id="stop" disabled>Stop</button>
        <button class="t-button" id="clear" disabled>Clear all</button>
        <span class="transport-spacer"></span>
        <div class="transport-meta">
          <span id="meta-state">idle</span>
          <span id="meta-loop">no loop</span>
        </div>
        <div class="timer"><span id="timer">0.000</span><span class="unit">s</span></div>
      </div>

      <div class="lanes" id="lanes"></div>

      <div class="keys">
        <span><kbd>space</kbd>record / close</span>
        <span><kbd>1</kbd>–<kbd>6</kbd>arm track</span>
        <span><kbd>M</kbd>mute</span>
        <span><kbd>S</kbd>solo</span>
        <span><kbd>C</kbd>clear armed</span>
        <span><kbd>esc</kbd>stop</span>
      </div>

      <details class="setup" id="setup">
        <summary>Setup</summary>
        <div class="setup-body">
          <div class="setup-group">
            <h3>Input</h3>
            <div class="row">
              <label for="device">Device</label>
              <select id="device"></select>
            </div>
            <div class="row">
              <label for="trim">Trim</label>
              <input type="range" id="trim" min="-24" max="24" step="0.5" value="0" />
              <output id="trim-value">+0.0</output>
            </div>
            <div class="row">
              <label>Level</label>
              <div class="meter" id="meter"><div class="meter-rms" id="meter-rms"></div></div>
              <output id="peak-value">-inf</output>
            </div>
            <p class="note hidden" id="rate-note"></p>
          </div>

          <div class="setup-group">
            <h3>Noise gate</h3>
            <div class="row">
              <label for="gate-threshold">Threshold</label>
              <input type="range" id="gate-threshold" min="-80" max="-10" step="1" value="-42" />
              <output id="gate-threshold-value">-42.0</output>
            </div>
            <div class="row">
              <label for="gate-enabled">Gate</label>
              <button class="t-button" id="gate-enabled" aria-pressed="true">On</button>
              <span class="pill" id="gate-state">closed</span>
            </div>
            <p class="note">
              The browser's own noise suppression is off on purpose — it eats
              string detail and reverb tails. Set this just above your room noise:
              every stacked layer adds another copy of the room.
            </p>
          </div>

          <div class="setup-group">
            <h3>Latency</h3>
            <div class="row">
              <label for="offset">Compensation</label>
              <input type="range" id="offset" min="0" max="250" step="1" value="0" />
              <output id="offset-value">0 ms</output>
            </div>
            <div class="row">
              <label>Calibrate</label>
              <button class="t-button" id="calibrate">Speakers</button>
              <button class="t-button" id="calibrate-tap">Tap</button>
            </div>
            <div class="row">
              <label>Result</label>
              <span class="pill" id="calibrate-state">not measured</span>
            </div>
            <p class="note" id="calibrate-note">
              <b>Speakers</b> is the accurate one — headphones off, quiet room,
              four seconds. It refuses to run if the mic cannot hear the output,
              so it will not hand you a wrong number. <b>Tap</b> works with
              headphones on but folds in your own timing.
            </p>
          </div>

          <div class="setup-group">
            <h3>Monitoring</h3>
            <div class="row">
              <label for="monitor-enabled">Hear input</label>
              <button class="t-button" id="monitor-enabled" aria-pressed="false">Off</button>
            </div>
            <div class="row">
              <label for="monitor-gain">Monitor</label>
              <input type="range" id="monitor-gain" min="-40" max="6" step="0.5" value="-6" />
              <output id="monitor-gain-value">-6.0</output>
            </div>
            <div class="row">
              <label for="master-gain">Master</label>
              <input type="range" id="master-gain" min="-24" max="6" step="0.5" value="0" />
              <output id="master-gain-value">+0.0</output>
            </div>
            <p class="note" id="latency-note"></p>
          </div>
        </div>
      </details>
    </main>
  </div>
`;

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const lanes: TrackLane[] = [];
let rafHandle = 0;

if (import.meta.env.DEV) {
  // Verification harness: lets tests drive real internals rather than a
  // reimplementation of them.
  (window as unknown as Record<string, unknown>).__dev = {
    looper,
    engine,
    lanes,
    buildChirp,
    findCorrelationPeak,
  };
}

/* ------------------------------------------------------------------ boot */

el<HTMLButtonElement>('start').addEventListener('click', async () => {
  const button = el<HTMLButtonElement>('start');
  const error = el<HTMLParagraphElement>('start-error');
  button.disabled = true;
  button.textContent = 'Starting…';
  error.classList.add('hidden');

  try {
    await looper.start();
    el('start-screen').classList.add('hidden');
    el('main').classList.remove('hidden');
    buildLanes();
    bindTransport();
    bindSetup(looper);
    looper.onChange(render);
    render();
    tick();
  } catch (cause) {
    button.disabled = false;
    button.textContent = 'Enable microphone';
    error.textContent =
      cause instanceof Error ? cause.message : 'Could not start audio.';
    error.classList.remove('hidden');
  }
});

function buildLanes(): void {
  const container = el('lanes');
  for (let index = 0; index < TRACK_COUNT; index++) {
    const lane = new TrackLane(index, looper);
    lanes.push(lane);
    container.append(lane.root);
  }
  // Canvases size from layout, so measure after they are in the document.
  requestAnimationFrame(() => {
    for (const lane of lanes) lane.resize();
  });
  window.addEventListener('resize', () => {
    for (const lane of lanes) {
      lane.resize();
      lane.setSamples(looper.samplesForTrack(lane.index));
    }
  });
}

/* ------------------------------------------------------------- transport */

function bindTransport(): void {
  el('record').addEventListener('click', () => looper.toggleRecord());
  el('play').addEventListener('click', () => looper.play());
  el('stop').addEventListener('click', () => looper.stop());
  el('clear').addEventListener('click', () => {
    looper.clearAll();
    for (const lane of lanes) lane.setSamples(null);
  });

  document.addEventListener('keydown', (event) => {
    const target = event.target;
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLSelectElement ||
      (target instanceof HTMLElement && target.isContentEditable)
    ) {
      return;
    }

    const armed = looper.snapshot().armedTrack;
    switch (event.code) {
      case 'Space':
        event.preventDefault();
        looper.toggleRecord();
        break;
      case 'Escape':
        looper.stop();
        break;
      case 'KeyM':
        looper.setMuted(armed, !looper.snapshot().tracks[armed]!.muted);
        break;
      case 'KeyS':
        looper.toggleSolo(armed);
        break;
      case 'KeyC':
        looper.clearTrack(armed);
        lanes[armed]?.setSamples(null);
        break;
      default: {
        const digit = Number(event.key);
        if (Number.isInteger(digit) && digit >= 1 && digit <= TRACK_COUNT) {
          looper.armTrack(digit - 1);
        }
      }
    }
  });
}

/** Push looper state into the DOM. Called on change, not per frame. */
function render(): void {
  const snapshot = looper.snapshot();
  const recording =
    snapshot.state === 'recording-master' || snapshot.state === 'recording-track';

  el('record').classList.toggle('is-recording', recording);
  el<HTMLButtonElement>('play').disabled = !looper.hasLoop || snapshot.state === 'playing';
  el<HTMLButtonElement>('stop').disabled = snapshot.state !== 'playing';
  el<HTMLButtonElement>('clear').disabled = !looper.hasLoop;

  el('meta-state').textContent = recording ? 'recording' : snapshot.state;
  el('meta-loop').textContent = looper.hasLoop
    ? `${looper.loopDuration.toFixed(3)} s loop`
    : 'no loop';

  for (const lane of lanes) {
    const track = snapshot.tracks[lane.index]!;
    lane.render({
      armed: snapshot.armedTrack === lane.index,
      muted: track.muted,
      soloed: track.soloed,
      empty: track.empty,
      recording: recording && snapshot.armedTrack === lane.index,
    });
    // Samples only change when a take closes; cheap identity check.
    const samples = looper.samplesForTrack(lane.index);
    if (samples !== laneSamples[lane.index]) {
      laneSamples[lane.index] = samples;
      lane.setSamples(samples);
    }
  }
}

const laneSamples: (Float32Array | null)[] = Array.from(
  { length: TRACK_COUNT },
  () => null,
);

/** Per-frame work: the playhead and the meters. Nothing else. */
function tick(): void {
  const playing = looper.transportState === 'playing' && looper.hasLoop;
  const phase = playing ? looper.playheadSeconds() : 0;
  const position = playing && looper.loopDuration > 0 ? phase / looper.loopDuration : null;

  for (const lane of lanes) lane.drawFrame(position);
  el('timer').textContent = phase.toFixed(3);

  const { peak, rms } = engine.readLevel();
  const meter = el('meter');
  el('meter-rms').style.width = `${dbToFraction(gainToDb(rms)) * 100}%`;
  el('peak-value').textContent = formatDb(gainToDb(peak));
  meter.classList.toggle('is-clipping', peak >= 0.99);

  rafHandle = requestAnimationFrame(tick);
}

window.addEventListener('beforeunload', () => cancelAnimationFrame(rafHandle));
