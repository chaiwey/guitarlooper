import type { Looper } from '../state/looper.ts';
import {
  deleteSong,
  listSongs,
  loadSong,
  saveSong,
  type SongSummary,
} from '../state/songStore.ts';

/** Saved songs: save the current session under a name, reload it later. */

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

function formatWhen(timestamp: number): string {
  const date = new Date(timestamp);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function bindSongs(looper: Looper): void {
  const nameInput = el<HTMLInputElement>('song-name');
  const saveButton = el<HTMLButtonElement>('song-save');
  const list = el<HTMLUListElement>('song-list');
  const status = el<HTMLParagraphElement>('song-status');

  const refresh = async () => {
    let songs: SongSummary[] = [];
    try {
      songs = await listSongs();
    } catch (cause) {
      status.textContent =
        cause instanceof Error ? cause.message : 'Could not read saved songs.';
      return;
    }

    list.innerHTML = '';
    if (songs.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'song-empty';
      empty.textContent = 'No saved songs yet.';
      list.append(empty);
      return;
    }

    for (const song of songs) {
      const item = document.createElement('li');
      item.className = 'song';
      item.innerHTML = `
        <span class="song-name"></span>
        <span class="song-meta">${song.trackCount} track${
          song.trackCount === 1 ? '' : 's'
        } · ${song.loopSeconds.toFixed(2)} s${
          song.vocalSeconds > 0 ? ` · vocal ${song.vocalSeconds.toFixed(0)} s` : ''
        } · ${formatWhen(song.savedAt)}</span>
        <button class="t-button song-load">Load</button>
        <button class="t-button song-delete" title="Delete this song">Delete</button>
      `;
      // textContent, not innerHTML: a song name is user input.
      item.querySelector('.song-name')!.textContent = song.name;

      item.querySelector('.song-load')!.addEventListener('click', async () => {
        status.textContent = 'Loading…';
        const full = await loadSong(song.id);
        if (!full) {
          status.textContent = 'That song could not be read.';
          return;
        }
        looper.importSong(full);
        nameInput.value = full.name;
        status.textContent = `Loaded “${full.name}”. Press play.`;
      });

      item.querySelector('.song-delete')!.addEventListener('click', async () => {
        // Deleting a saved song cannot be undone, so make it deliberate.
        const confirmed = item.classList.toggle('confirm-delete');
        const button = item.querySelector<HTMLButtonElement>('.song-delete')!;
        if (confirmed) {
          button.textContent = 'Really delete?';
          // Lapse rather than sitting armed: a button stuck on "Really
          // delete?" reads as a pending threat to whatever is listed.
          window.setTimeout(() => {
            item.classList.remove('confirm-delete');
            button.textContent = 'Delete';
          }, 5000);
          return;
        }
        await deleteSong(song.id);
        status.textContent = `Deleted “${song.name}”.`;
        await refresh();
      });

      list.append(item);
    }
  };

  saveButton.addEventListener('click', async () => {
    const name = nameInput.value.trim() || 'Untitled';
    const song = looper.exportSong(name);
    if (!song) {
      status.textContent = 'Record something first.';
      return;
    }
    saveButton.disabled = true;
    status.textContent = 'Saving…';
    try {
      await saveSong(song);
      const megabytes =
        (song.tracks.reduce((total, t) => total + t.pcm.byteLength, 0) +
          (song.vocal?.pcm.byteLength ?? 0)) /
        1024 /
        1024;
      status.textContent = `Saved “${name}” (${megabytes.toFixed(1)} MB).`;
      await refresh();
    } catch (cause) {
      status.textContent = cause instanceof Error ? cause.message : 'Save failed.';
    } finally {
      saveButton.disabled = false;
    }
  });

  void refresh();
}
