import { bufferPeak, downloadBlob, encodeMp3, renderMix } from '../audio/mixdown.ts';
import { gainToDb } from '../audio/units.ts';
import type { Looper } from '../state/looper.ts';
import { TRACK_COUNT } from '../state/looper.ts';
import { LANE_SURFACE, VOCAL_COLOR } from '../viz/palette.ts';
import { WaveformLane } from '../viz/waveformLane.ts';

/**
 * Sing over the finished loop, hear it back, keep it or bin it.
 *
 * Playback and export share one render, so what you audition is exactly the
 * file you download -- not a separate live mix that might differ.
 */

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

export function bindVocal(looper: Looper): void {
  const engine = looper.engine;
  const section = el<HTMLElement>('vocal');
  const recordButton = el<HTMLButtonElement>('vocal-record');
  const playButton = el<HTMLButtonElement>('vocal-play');
  const exportButton = el<HTMLButtonElement>('vocal-export');
  const discardButton = el<HTMLButtonElement>('vocal-discard');
  const status = el<HTMLSpanElement>('vocal-status');
  const canvas = el<HTMLCanvasElement>('vocal-wave');

  const waveform = new WaveformLane(canvas, {
    color: VOCAL_COLOR,
    background: LANE_SURFACE,
  });

  let mix: AudioBuffer | null = null;
  let mixSignature = '';
  let playing: AudioBufferSourceNode | null = null;
  let busy = false;

  /**
   * Everything the render depends on.
   *
   * Without this the cached mix goes stale: change a track level, mute
   * something, or trim the loop after auditioning, and both playback and the
   * exported MP3 would still be the old render.
   */
  const signature = (): string => {
    const snapshot = looper.snapshot();
    const parts = [
      snapshot.loopFrames,
      looper.trim.startSec.toFixed(4),
      looper.vocal.levelDb,
      looper.vocal.samples?.length ?? 0,
    ];
    for (let i = 0; i < TRACK_COUNT; i++) {
      const track = snapshot.tracks[i]!;
      parts.push(`${i}:${track.empty ? 'x' : 'o'}:${track.muted ? 'm' : '.'}:${looper.trackLevelDb(i)}`);
    }
    return parts.join('|');
  };

  const setStatus = (text: string) => {
    status.textContent = text;
  };

  /** Render once, then reuse it for both audition and export. */
  const ensureMix = async (): Promise<AudioBuffer | null> => {
    const current = signature();
    if (mix && current === mixSignature) return mix;
    const vocal = looper.vocal.samples;
    if (!vocal) return null;

    const tracks = [];
    for (let i = 0; i < TRACK_COUNT; i++) {
      const samples = looper.samplesForTrack(i);
      if (!samples) continue;
      const state = looper.snapshot().tracks[i]!;
      tracks.push({
        samples,
        levelDb: looper.trackLevelDb(i),
        muted: state.muted,
      });
    }

    mix = await renderMix({
      tracks,
      vocal,
      vocalLevelDb: looper.vocal.levelDb,
      sampleRate: engine.sampleRate,
      durationFrames: vocal.length,
    });
    mixSignature = current;
    return mix;
  };

  const stopPlayback = () => {
    if (!playing) return;
    try {
      playing.stop();
    } catch {
      // Already finished.
    }
    playing.disconnect();
    playing = null;
    playButton.textContent = 'Play it back';
    playButton.setAttribute('aria-pressed', 'false');
  };

  recordButton.addEventListener('click', async () => {
    if (busy) return;
    if (looper.vocal.recording) {
      busy = true;
      setStatus('finishing…');
      await looper.stopVocal();
      looper.stop();
      mix = null;
      busy = false;
      render();
      return;
    }
    if (!looper.hasLoop) return;
    stopPlayback();
    mix = null;
    looper.clearVocal();
    looper.startVocal();
    render();
  });

  playButton.addEventListener('click', async () => {
    if (busy) return;
    if (playing) {
      stopPlayback();
      return;
    }
    busy = true;
    setStatus('mixing…');
    const buffer = await ensureMix();
    busy = false;
    if (!buffer || !engine.ctx) {
      setStatus('nothing to play');
      return;
    }
    const source = new AudioBufferSourceNode(engine.ctx, { buffer });
    source.connect(engine.ctx.destination);
    source.onended = () => stopPlayback();
    source.start();
    playing = source;
    playButton.textContent = 'Stop';
    playButton.setAttribute('aria-pressed', 'true');
    const peak = bufferPeak(buffer);
    setStatus(
      `${buffer.duration.toFixed(1)} s · peak ${gainToDb(peak).toFixed(1)} dB`,
    );
  });

  exportButton.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    exportButton.disabled = true;
    setStatus('mixing…');
    try {
      const buffer = await ensureMix();
      if (!buffer) {
        setStatus('nothing to export');
        return;
      }
      const blob = await encodeMp3(
        buffer.getChannelData(0),
        buffer.sampleRate,
        192,
        (fraction) => setStatus(`encoding ${Math.round(fraction * 100)}%`),
      );
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
      downloadBlob(blob, `guitarlooper-${stamp}.mp3`);
      setStatus(`saved ${(blob.size / 1024 / 1024).toFixed(1)} MB`);
    } catch (cause) {
      setStatus(cause instanceof Error ? cause.message : 'export failed');
    } finally {
      busy = false;
      render();
    }
  });

  discardButton.addEventListener('click', () => {
    stopPlayback();
    mix = null;
    looper.clearVocal();
    render();
  });

  function render(): void {
    // Anything that changes the mix invalidates an in-flight audition.
    if (mix && signature() !== mixSignature && playing) stopPlayback();

    const { samples, recording } = looper.vocal;
    const has = samples !== null && samples.length > 0;

    section.classList.toggle('hidden', !looper.hasLoop);
    section.classList.toggle('is-recording', recording);

    recordButton.textContent = recording ? 'Stop singing' : 'Record a vocal';
    recordButton.classList.toggle('primary', recording);
    recordButton.disabled = !looper.hasLoop || busy;

    playButton.disabled = !has || busy || recording;
    exportButton.disabled = !has || busy || recording;
    discardButton.disabled = !has || busy || recording;

    if (!busy) {
      if (recording) setStatus('singing — the loop is running');
      else if (has) {
        setStatus(`${(samples!.length / engine.sampleRate).toFixed(1)} s recorded`);
      } else setStatus('nothing recorded yet');
    }

    waveform.setSamples(has ? samples : null);
    waveform.drawFrame(null);
  }

  looper.onChange(render);
  render();
}
