# guitarlooper — Design

## Theme

Dark, near-neutral, precise. The room is dim, the session is long, and the
screen sits behind a guitar neck. Dark is a working condition here, not a style
choice.

**Color strategy: Restrained.** Color appears in exactly two roles — the six
track waveforms (identity) and the record control (the one destructive-ish,
time-critical action). Every other surface and control is neutral. With six
hues already on screen, any further color makes the thing you need to read at a
glance — which lane has audio, where the playhead is — harder to find.

## Palette

### Neutrals

| Token | Value | Use |
|---|---|---|
| `--bg` | `#0b0c0e` | page |
| `--surface` | `#131518` | panels, lane rail |
| `--surface-raised` | `#1a1d21` | controls |
| `--lane` | `#13161c` | waveform lane bed (palette validated against this) |
| `--border` | `#22262c` | hairlines |
| `--border-strong` | `#30353d` | control edges, focus |
| `--ink` | `#e9eaec` | primary text |
| `--ink-muted` | `#9ba1a9` | labels |
| `--ink-dim` | `#868d95` | secondary text, hints — 5.0:1 worst case |

### Accent

| Token | Value | Use |
|---|---|---|
| `--rec` | `#f2404a` | the record control and its states (count-in, recording). Never decoration. |

### Interaction surfaces

Hover, active and pressed are tokens, not one-off hexes: `--surface-hover`,
`--surface-active`, `--surface-pressed`, `--surface-pressed-hover`,
`--border-hover`.

### Spacing

`--s1` 4px · `--s2` 8px · `--s3` 12px · `--s4` 16px · `--s5` 20px · `--s6` 24px

Governs gaps, section padding and margins. Component-internal padding may still
be optically tuned — a 21px chip wants 5px, not 4px — and that is deliberate,
not drift.

### Track palette

Fixed order, never cycled, never restyled by state. From the dataviz reference
palette's dark column, validated with `scripts/validate_palette.js` against
`--lane` `#13161c` on the adjacent pairlist (lanes are stacked, so neighbours
are what get compared):

> worst adjacent CVD ΔE **8.4** (protan) · worst normal-vision ΔE **19.3** · all six ≥3:1 contrast — **all checks pass**

| Track | Hue | Value |
|---|---|---|
| 1 | blue | `#3987e5` |
| 2 | orange | `#d95926` |
| 3 | aqua | `#199e70` |
| 4 | yellow | `#c98500` |
| 5 | magenta | `#d55181` |
| 6 | green | `#008300` |

The vocal is not one of the six, so it gets a seventh hue: violet `#9085e9`,
validated as a seventh slot against the same lane surface with all checks
still passing.

**All six fail the all-pairs floors** (magenta↔aqua collapse to ΔE 1.6 under
deuteranopia). That is acceptable *only* because color is never the sole
identity carrier: every lane has a fixed row position, a number chip, and a
name. Any future view that superimposes tracks — an overlay mode — must ship
direct labels or a legend, or it breaks this.

All text tokens clear WCAG AA against every surface they are used on, verified
by walking the rendered DOM and measuring each element against its actual
painted backdrop (89 elements, 0 failures). Disabled controls use opacity and
are exempt per WCAG 1.4.3.

## Typography

One family: `Inter`, falling back to `system-ui`. Product UI does not need a
display pairing.

Fixed rem scale, ratio ~1.15 — not fluid. Users sit at a consistent distance;
a clamp-scaled heading that shrinks in a narrow column looks worse, not better.

| Role | Size | Weight | Notes |
|---|---|---|---|
| Wordmark | 0.9375rem | 600 | `-0.01em` |
| Section label | 0.6875rem | 600 | uppercase, `0.07em`, `--ink-muted` |
| Track name | 0.8125rem | 500 | |
| Body / control | 0.8125rem | 400 | |
| Timer | 1.5rem | 500 | `tabular-nums` |
| Numeric readout | 0.75rem | 400 | `tabular-nums` |

**Every number is `tabular-nums`.** The timer counts in real time; proportional
digits make it jitter, and a jittering readout is unreadable mid-phrase.

## Layout

Single column, max 1100px. Three regions:

1. **Transport bar** — wordmark, record / play / stop, timer, loop length.
2. **Track lanes** — six rows. Each: 200px control rail (number chip in the
   track's hue, name, arm / mute / solo / clear, level) + flexible waveform
   canvas. One playhead crosses all six.
3. **Setup** — a `<details>` panel: input device, trim, gate, latency, monitor.
   Set once, then collapsed and out of the way.

Lanes are a fixed 68px. Equal height is correct: no track outranks another.

## Components

Every interactive element ships default / hover / focus-visible / active /
disabled. Track lanes additionally ship: **empty**, **armed**, **recording**,
**muted**, **soloed**.

- **Record button** — 40px circle. Red dot at rest; red rounded square while
  recording, with a pulse ring. The only saturated element in the chrome.
- **Arm / mute / solo** — 24px square, monochrome, `aria-pressed`. Armed state
  borrows the track's hue for its border only; fill stays neutral so six armed
  lanes never turn the UI into confetti.
- **Clear** — always visible, never hover-revealed. It is unrecoverable.
- **Empty lane** — a centerline plus the key hint for that track. The empty
  state teaches the interface instead of saying "no audio".

## Motion

150–200ms, `ease-out`. Motion conveys state only.

- Playhead: continuous, rAF-driven. Information, not decoration — it survives
  `prefers-reduced-motion`.
- Record pulse: 1.4s ring. Killed under `prefers-reduced-motion`.
- Gain changes: always ramped in the audio graph (12ms), never stepped — a step
  change in gain is an audible click.

No page-load choreography. The app loads into a task.

## Later additions

- **Trim bar** under the lanes: Start and End handles. Dragging previews the
  cut on every waveform with the discarded region dimmed; the rebuild commits
  on release, because re-deriving six buffers per slider tick is wasted work.
- **Sing over it**: its own panel below the lanes, vocal waveform in violet.
  Playback and export share one render, so the audition is the file.
- **Songs**: a `<details>` panel beside Setup. Destructive delete is a
  two-press confirm that lapses after 5s rather than sitting armed.
