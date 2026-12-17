# guitarlooper

## Register

**Product.** Design serves the task. This is an instrument you play into, not a
page you look at. The interface should disappear while you are playing and be
instantly readable in the half-second glance between phrases.

## What it is

A browser-based multi-track looper for acoustic guitar. Record a phrase, have it
loop, stack up to six parts on top, and see each one as a distinct colored
waveform lane with a shared playhead.

Runs on the built-in MacBook mic with wired headphones. No audio interface, no
install beyond a dev server.

## Who uses it

One person: the author, playing acoustic guitar at a desk, headphones on,
practising or sketching arrangements. Not a team, not a product with customers.
That means density and keyboard-first interaction beat onboarding and
hand-holding — but it also means every element has to earn its place, because
there is no "first-run wow" to buy goodwill with.

## The scene

Sitting at a desk in a quiet room, probably in the evening, guitar in hand,
headphones on, hands mostly occupied. Glances at the screen are short and
functional: *is it recording, which track am I on, where am I in the loop.*
Dark surfaces are correct here — not because tools look cool dark, but because
the room is dim and the screen sits behind a guitar neck for hours.

## Brand personality

**Precise, quiet, instrument-like.** A measuring tool, not a toy. The interface
holds still; the waveforms and the playhead are the only things that move.

Color appears in exactly two places: the six track waveforms, and the record
control. Everything else is neutral. Six colors is already a lot on one screen —
if the chrome also competes, the thing you actually need to read (which lane has
audio, where the playhead is) stops being legible.

## Anti-references

- **Consumer music-app chrome.** Gradients, glows, rounded candy buttons,
  saturated everything. The thing this must not look like is a free app's
  upgrade screen.
- **Skeuomorphic pedal.** No brushed metal, no fake screws, no LED bezels.
- **Generic dark-DAW slop.** Dark + colored waveforms is the category reflex.
  Avoiding it entirely is not an option (the user asked for it directly), so the
  work is to be *better* inside that direction: real restraint, real typographic
  care, and states that are genuinely designed rather than defaulted.

## Design principles

1. **The waveforms are the interface.** Everything else is a label on them.
2. **Legible at a glance, from a guitar's distance.** State must be readable
   without leaning in: recording vs playing vs armed vs empty.
3. **Color means identity, never decoration.** Track N is always its own hue,
   never recycled, never restyled by state.
4. **Identity is never color alone.** Every lane carries a number and a label,
   because six simultaneous hues cannot clear colorblind separation on their own
   and should not have to.
5. **Hands are on the guitar.** Every action has a key. The mouse is the
   fallback, not the path.
6. **Never hide a destructive action behind a hover.** Clearing a take is
   unrecoverable; it stays visible and deliberate.

## What it grew into

The six-track looper is the instrument; the rest is what it took to make a
song out of it:

- A **count-in** at a set tempo, which snaps the loop to whole bars so the
  click cannot drift against it.
- **Trim from both ends**, because a hand-recorded loop has slack at both, with
  a seam crossfade so a cut never clicks.
- **Overdub timing you can predict** — takes wait for the downbeat by default.
  The retroactive behaviour is still there, but opt-in, because it surprised
  the user who asked for this.
- **A vocal take** over the finished backing, auditioned and exported as MP3.
- **Saved songs**, so a session survives closing the tab.

## Accessibility

- Track palette validated with the dataviz validator against the lane surface:
  worst adjacent CVD ΔE 8.4, worst normal-vision ΔE 19.3, all six ≥3:1 contrast.
- `prefers-reduced-motion` must kill the record pulse and the playhead glide;
  the playhead itself stays (it is information, not decoration).
- Full keyboard operation, visible focus rings.
