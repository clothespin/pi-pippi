# Changelog

## 0.1.0 - 2026-12-02

First public release of the pi bridge for the pippi desk pet.

- `/pippi scan` / `/pippi connect` pair a pet over Bluetooth (Nordic UART).
- Session activity — idle, busy, attention, completed — streams to the device.
- Risky tool calls raise an approval on the pet; A answers yes, B no, and
  the first answer across windows wins.
- `/pippi approvals off|dangerous|all`, `/pippi name`, `/pippi tag`,
  `/pippi push` (character packs), `/pippi status`.
- Custom character packs flash over BLE or USB (`flash_character.py`).
