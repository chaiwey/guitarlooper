# guitarlooper

A browser multi-track looper for acoustic guitar. Record a phrase, stack parts
on top, sing over the result, export an MP3.

Runs on a laptop's built-in microphone with wired headphones. No audio
interface, no plugins, no account.

```bash
npm install
npm run dev
```

Open the printed URL in **Chrome**, put headphones on, and allow the mic.

---

## What it does

- **Six loop tracks**, each its own colour, with mute / solo / level / clear
- **One-press overdubbing** that waits for the downbeat so takes land in time
- **Latency compensation**, measured rather than guessed
- **Count-in** at a tempo you set, which snaps the loop to whole bars
- **Trim** the loop from both ends, with a crossfade that keeps the wrap seamless
- **Sing over it** — a free-length vocal take over the backing, with MP3 export
- **Save songs** to the browser and load them back later

## Wear headphones

Not a style note. The microphone and the speakers in the same room make a
feedback loop, and the browser's echo canceller — which this app deliberately
disables, because it would subtract your guitar from the recording — is not
there to save you.

**Wired only.** Bluetooth adds 100–200 ms of latency, which makes looping
physically impossible.

## Calibrate once

Recorded audio always arrives late, by the time it takes to get in and back
out again. Uncorrected, every part you stack sits further behind the beat and
it sounds like *your playing* is off rather than the app.

Open **Setup → Latency**, take your headphones off, and press **Speakers**. It
plays five chirps, listens for them on the mic, and measures the round trip.
It refuses to run if it cannot hear the output, so it will not hand you a
confident-looking wrong number. The value is saved; you only do this again if
you change audio hardware.

**Tap** is the fallback for when you cannot take the headphones off. It folds
in your own timing, so prefer Speakers.

## Playing it

| Key | |
|---|---|
| `space` | record / close the take |
| `1`–`6` | arm a track |
| `M` / `S` / `C` | mute / solo / clear the armed track |
| `esc` | stop |

Record the first loop, and its length becomes the song's. Arm another track,
press space, and the overdub waits for the top of the next cycle before it
starts capturing — so nothing you played beforehand ends up in it. It closes
itself after one cycle.

If you would rather keep the cycle you *just* played — you were already jamming
along and want that take — switch the transport dropdown to **Overdub: this
cycle**.

## How it is built

Vanilla TypeScript and Vite. No UI framework: the interface is six track rows
and a transport bar, and everything visually interesting is canvas, so a
framework would only add re-render hazards to a real-time path.

```
src/audio/   engine, worklet capture + noise gate, loop timing, latency, mixdown
src/state/   transport and track state, mixer rules, saved songs
src/viz/     peak decimation, waveform rendering, track palette
src/ui/      app shell, track lanes, setup, vocal, songs
```

The audio engine touches no DOM, so the whole thing could move to a native
audio backend without the interface changing.

A few decisions that are load-bearing:

- **Capture runs continuously**, into a rolling buffer, rather than starting
  when you press record. Takes are sliced out afterwards by exact frame range.
  This is what makes latency compensation possible at all — you cannot shift a
  recording backwards in time if you never captured that time.
- **Playback is one looping `AudioBufferSourceNode` per track, started once.**
  Re-scheduling a one-shot each cycle accumulates drift. Verified sample-exact
  over 50 cycles.
- **Playback and export share one render**, so the MP3 you download is
  byte-for-byte what you auditioned.
- **All gain changes are ramped**, never stepped. A step change in gain clicks.

`npm test` runs the unit tests, which cover the parts worth trusting: loop
timing arithmetic, retroactive slicing, trim and crossfade, the mixer's
mute/solo rules, PCM round-tripping, and the latency correlator.

## Known limits

- Round-trip latency on a built-in mic lands around 50–60 ms. Playable, but not
  as tight as a hardware pedal. A USB interface is the single biggest
  improvement available.
- Every stacked layer adds another copy of the room. The noise gate in Setup
  matters more here than it would with a DI'd signal.
- Chrome is the target. Safari has gaps in AudioWorklet and no `outputLatency`.
- Songs are saved in this browser, on this machine. Clearing site data removes
  them.
