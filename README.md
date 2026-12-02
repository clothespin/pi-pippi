# pi-pippi

> Forked from
> [anthropics/claude-desktop-buddy](https://github.com/anthropics/claude-desktop-buddy)
> and generalized to support multiple coding agents, not just Claude.

A hardware desk pet for coding agents. It sleeps when nothing's happening,
wakes when sessions start, gets visibly impatient when an approval prompt is
waiting, and lets you approve or deny right from the device — while your
agent keeps working on the same question in the terminal. The first answer
wins.

This repository is the **bridge and the packs**: the [pi](https://github.com/earendil-works/pi)
extension (`bridges/pi/`) that drives the pet from a session, the `bufo`
character pack (`characters/`), and the documentation. The firmware itself
lives in [pippi-m5stack](https://github.com/kaichen/m5stack-desktop-buddy)
on its own release cadence.

## See it work

One scripted tour of the hardware — every animated state, the provider marks,
the approval dialog, the activity lamps, and every event sound recorded on the
timeline. This is what to expect when you download it.

<div align="center">
  <video src="demo.webm" controls width="640"></video>
</div>

The reel is captured from the device itself, not rendered: the firmware's
`shot` readback photographs the panel and `tools/capture_video.py` re-attaches
the tones at the moments the console logged them. The
[pipeline is documented here](https://github.com/kaichen/m5stack-desktop-buddy#capture).

## Install

```bash
pi install ./bridges/pi     # or: pi -e ./bridges/pi for one session
```

Flash the device once from the
[firmware repository](https://github.com/kaichen/m5stack-desktop-buddy):

```bash
git clone https://github.com/kaichen/m5stack-desktop-buddy
cd pippi-m5stack && pio run -e m5stack-core2 -t upload   # or -e m5stick-s3
```

| Board | Panel | Input |
| ----- | ----- | ----- |
| **M5StickS3** | 135×240 portrait ST7789V2 | A, B |
| **M5Stack Core2** | 320×240 landscape ILI9341 + capacitive touch | A, B, C, touch |

## Pair & configure

```bash
/pippi scan                    # wake the device first (any button press)
/pippi connect AA:BB:CC:DD:EE:FF
```

The device shows a 6-digit passkey when the OS asks to pair; trust it in your
Bluetooth settings or later connections are refused. On the device, **A**
cycles screens, **hold A** (or **C**) opens the menu, and settings toggle
sound, Bluetooth, the clock and the character. Approval prompts appear in the
terminal and on the device at the same time; the first answer wins.

## Where to look for more

| Document | What it answers |
| --- | --- |
| [docs/REFERENCE.md](docs/REFERENCE.md) | the complete wire protocol: UUIDs, every JSON command and status field, the file-push transport — build your own bridge or device without reading any of this code (owned by [the firmware repo](https://github.com/kaichen/m5stack-desktop-buddy/blob/main/REFERENCE.md), vendored here by hash) |
| [bridges/pi/README.md](bridges/pi/README.md) | bridge setup (BlueZ over D-Bus — nothing to install) and every `/pippi` command |
| [BRIDGES.md](BRIDGES.md) | which agents are compatible today (Claude desktop and others) and how to add a new bridge |
| The sections below | the device's whole behavior: [controls](#controls), [character packs](#gif-pets), [the seven states](#the-seven-states), [provider marks](#the-provider-mark), [sounds a pack can carry](#sounds-a-pack-can-carry) |
| [pippi-m5stack](https://github.com/kaichen/m5stack-desktop-buddy) | firmware source, `tools/` (capture, prep, flash), the hardware roadmap, release gates |
| [CONTRIBUTING.md](CONTRIBUTING.md) | how this repo takes (or doesn't take) contributions |

The reference build is a desk pet that lives off agent activity: session state,
permission prompts, and transcript snippets pushed over BLE — approvals read
back. Everything board-specific lives in `src/board.h` and `src/board.cpp` in
`pippi-m5stack`; the rest of the firmware is written against those flags, so
adding a board means adding a block rather than hunting `if`s through the UI.
Ports to other M5Stack boards (AtomS3, etc.) are welcome on the same terms.

Both environments pin the same `espressif32` release (see the comments in
`platformio.ini` in `pippi-m5stack`): `6.12.0`, whose Arduino core 2.0.17 is
the last one that still ships the classic BLE GATT API
`src/ble_bridge.cpp` speaks — the 3.x cores replaced it
with NimBLE. One platform version serves both boards, so switching
environments reuses the same framework download rather than fetching a second
one. The partition table is the framework's `no_ota.csv` (2 MB app, ~1.9 MB
LittleFS for character packs), which stays inside 4 MB so any board revision
works.

Once running, you can also wipe everything from the device itself: **hold A
→ settings → reset → factory reset → tap twice**.

## Pairing notes

Type the 6-digit passkey the device shows into the Bluetooth prompt
(`bluetoothctl --agent KeyboardDisplay` prints it too). Trust the device in
your Bluetooth settings as well: pairing completes without it, but every
later connection is refused until you do. Once paired, the bridge
auto-reconnects whenever both sides are awake.

If discovery isn't finding the device:

- Make sure it's awake (any button press)
- Check settings menu → bluetooth is on

For other bridges, see [BRIDGES.md](BRIDGES.md).

### With the Claude desktop app

Upstream pairs through **Help → Troubleshooting → Enable Developer Mode**,
then **Developer → Open Hardware Buddy… → Connect**. That window filters on the
`Claude-XXXX` advertise name this firmware no longer uses (see
[BRIDGES.md](BRIDGES.md#a-note-on-naming)), so the device only shows up there
if you build with that prefix restored — character packs can still be dropped
onto it either way.

<p align="center">
  <img src="docs/menu.png" alt="Developer → Open Hardware Buddy… menu item" width="420">
  <img src="docs/hardware-buddy-window.png" alt="Hardware Buddy window with Connect button and folder drop target" width="420">
</p>

## Controls

|                         | Normal               | Pet         | Info        | Approval    |
| ----------------------- | -------------------- | ----------- | ----------- | ----------- |
| **A** (front)           | next screen          | next screen | next screen | **approve** |
| **B** (right)           | scroll transcript    | next page   | next page   | **deny**    |
| **C** (Core2 only)      | menu                 | menu        | menu        | menu        |
| **Hold A**              | menu                 | menu        | menu        | menu        |
| **Shake**               | dizzy                |             |             | —           |
| **Face-down**           | nap (energy refills) |             |             |             |

On the Core2 the panel is touch-capable and the buttons stay live, so the
gestures map onto the same state machine instead of a second UI:

| Gesture             | Does                                    |
| ------------------- | --------------------------------------- |
| tap                 | **A** — or the row / button under your finger |
| tap *approve* / *deny* | answers the prompt (drawn as buttons) |
| hold                | menu                                    |
| swipe left / right  | **A** / **B**                           |

Taps land on whatever was drawn there because the draw code registers its own
hit rectangles (`hotAdd()` in `src/board.cpp`) — panels cannot drift out of
sync with their touch targets.

The screen auto-powers-off after 30s of no interaction (kept on while an
approval prompt is up). Any button press or touch wakes it; the wake tap is
eaten, so brushing the panel on the way up can't approve a prompt.

### Core2 notes

Five things behave differently from the StickS3, four of them the PMIC or the
IMU talking, not the UI:

- **Menu → "turn off" is a hard off.** On the AXP192 that is a PMIC shutdown:
  only the power button (or plugging in USB) brings it back — no button on the
  side will wake it the way the StickS3's soft-off does.
- **Sounds are louder.** The Core2's amplifier drives the whole room, where the
  other board's is heard at desk distance: every navigation press carries.
  `sound off` in settings silences everything, cues and tones alike.
- **Shake and face-down need re-tuning per desk.** The StickS3's IMU axes are
  remapped by M5Unified; the Core2's MPU9250 is read as-mounted, so "face down
  = nap" and "shake = dizzy" may need the device in a particular posture. If
  they misfire, the thresholds are `SHAKE_*` in `src/main.cpp` and
  `isFaceDown()`.
- **Battery % comes from the PMIC**, not a voltage guess, so it steps rather
  than drifts and says "full" more reliably than the StickS3's.
- **A Core2 needs PSRAM.** The 320×240 sprite is 150KB and the Bluetooth stack
  leaves no such block in internal RAM, so the canvas asks for PSRAM: v1.1 and
  Grey boards (8MB) are fine, the original v1.0 has none and the firmware stops
  at boot with `canvas alloc failed` and the heap numbers, rather than running
  with an invisible pet.

The Core2 blits a full 320×240 canvas out of PSRAM every frame — on the order
of 30 ms over its SPI bus, so animation lands nearer 30fps than the StickS3's
60. Nothing blocks on it; it is a visual ceiling, not a latency in the
protocol.

## ASCII pets

Eighteen pets, each with seven animations (sleep, idle, busy, attention,
celebrate, dizzy, heart). Menu → "next pet" cycles them with a counter.
Choice persists to NVS.

## GIF pets

If you want a custom GIF character instead of an ASCII pippi, drag a
character pack folder onto the bridge's drop target. The bridge streams it
over BLE and the device switches to GIF mode live. **Settings → delete
char** reverts to ASCII mode.

A character pack is a folder with `manifest.json` and 96px-wide GIFs:

```json
{
  "name": "bufo",
  "colors": {
    "body": "#6B8E23",
    "bg": "#000000",
    "text": "#FFFFFF",
    "textDim": "#808080",
    "ink": "#000000"
  },
  "states": {
    "sleep": "sleep.gif",
    "idle": ["idle_0.gif", "idle_1.gif", "idle_2.gif"],
    "busy": "busy.gif",
    "attention": "attention.gif",
    "celebrate": "celebrate.gif",
    "dizzy": "dizzy.gif",
    "heart": "heart.gif"
  },
  "align": { "x": 3, "w": 93 }
}
```

State values can be a single filename or an array. Arrays rotate: each
loop-end advances to the next GIF, useful for an idle activity carousel so
the home screen doesn't loop one clip forever.

`align` is the box of non-background pixels the pack paints inside its 96px
canvas, and it is what the home screen centres on — see
[The provider mark](#the-provider-mark). It is optional; without it the
canvas is the box. `tools/prep_character.py` measures and writes it, and
`python3 tools/prep_character.py --align characters/<name>` adds it to a pack
prepped before the field existed (then re-flash the pack, because the number
lives on the device with the art).

GIFs are 96px wide; height up to ~140px stays on a 135×240 portrait screen.
Crop tight to the character — transparent margins waste screen and shrink
the sprite. `tools/prep_character.py` handles the resize: feed it source
GIFs at any sizes and it produces a 96px-wide set where the character is the
same scale in every state.

The whole folder must fit under 1.8MB —
`gifsicle --lossy=80 -O3 --colors 64` typically cuts 40–60%.

### Sounds a pack can carry

A pack may add a `sounds/` folder, and then the device speaks that character's
theme instead of plain tones. The firmware asks for eight events by name, one
per meaning, and resolves each to `sounds/<name>.wav`:

`prompt` a permission request arrived · `timeout` one went away without a
decision from this device · `approve` you allowed it · `deny` you refused it ·
`move` a cursor moved or a page turned · `apply` an action was taken or a panel
opened · `arm` something destructive is awaiting a second press · `wipe` it was
executed.

`tools/prep_sounds.py --map <map>.json <pack>` fills that folder, and it is not
optional plumbing: it converts to the one format M5Unified's `playWav` accepts
(PCM, 8-16 bit, mono or stereo) and checks every file against that library's own
header rules before the pack is flashed. Both ways stock sound files fail are
silent on the device. ADPCM is rejected outright, which most system sounds are.
And the parser only accepts `WAVEfmt ` at byte 8 -- a file that leads with a
metadata list never gets as far as being parsed. Once parsing, it walks
sub-chunks by their declared sizes to find `data`, so a lying size wanders off
the end of the header and the file is refused: the tool therefore writes
canonical headers and asserts it did, rather than trusting an encoder to have
been well-behaved. It also loudness-normalises, since any collection of found
sounds spans tens of dB and that is the difference between an inaudible cue and
a wince at 3am.

Which recording answers to which event is a character's decision and not the
tool's, so it ships no mapping of its own. You write the pairings as JSON and keep
them next to whatever character they belong to:

```json
{ "src_dir": "/path/to/your/audio",
  "sounds": { "prompt":  "doorbell.wav",
              "approve": {"file": "ding.wav", "max_s": 1.2} } }
```

Anything you leave out is simply not themed, and a typo in an event name stops the
build rather than quietly becoming a tone.

Nothing is silent if a pack has no sounds, or has three, or a sound the device
cannot load: each event falls back to the tone that board used before sounds
existed. A character is themed, never required.

If a cue sounds too quiet, resist re-rendering the pack louder. The device applies
a fixed master gain (`MASTER_VOLUME` in `src/sounds.cpp`) and
M5Unified squares it, and squares the channel volume on top of that, so pushing
samples toward full scale to compensate buys you clipping instead of level -- and
the fallback tones, which share the amp, arrive shouting. Change the constant, in
steps of about 1.4x for every +6dB, and the whole set moves together.

See `characters/bufo/` for a working example.

If you're iterating on a character and would rather skip the BLE round-trip,
`tools/flash_character.py -e m5stack-core2 characters/bufo` stages it into
`data/` and runs `pio run -t uploadfs` directly over USB. The `-e` is required
while the project defines more than one board: a filesystem image carries no
chip check, so the tool refuses to guess which one is on the cable.

## The seven states

| State       | Trigger                     | Feel                        |
| ----------- | --------------------------- | --------------------------- |
| `sleep`     | bridge not connected        | eyes closed, slow breathing |
| `idle`      | connected, nothing urgent   | blinking, looking around    |
| `busy`      | sessions actively running   | sweating, working           |
| `attention` | approval pending            | alert, solid status LED     |
| `celebrate` | level up (every 50K tokens) | confetti, bouncing          |
| `dizzy`     | you shook the device        | spiral eyes, wobbling       |
| `heart`     | approved in under 5s        | floating hearts             |

States are driven entirely by the agent-neutral heartbeat snapshot
documented in [REFERENCE.md](docs/REFERENCE.md) — any bridge that can produce
one can drive the full behavior.

The pet's stats page holds the numbers behind that face: mood, how full the
way to the next level is (`fed`), energy, and the share of the coding agent's
context window that is spent (`ctx`, which is `n/a` until a bridge reports
it). Panels wide enough for two columns use them — gauges down the left,
level and counters down the right, and under the counters the model's two
throughputs (`prefill` and `decode`, tokens/second, timed by the bridge
against its own clock because providers report counts and no time) — and the
135px StampS3 stacks the same rows, dropping the two rates when the panel runs
out of height rather than drawing them off the bottom.

Under the gauges sit the rows this account has left to spend, when a bridge reports
them: one per quota window the provider has, each labelled with the window it is
(`5h`, `7d`, and `7d*` for a window scoped to one model family rather than the whole
plan), green and draining as they are used, and blinking below a threshold that
travels with the data. A prepaid key is drawn as money instead — what is left, and
what has gone — because that is the shape its provider reports and the only shape
that would be true. Nothing is drawn when nothing is reported, which is the ordinary
state of a session with no usage service, and is deliberately not the same appearance
as an exhausted account. Both come from `boardGauge()` in `src/board.cpp` so the
two boards read alike.

## The provider mark

The home screen wears the mark of whoever is answering. On the 320px panel the pet and
the mark hang from one line ten pixels down and are centred as a pair, split by a gutter
of 80px; the mark is 80px too, which is the pet's own height, so the two read as a set
rather than one decorating the other. On the 135px StampS3 there is no room for that
trade — the pet is 96 of its 135 pixels — so a 24px mark goes in the corner of the band
and the pet stays where it has always been.

Centred as a pair means centred by **ink**, not by canvas. These GIFs have no
transparency: index 0 is a colour that happens to match the panel, so the rectangle a
frame ships in is not the shape the eye sees. The shipped pack paints columns 8 through
88 of its 96, and centring the canvas left the group five pixels right of true, which
read as a mistake even though every number was honoured. So the pack declares the box it
paints (`align`, measured across every frame of every state) and the layout puts the
pet's leftmost painted pixel as far from the left edge as the mark's rightmost is from
the right. Measured on the panel: 39 and 40 pixels, the one pixel integer division has to
give somebody. A pack without `align` is centred by its canvas, exactly as before.

Sixteen providers ship a mark with the firmware, cut into 4-bit indexed tiles by
`tools/make_badges.py` in `pippi-m5stack` from the fetched originals recorded in
[assets/logos/SOURCES.json](assets/logos/SOURCES.json). Each is drawn on an opaque tile
the tool chose — white under a dark mark, black under a light one — because ollama
ships black and huggingface ships yellow, and one shared background would have muted
one of them. Only one is ever on screen, so they do not have to agree with each other.

Anything else gets a square in a colour hashed from its own key with that key's initial
on it: never another provider's colour, and the same colour on every panel and every
reboot. A square is a designed appearance, not a missing one — the roster is bounded,
and the thousands of gateways that will never publish a logo deserve to be told apart
anyway. No mark at all means the bridge named no provider, which is what a session
with nothing reporting usage looks like, and is deliberately not the same appearance as
a provider we have no art for.

## Which half it is in

Between the pet and its mark sit two blocks, stacked the way a NIC's port lights are:
green on top for the answer being written, amber underneath for the prompt being read.
Whichever is not happening stays as a ghost of its own colour — a sixteenth of its
brightness, hue intact — so the pair never appears and disappears in the middle of the
screen. The one that *is* happening blinks once per eight tokens of it, bright for four and
dim for four: the blink is the model's token rate, not a timer in this program, so a model
that doubles its output doubles the blink. Twenty pixels each, four apart, straddling the
exact vertical midline: that is what makes the space read as one gutter rather than two
margins. Measured on the panel: columns 150–169, ten each side of centre.

Counting tokens is arithmetic on the rate the bridge already sends, because the wire carries
no token stream — and that ties the blink to the frame clock, which is where it stops being
useful. This loop measures 30 Hz, and a blink you can see needs four frames, so eight tokens
in 133 ms is about **60 tokens a second**: at or below that the lamp is a metronome,
measured flipping every 127 ms at 32 t/s and every 63 ms at 60. Past it the wave grinds into
a steady half-brightness block, which is what a 400 t/s local prefill looks like. The
constant to change is `HALF_BLINK_MT`; eight tokens was the request and is what ships.

Which one is lit, and how fast it blinks, is the bridge's to know and not the device's to
guess — it is the one that sees the request go out and the first token come back. A phase
with no measured rate yet blinks steady rather than at a speed nobody measured. It is the same `phase` field
the status LED already breathes two rates from, so the light on the edge of the device and
the lamps on its face cannot disagree. No phase — no bridge, an older bridge, or a
finished response — means neither lamp is lit, never both.

## Status LED

On the Core2 the green front LED is a session indicator, positioned to be read
without looking at the panel:

| light      | meaning                                            |
| ---------- | -------------------------------------------------- |
| solid      | a session is waiting on your decision              |
| breathing  | the model is working; nothing is wanted from you   |
| off        | nothing claimed, nothing happening                 |

The face waits for three running sessions before it looks busy; the LED says so
at one, because "one session working" versus "one session waiting on you" is the
distinction the light is for. Breathing is ramped in software - the Core2 v1.1's
AXP2101 has no LED brightness control, only on/off, so on that revision it
degrades to a slow pulse, which is still not the solid light that means *you*.
`led off` in settings turns the indicator off entirely.

There is no sound attached to holding a state. An earlier build chirped every ten
seconds while a request went unanswered, which turned a steady condition into a
repeating noise; a request is now heard once on arrival and once if it goes away
unanswered, and the silence in between means nothing is happening.

## Screenshots

The panel is readable, so a screenshot needs no camera and no second protocol, and
the readback is in the firmware you ship — the same binary, so a claim about the
release build is a claim you can photograph:

```
pio run -e m5stack-core2 -t upload
tools/shot.py --out /tmp/shot.png
```

`tools/shot.py` opens the USB serial port, asks the pet for one frame, and writes a
PNG — the whole 320×240 readback takes 119 ms on the panel, and the frame reaches the
host about 1.7 s later. The pixels go as fill and literal tokens on the same line the boot log uses, so
the time follows the picture rather than the 150 KB a raw grab would cost, and a
capture cannot corrupt anything else.

Two flags exist because "it produced a picture" is not a test:

- `--pattern` draws landmarks first — border, four coloured corners, crosshair — and
  `--landmarks` then checks each one landed where the pattern puts it.
- `--verify-rows` makes the device fingerprint every row it read *from the panel*
  and the tool compares that against the picture it assembled. This is what caught a
  reordering bug that produced exactly the right pixel count, a matching payload
  checksum, and a picture of the wrong screen.

Opening the port from Python resets the board; the tool notices and waits. A shell
`echo` to the same port does not reset it, which is how the serial test commands are
sent by hand.

## Project layout

```
pippi-m5stack/          — the firmware repository (extracted by subtree split,
                        so git blame still reaches back through the monorepo)
  src/                — loop, boards, species, BLE bridge, GIF decode,
                        provider art, wire protocol, readback, NVS stats
  platformio.ini      — m5stack-core2, m5stick-s3, m5stack-core2-capture
  assets/logos/       — provider originals + SOURCES.json provenance
  tools/              — generators, converters, flashers, capture harness
  REFERENCE.md        — the wire contract, owned where the parser lives

this repository
  bridges/pi/         — pi extension (TypeScript, incl. BlueZ over D-Bus)
  characters/         — example GIF character packs (flashed onto the device)
  docs/               — the vendored REFERENCE.md + images used by README
```

## Availability

The pi bridge is part of this project: `pi install ./bridges/pi` and it runs
wherever the OS has a BLE stack (BlueZ on Linux). The upstream Claude desktop
app is the restricted case — its BLE bridge appears only in developer mode
(**Help → Troubleshooting → Enable Developer Mode**), it isn't an officially
supported product feature, and it filters on an advertise name this firmware
no longer uses. Availability for other agent bridges varies — see
[BRIDGES.md](BRIDGES.md).
