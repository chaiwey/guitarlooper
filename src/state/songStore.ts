/**
 * Saved songs, in IndexedDB.
 *
 * Audio is stored as 16-bit PCM rather than the Float32 we work in: it halves
 * the size for no audible difference at this stage, and a six-track loop is
 * already megabytes. localStorage is not an option -- it is string-only and
 * capped around 5 MB.
 */

const DB_NAME = 'guitarlooper';
const DB_VERSION = 1;
const STORE = 'songs';

export interface StoredTrack {
  index: number;
  levelDb: number;
  muted: boolean;
  /** Int16 PCM of the raw take, including the crossfade headroom. */
  pcm: ArrayBuffer;
}

export interface StoredVocal {
  /** Int16 PCM of the vocal take. */
  pcm: ArrayBuffer;
  levelDb: number;
}

export interface StoredSong {
  id: string;
  name: string;
  savedAt: number;
  sampleRate: number;
  bpm: number;
  beatsPerBar: number;
  loopStartFrames: number;
  loopFrames: number;
  recordedFrames: number;
  tracks: StoredTrack[];
  /** Optional: songs saved before vocals were persisted have none. */
  vocal?: StoredVocal | null;
}

/** Listing shape: everything but the audio, so a list does not load megabytes. */
export interface SongSummary {
  id: string;
  name: string;
  savedAt: number;
  loopSeconds: number;
  trackCount: number;
  vocalSeconds: number;
}

export function floatToPcm16(samples: Float32Array): ArrayBuffer {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    // Asymmetric on purpose: Int16 holds -32768..32767.
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out.buffer;
}

export function pcm16ToFloat(buffer: ArrayBuffer): Float32Array<ArrayBuffer> {
  const pcm = new Int16Array(buffer);
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const value = pcm[i]!;
    out[i] = value < 0 ? value / 0x8000 : value / 0x7fff;
  }
  return out;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB failed'));
  });
}

function run<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const request = action(tx.objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB failed'));
        tx.oncomplete = () => db.close();
      }),
  );
}

export async function saveSong(song: StoredSong): Promise<void> {
  await run('readwrite', (store) => store.put(song));
}

export async function loadSong(id: string): Promise<StoredSong | null> {
  const song = await run<StoredSong | undefined>('readonly', (store) => store.get(id));
  return song ?? null;
}

export async function deleteSong(id: string): Promise<void> {
  await run('readwrite', (store) => store.delete(id));
}

export async function listSongs(): Promise<SongSummary[]> {
  const songs = await run<StoredSong[]>('readonly', (store) => store.getAll());
  return songs
    .map((song) => ({
      id: song.id,
      name: song.name,
      savedAt: song.savedAt,
      loopSeconds: song.sampleRate > 0 ? song.loopFrames / song.sampleRate : 0,
      trackCount: song.tracks.length,
      vocalSeconds:
        song.vocal && song.sampleRate > 0
          ? song.vocal.pcm.byteLength / 2 / song.sampleRate
          : 0,
    }))
    .sort((a, b) => b.savedAt - a.savedAt);
}
