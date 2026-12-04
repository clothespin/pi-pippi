# pi-pippi BLE Protocol

This is the wire protocol a **bridge** (a desktop app or CLI that watches
a coding agent) speaks to a **pippi device** (this firmware or any
compatible reimplementation) over Bluetooth LE. The protocol is
agent-neutral — it describes session counts, permission prompts, and
transcript snippets, without caring whether the underlying agent is
Claude, Codex, Aider, Cursor, Cline, or anything else.

You don't need anything from this repository to implement it. Any device
that can advertise the Nordic UART Service and parse newline-delimited
JSON will work: Arduino, ESP32, nRF52, a Raspberry Pi with a BLE dongle.

See [BRIDGES.md](BRIDGES.md) for the current list of bridges and the state
of each integration.

## Enabling a bridge

Each bridge has its own enable flow. The one that ships with this firmware is
the [pi](https://github.com/clothespin/pi-pippi/tree/main/bridges/pi) extension:

```bash
pi install ./bridges/pi     # then /pippi scan, /pippi connect <address>
```

It filters on the NUS service UUID, saves the device, and reconnects on the
next session. See
[bridges/pi/README.md](https://github.com/clothespin/pi-pippi/tree/main/bridges/pi/README.md)
for the radio setup (BlueZ over D-Bus, spoken in `bluez.ts`).

For the upstream Claude desktop app (macOS and Windows):

1. **Help → Troubleshooting → Enable Developer Mode** — adds a
   **Developer** menu to the menu bar.
2. **Developer → Open Hardware Buddy…** — opens the pairing window.
3. Click **Connect** and pick your device from the scan list. The OS will
   prompt for Bluetooth permission on first use. Its filter looks for
   `Claude-XXXX`, so this firmware only shows up if built with that prefix.

Once paired the bridge auto-reconnects in the background; you only need
the window open for initial pairing, the stats panel, or the folder drop
target.

## Transport

**BLE Nordic UART Service** (the de-facto serial-over-BLE standard):

|                               | UUID                                   |
| ----------------------------- | -------------------------------------- |
| Service                       | `6e400001-b5a3-f393-e0a9-e50e24dcca9e` |
| RX (bridge → device, write)   | `6e400002-b5a3-f393-e0a9-e50e24dcca9e` |
| TX (device → bridge, notify)  | `6e400003-b5a3-f393-e0a9-e50e24dcca9e` |

Advertise a device name with a short, stable prefix that identifies your
firmware family, followed by a few bytes of your BT MAC so multiple
devices stay distinguishable in the picker. This reference firmware
advertises as `Pi-XXXX` (this fork's shipped bridge is pi's); earlier
revisions used `Claude-XXXX` so the Claude desktop app's device filter
would list it. Bridges should prefer the NUS service UUID for
filtering, not the name.

Everything on the wire is UTF-8 JSON — one object per line, terminated
with `\n`. The bridge reassembles multi-packet lines on its end
(notifications fragment at the MTU boundary, just send the bytes). Your
device needs to do the same: accumulate bytes until you see `\n`, then
parse.

## Heartbeat snapshot

The bridge sends a heartbeat snapshot whenever something changes, plus a
keepalive every 10 seconds:

```json
{
  "total": 3,
  "running": 1,
  "waiting": 1,
  "msg": "approve: Bash",
  "entries": ["10:42 git push", "10:41 yarn test", "10:39 reading file..."],
  "tokens": 184502,
  "tokens_today": 31200,
  "ctx": 63,
  "prefill": 812,
  "decode": 47,
  "usage": {
    "meters": [
      { "tag": "7d*", "pct": 9 },
      { "tag": "7d",  "pct": 38 },
      { "tag": "5h",  "pct": 85 }
    ],
    "low": 5
  },
  "provider": "anthropic",
  "prompt": {
    "id": "req_abc123",
    "tool": "Bash",
    "hint": "rm -rf /tmp/foo",
    "tag": "m5sta"
  }
}
```

| Field          | Meaning                                                                           |
| -------------- | --------------------------------------------------------------------------------- |
| `total`        | Count of all sessions                                                             |
| `running`      | Sessions actively generating                                                      |
| `waiting`      | Sessions blocked on a permission prompt                                           |
| `completed`    | A session finished. Drives the celebrate animation; defaults to false, so send it again to keep celebrating — a completion is an event, not a state |
| `msg`          | One-line summary suitable for a small display                                     |
| `entries`      | Transcript lines, **newest first**, at most `TamaState::TRANSCRIPT_MAX` (14) of them, each 91 bytes — the same depth as the pane, `TRANSCRIPT_ROWS` in `src/board.h`. The bridge tail-drops the oldest to fit the line budget, so the pane never loses the news |
| `tokens`       | Cumulative output tokens since the bridge started                                 |
| `tokens_today` | Output tokens since local midnight (persisted, survives restart)                  |
| `ctx`          | Optional. Context window in use, 0-100. Omitted when unknown — see below          |
| `prefill`      | Optional. Prompt tokens/second, measured by the bridge                            |
| `decode`       | Optional. Output tokens/second, measured by the bridge                            |
| `phase`        | Optional. `"prefill"` or `"decode"` — which half of a response is in flight *now*, as opposed to the two rates above, which are history. Drives the status LED's two breathing rates and the two lamps between the pet and its mark. Absent means nothing is in flight: both lamps go dim, they do not hold the last phase |
| `event`        | Optional. `"tool_ok"` or `"tool_fail"` — a tool call that just finished. One loop of celebrate or dizzy, an edge rather than a state: the bridge clears it after the snapshot that carried it, so a keepalive cannot replay the gag. Absent means no call finished; older firmware ignores the key and celebrates only on `completed` |
| `usage`        | Optional. Provider allowance and balance, one meter per counter — see below       |
| `provider`     | Optional. Who is answering, as a badge key: lower case, no punctuation, at most 15 bytes. The device draws that provider's mark beside the pet, or a square coloured from a hash of the key with the key's initial on it when it has no mark for it. Absent means no provider and clears the badge — it does not mean "unchanged", any more than an absent `prompt` means the last question is still being asked |
| `time`         | Optional. `[epoch_sec, tz_offset_sec]`. Sets the panel's clock, and nothing else: a snapshot carrying `time` is applied and returns, which is why a bridge may send that one key on its own |
| `prompt`       | Only present when a question needs a decision. The `id` is what you echo back; the optional `kind` field and its payload say what kind of question it is — see Question kinds below |

A few useful derived signals: `running > 0` means at least one session is
actively generating, `waiting > 0` means a permission prompt is blocking,
and `total == 0` means nothing is open. `tokens_today` resets at local
midnight if you want a daily counter.

`ctx` is the share of the context window a session has spent, which the pet
draws as its "ctx" gauge. Send nothing when the number is not known (before
the first model response, or right after a compaction) rather than sending 0:
absent renders as "n/a", while a 0 reads as a window nobody has used.

`usage` is what the account behind the session has left. It is a list because one
account rarely has one counter: a Claude subscription has a five-hour window, a
seven-day window, and a second seven-day window scoped to one model family, and a
single gauge for those would have to average things that reset on different clocks.
Each meter is drawn as its own row under the tag it carries, so the bridge chooses
short labels ("5h", "7d", "7d*") and the device never has to name a window it was
never told about. Meters arrive tightest first, which is what lets a panel with room
for one show the one that matters.

A meter is either a percentage of what is *left* against a ceiling — drawn as cells
that drain, the opposite direction to `ctx`, which fills — or money, in integer minor
units, where `left` and `used` may appear on their own because an API key with no
spending cap genuinely has a spend and no balance. Send only what the provider
actually reported: an absent figure stays absent on the panel rather than being drawn
as zero, and a meter with neither a percentage nor money is dropped. Omit `usage`
entirely, or send no usable meters, and the pet draws no rows at all — which is how
"this session has nothing to report" travels, as distinct from "the account is
empty".

`usage.low` is the percentage below which a bar blinks to be noticed from across a
room. It is sent with the data rather than configured on the pet because it is a
judgement about the account, and the person making it is at the keyboard. Absent
means 5.

`provider` names who is answering, and the pet wears their mark. It is a key, not a
display name: lower case, punctuation stripped, 15 bytes, so `Hugging Face`,
`hugging-face` and `HUGGINGFACE` are one badge and two spellings of the same local
server cannot be two colours. A bridge may map a name it knows to a mark — pi sends
`openai-codex` and `Kimi For Coding` as `openai` and `moonshot` — and a name it does
not send through as it comes, which the device draws as a square whose colour is a
hash of the key with the key's initial on it. No art is required of a bridge: an
unrecognised key is a correct badge, and a wrong one is a claim about somebody's
account. Clamp before you send, because the hash is taken over what arrives.

`prompt.tag` names the session that is asking, for the case where several agent
windows share one pet and the person at the buttons needs to know whose `rm` they
are approving. It is optional and bounded: 7 printable ASCII characters, no
whitespace, no ellipsis — the device draws it inline beside its approval timer on
a 240px panel, where a non-ASCII character is a hole in the font. A bridge that
sends no tag, or one that sanitizes to nothing, gets an approval line exactly as
it looked before the field existed. Nothing about the decision depends on it, and
two sessions showing the same tag is a labeling problem, not a protocol one.

### Question kinds

A `prompt` is a question, and the protocol has three kinds of them. The first is
the original: an approval, yes/no. The other two let a bridge ask the human at
the pet for anything it would otherwise ask in a terminal — a choice among
alternatives, or a number.

```json
{ "prompt": { "id": "req_abc123", "tool": "Bash", "hint": "rm -rf /tmp/foo", "tag": "m5sta" } }
{ "prompt": { "id": "req_def456", "kind": "select", "tool": "Tirith", "hint": "sudo apt install foo", "options": ["Approve", "Deny"] } }
{ "prompt": { "id": "req_ghi789", "kind": "number", "tool": "Retries", "hint": "how many attempts?", "min": 1, "max": 10, "value": 3, "step": 1, "unit": "tries" } }
```

- **`kind` absent is `confirm`** — the approval shape, byte for byte what the
  protocol was before kinds existed. A v1 bridge and v1 firmware keep working
  untouched, and a bridge that only ever asks yes/no never sends the field.
- **`select`** carries `options`: the alternatives in cycle order, at most 6 of
  them, each at most 24 bytes (a bridge clamps before sending; a list of one is
  a statement, not a question, and degrades to a confirm). `defaultIndex` is
  optional and 0-based: where the cursor starts.
- **`number`** carries `min`, `max`, `value` (the current setting), `step`
  (integer, ≥ 1), and an optional `unit` of at most 8 bytes drawn beside the
  value. The device steps the value; a fraction is a slider the panel cannot
  represent yet.

**Firmware gate:** drawing a `select` or a `number` and answering it with
`choice`/`value` requires firmware **0.2.0+**. The pi bridge gates on the
version the panel reports in its status ack and asks those questions in the
terminal instead of sending them to a panel that cannot cycle them; an unknown
version is "cannot", not "compatible". Bridges for other agents should do the
same — a list drawn on a panel whose buttons say yes/no is a question nobody
can answer correctly.

If you don't receive a snapshot for ~30 seconds, treat the connection as
dead.

## Turn events

Each completed turn also fires a one-shot event containing the raw
content array — text blocks, tool calls, and any other content from the
message. Events that serialize larger than 4KB are dropped (measured in
UTF-8 bytes, not character count). The content array shape follows the
Anthropic SDK convention; bridges for other agents should map their
native format into this shape (or omit turn events if they can't).

```json
{
  "evt": "turn",
  "role": "assistant",
  "content": [{ "type": "text", "text": "..." }]
}
```

## Permission decisions

When `prompt` is present, your device can return a response. Send one of:

```json
{"cmd":"permission","id":"req_abc123","decision":"once"}
{"cmd":"permission","id":"req_abc123","decision":"deny"}
```

The `id` must match `prompt.id` exactly. The bridge forwards this to the
agent's permission subsystem: `"once"` approves the tool call, `"deny"`
rejects it.


A `select` question is answered with the option the human settled on, and a
`number` question with the value they settled on:

```json
{"cmd":"permission","id":"req_def456","decision":"choice","index":1}
{"cmd":"permission","id":"req_ghi789","decision":"value","value":7}
```

`index` is 0-based over the `options` array the bridge sent (the clamped one —
an index past its end is ignored, not wrapped). `value` is read as a number and
clamped into the question's `min`/`max`. A decision that does not fit the open
question's kind — a `choice` for a confirm, an index past the list — is ignored
and the question stays open: a press that vanishes silently is worse than a late
one, so the bridge logs it.

Button semantics for firmware, on top of the existing NEXT/ACT vocabulary
(BtnA = NEXT, BtnB = ACT, and the Core2's third button and touch follow the same
mapping):

- **confirm**: NEXT answers `once`, ACT answers `deny` — unchanged.
- **select**: NEXT cycles the highlighted option (wrapping), ACT answers the
  highlighted one with `choice`. The screen draws `i/N` beside the option so the
  human knows which press they are making.
- **number**: NEXT steps the value up by `step` (wrapping from `max` to `min`),
  ACT answers with `value`. A long-press of NEXT stepping down is the natural
  third direction where the board has the gesture.

The prompt's own timeout still settles the question on the bridge's schedule:
an unanswered question ends as unanswered, on the device and in the bridge alike.

## One-shot on connect

Time sync (epoch seconds + timezone offset in seconds):

```json
{ "time": [1775731234, -25200] }
```

Owner name (the user's first name from their account):

```json
{ "cmd": "owner", "name": "Felix" }
```

## Commands and acks

Any command the bridge sends with a `cmd` field expects a matching ack:

```json
{ "ack": "<same as cmd>", "ok": true, "n": 0 }
```

Set `ok:false` and optionally `error:"..."` if you couldn't do it. `n` is a
generic counter (e.g. bytes written for chunk acks, otherwise 0).

| Command                          | Payload                  | Ack you send back            |
| -------------------------------- | ------------------------ | ---------------------------- |
| `{"cmd":"status"}`               | —                        | see Status response below    |
| `{"cmd":"name","name":"Clawd"}`  | sets device display name | `{"ack":"name","ok":true}`   |
| `{"cmd":"owner","name":"Felix"}` | sets owner name          | `{"ack":"owner","ok":true}`  |
| `{"cmd":"demo"}`                 | toggles, or `"on":true/false` sets | `{"ack":"demo","ok":true,"n":1}` — `n` is the new state |
| `{"cmd":"snd","name":"prompt"}`  | one event sound by name  | `{"ack":"snd","ok":true,"n":0}` — `n` is the enum id, `ok:false` unknown name |
| `{"cmd":"baud","rate":2000000}`  | console line rate (115200, 230400, 460800, 921600, 1000000, 2000000) | `{"ack":"baud","ok":true,"n":2000000}` — the ack leaves at the **old** rate, `n` names the new one; `ok:false` off-list. 115200 on every boot |
| `{"cmd":"unpair"}`               | erase stored BLE bonds   | `{"ack":"unpair","ok":true}` |

**Status response.** The bridge polls this every couple of seconds to
populate its stats panel:

```json
{
  "ack": "status",
  "ok": true,
  "data": {
    "name": "Clawd",
    "owner": "Felix",
    "sec": true,
    "version": "1.2.0",
    "build": "1.2.0 (v1.2.0-5-g2c3f53a)",
    "bat": { "pct": 87, "mV": 4012, "mA": -120, "usb": true },
    "sys": { "up": 8412, "heap": 84200 },
    "stats": { "appr": 42, "deny": 3, "vel": 8, "nap": 12, "lvl": 5 }
  }
}
```

You can omit fields you don't have. `bat.mA` negative means charging.
`version` is the release stamp and `build` names the exact commit within it;
report both — a bridge may refuse a panel older than its
`min_firmware_version` (see Compatibility).

## Folder push

A bridge may expose a drop target that streams the flat contents of a
folder to your device. The transport is content-agnostic: GIFs, config
blobs, firmware images, whatever you want under 1.8MB total.

```
bridge:  {"cmd":"char_begin","name":"bufo","total":184320}
device:  {"ack":"char_begin","ok":true}

bridge:  {"cmd":"file","path":"manifest.json","size":412}
device:  {"ack":"file","ok":true}
bridge:  {"cmd":"chunk","d":"<base64>"}
device:  {"ack":"chunk","ok":true,"n":<bytes_written_so_far>}
         ...repeat chunk until file is done...
bridge:  {"cmd":"file_end"}
device:  {"ack":"file_end","ok":true,"n":<final_size>}

         ...repeat file/chunk/file_end for each file...

bridge:  {"cmd":"char_end"}
device:  {"ack":"char_end","ok":true}
```

The bridge sends every regular file in the folder (no recursion, dotfiles
skipped), base64-encodes each chunk, and waits for each ack before
sending the next. You decode and append; the protocol is sequential so
you don't need to buffer whole files.

`char_begin.name` is whatever the folder is called, unless the folder
contains a `manifest.json` with a `"name"` field, in which case that
wins.

If your device doesn't want pushed files, don't ack `char_begin`. The
bridge times out after a few seconds and tells the user it failed.

## Security and pairing

A bridge may connect whether or not your device requests link encryption,
but transcript snippets and tool-call hints flow over this link, so an
unencrypted device is sniffable by anyone in radio range with a cheap
nRF dongle. You should require **LE Secure Connections bonding**: mark
your NUS characteristics (and the TX CCCD) as encrypted-only and
advertise DisplayOnly IO capability. The first GATT access then triggers
OS pairing — the bridge prompts the user for the 6-digit passkey your
device displays — and the link is AES-CCM-encrypted from then on.
Reconnects reuse the stored LTK without re-prompting.

Bridges are expected to support both encrypted and unencrypted devices.
Two protocol hooks tie into pairing:

- Include `"sec": true` in your status ack's `data` once the link is
  encrypted (or `false`/omit it if you don't bond).
- Handle `{"cmd":"unpair"}` by erasing your stored bonds. The bridge
  sends this when the user clicks **Forget**, so the next pairing shows
  a fresh passkey. Ack it like any other command.

When the two sides disagree about the key, nothing in user space can repair
it: the panel has thrown away its long-term key, the host keeps offering the
old one, and every `Connect` is refused at the instant pairing starts. From the
desk that is indistinguishable from a link that will not stay up, except that
the panel prints a six-digit passkey nobody is waiting at. The pi bridge
therefore stops dialing on `org.bluez.Error.AuthenticationFailed` and the
rejected/cancelled variants, and says the one command that fixes it
(`bluetoothctl remove <address>`, pair, type the passkey) instead of walking a
retry ladder forever. A key press dials again, so stopping costs nothing once
the bond has actually been removed.

If you accept the folder-push protocol, validate `file.path` before
writing — the bridge sends whatever filenames are in the dropped folder,
so reject `..` and absolute paths unless your filesystem holds nothing
you'd mind overwritten.

## Compatibility

The wire contract is versioned by release, not by device: every firmware
speaking this protocol — this repo's M5Stack build or a port to another
board — implements the same fields and commands. The handshake is one-way
and rides the existing `status` poll:

1. The bridge pairs and sends `{"cmd":"status"}` as its first command after
   connecting (it already polls every couple of seconds; the first ack is the
   handshake).
2. The device answers with `data.version` (and `data.build`). A device that
   predates the field simply omits it — `version` is optional like the rest.
3. The bridge compares `version` against its own `min_firmware_version`
   constant and refuses to drive a panel older than it: a clear error naming
   both versions, instead of a field silently doing nothing.

Bumps follow the rule: patch for fixes, minor for additive fields (old devices
ignore them), major for anything that changes what an existing field means.
A bridge declares the minimum it has tested; it does not guess at future
major versions.

## Availability

The pi bridge is part of this project and has no such restriction. The
upstream Claude BLE bridge is only available when the desktop apps are in
developer mode (**Help → Troubleshooting → Enable Developer Mode**). It's
intended for makers and developers and isn't an officially supported
product feature. Availability for other agent bridges varies — see
[BRIDGES.md](BRIDGES.md).
