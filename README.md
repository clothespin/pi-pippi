# pi-pippi

> Forked from
> [anthropics/claude-desktop-buddy](https://github.com/anthropics/claude-desktop-buddy)
> and generalized to support multiple coding agents, not just Claude.

A hardware desk pet for coding agents. It sleeps when nothing is happening,
wakes when your sessions start, and gets visibly impatient when an approval
prompt is waiting — so you answer it from across the room instead of running
back to the keyboard. Your agent keeps working on the same question in the
terminal; the first answer wins.

## See it work

One scripted tour of the hardware — every animated state, the provider marks,
the approval dialog, the activity lamps, and every event sound recorded on the
timeline. This is what to expect when you download it.

<div align="center">
  <video src="demo.webm" controls width="640"></video>
</div>

The reel is captured from the device itself, not rendered.

## Get running

You need an [M5Stack board](#which-board) and a Linux or macOS machine with
Bluetooth and the [pi](https://github.com/earendil-works/pi) coding agent.

1. **Flash the device** (once) from the
   [firmware repository](https://github.com/clothespin/pippi-m5stack):

   ```bash
   pio run -e m5stack-core2 -t upload   # or -e m5stick-s3
   ```

2. **Install the bridge** into pi:

   ```bash
   pi install npm:@clothespin/pi-pippi   # or: pi -e npm:@clothespin/pi-pippi for one session
   ```

3. **Pair them**: press any button to wake the device, then in pi —

   ```
   /pippi scan
   /pippi connect AA:BB:CC:DD:EE:FF
   ```

   The device shows a 6-digit passkey when the OS asks to pair; enter it and
   trust the device in your Bluetooth settings, or later connections are
   refused. That's it — the pet now follows your sessions and reconnects on
   its own whenever both sides are awake.

## Configure it

On the device:

| Press | Does |
| --- | --- |
| **A** | next screen (home · pet · stats) |
| **B** | scroll the transcript / next page |
| **C** or **hold A** | open the menu |
| tap *approve* / *deny* (Core2) | answer a prompt from the touch panel |

Settings toggle sound, Bluetooth, the clock, and the character. A face-down
pet naps and refills its energy; a shake makes it dizzy.

From pi:

| Command | Does |
| --- | --- |
| `/pippi status` | link, battery, encryption, tokens, last snapshot |
| `/pippi approvals <policy>` | which actions ask you: `off` · `dangerous` · `all` · `tirith` |
| `/pippi tag <name>` | what this window is called on the pet |
| `/pippi name <pet>` / `/pippi owner <name>` | rename the pet / say whose desk it is |
| `/pippi push <folder>` | stream a new character pack to the device |
| `/pippi on` / `off` | silence the bridge without unloading it |
| `/pippi forget` | unpair and stop auto-connecting |

Full list: [bridges/pi/README.md](bridges/pi/README.md).

## Make it yours

The pet ships as **bufo** (a toad). Menu → *next pet* cycles the eighteen
built-in ASCII characters; drag a GIF character pack folder onto the bridge
(or `/pippi push`) to switch to a custom one live —
`characters/bufo/` is a working example to copy. Sounds a pack can carry,
sizing rules, and the `align` box are in
[the pack reference](DEVELOPMENT.md#gif-pets).

## Which board

| Board | Panel | Input |
| ----- | ----- | ----- |
| **M5StickS3** | 135×240 portrait ST7789V2 | A, B |
| **M5Stack Core2** | 320×240 landscape ILI9341 + capacitive touch | A, B, C, touch |

Both run the same firmware and the same protocol; the Core2 adds touch and a
front status LED.

## If something is off

- **Not found in `/pippi scan`** — wake it (any button press) and check
  settings → bluetooth is on.
- **Pairs, then refuses to connect** — the device must be *trusted* in your
  OS Bluetooth settings, not just paired.
- **Pet looks asleep while sessions run** — `/pippi status` shows whether the
  bridge is linked and what the last snapshot said.
- **Reset everything from the device** — hold A → settings → reset → factory
  reset → tap twice.

## Where to look for more

| Document | What it answers |
| --- | --- |
| [bridges/pi/README.md](bridges/pi/README.md) | every `/pippi` command and the BlueZ setup |
| [DEVELOPMENT.md](DEVELOPMENT.md) | the deep dive: input state machine, the seven states, the provider mark, activity lamps, LED, pack plumbing, readback |
| [docs/REFERENCE.md](docs/REFERENCE.md) | the complete wire protocol — build your own bridge or device (owned by [the firmware repo](https://github.com/clothespin/pippi-m5stack/blob/main/REFERENCE.md), vendored here by hash) |
| [BRIDGES.md](BRIDGES.md) | which agents are compatible today and how to add a new bridge |
| [pippi-m5stack](https://github.com/clothespin/pippi-m5stack) | firmware source, tools, hardware roadmap, release gates |
| [CONTRIBUTING.md](CONTRIBUTING.md) | how this repo takes (or doesn't take) contributions |

## License

See [LICENSE](LICENSE).
