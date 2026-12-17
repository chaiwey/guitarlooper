import { formatDb } from '../audio/units.ts';
import type { Looper } from '../state/looper.ts';
import { LANE_SURFACE, trackColor, trackName } from '../viz/palette.ts';
import { WaveformLane } from '../viz/waveformLane.ts';

/**
 * One track row: control rail plus waveform.
 *
 * Owns its own DOM and its WaveformLane. State is pushed in via render(); the
 * lane never reads the looper directly, so there is one path for updates.
 */

export interface TrackLaneState {
  armed: boolean;
  /** The user's own mute. What the M button shows. */
  muted: boolean;
  /** Quiet because something else is soloed. Dims the waveform, not the button. */
  silencedBySolo: boolean;
  soloed: boolean;
  empty: boolean;
  recording: boolean;
}

export class TrackLane {
  readonly index: number;
  readonly root: HTMLElement;

  private readonly waveform: WaveformLane;
  private readonly armButton: HTMLButtonElement;
  private readonly muteButton: HTMLButtonElement;
  private readonly soloButton: HTMLButtonElement;
  private readonly clearButton: HTMLButtonElement;
  private readonly levelInput: HTMLInputElement;
  private readonly hint: HTMLElement;
  private lastQuiet = false;

  constructor(index: number, looper: Looper) {
    this.index = index;
    const color = trackColor(index);

    const root = document.createElement('div');
    root.className = 'lane';
    root.style.setProperty('--track', color);
    root.innerHTML = `
      <div class="lane-rail">
        <div class="lane-id">
          <span class="lane-chip" aria-hidden="true"></span>
          <span class="lane-name">${trackName(index)}</span>
          <output class="lane-db">+0.0</output>
        </div>
        <div class="lane-controls">
          <button class="chip-button arm" aria-pressed="false"
                  title="Arm track ${index + 1} (key ${index + 1})">REC</button>
          <button class="chip-button mute" aria-pressed="false"
                  title="Mute (M)">M</button>
          <button class="chip-button solo" aria-pressed="false"
                  title="Solo (S)">S</button>
          <button class="chip-button clear" title="Clear this track">CLR</button>
          <input class="lane-level" type="range" min="-40" max="6" step="0.5" value="0"
                 aria-label="Track ${index + 1} level" />
        </div>
      </div>
      <div class="lane-wave">
        <canvas></canvas>
        <p class="lane-hint"></p>
      </div>
    `;
    this.root = root;

    this.armButton = root.querySelector('.arm')!;
    this.muteButton = root.querySelector('.mute')!;
    this.soloButton = root.querySelector('.solo')!;
    this.clearButton = root.querySelector('.clear')!;
    this.levelInput = root.querySelector('.lane-level')!;
    this.hint = root.querySelector('.lane-hint')!;

    this.waveform = new WaveformLane(root.querySelector('canvas')!, {
      color,
      background: LANE_SURFACE,
    });

    this.armButton.addEventListener('click', () => looper.armTrack(index));
    this.muteButton.addEventListener('click', () =>
      looper.setMuted(index, this.muteButton.getAttribute('aria-pressed') !== 'true'),
    );
    this.soloButton.addEventListener('click', () => looper.toggleSolo(index));
    this.clearButton.addEventListener('click', () => {
      looper.clearTrack(index);
      this.setSamples(null);
    });

    const levelOutput = root.querySelector<HTMLOutputElement>('.lane-db')!;
    this.levelInput.addEventListener('input', () => {
      const db = Number(this.levelInput.value);
      levelOutput.textContent = formatDb(db);
      looper.setTrackLevelDb(index, db);
    });
  }

  setSamples(samples: Float32Array | null): void {
    this.waveform.setSamples(samples);
  }

  resize(): void {
    this.waveform.resize();
  }

  render(state: TrackLaneState): void {
    this.root.classList.toggle('is-armed', state.armed);
    this.root.classList.toggle('is-empty', state.empty);
    this.root.classList.toggle('is-recording', state.recording);
    const quiet = state.muted || state.silencedBySolo;
    this.root.classList.toggle('is-muted', state.muted);
    this.root.classList.toggle('is-silenced', quiet);
    this.root.classList.toggle('is-soloed', state.soloed);

    this.armButton.setAttribute('aria-pressed', String(state.armed));
    this.muteButton.setAttribute('aria-pressed', String(state.muted));
    this.soloButton.setAttribute('aria-pressed', String(state.soloed));
    this.clearButton.disabled = state.empty;

    // Repainting the cached envelope is not free, so only on real change.
    // The waveform dims whenever the track is inaudible, for either reason.
    if (quiet !== this.lastQuiet) {
      this.lastQuiet = quiet;
      this.waveform.setOptions({ muted: quiet });
    }

    // The empty state teaches the interface rather than saying "no audio".
    this.hint.textContent = state.recording
      ? 'recording…'
      : state.empty
        ? state.armed
          ? 'armed — press space'
          : `press ${this.index + 1} to arm`
        : '';
  }

  setTrimPreview(range: { start: number; end: number } | null): void {
    this.waveform.setTrimPreview(range);
  }

  drawFrame(position: number | null): void {
    this.waveform.drawFrame(position);
  }
}
