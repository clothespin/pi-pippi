#!/usr/bin/env python3
"""Fetch the mark each model provider publishes for itself, into assets/logos/.

    python3 tools/fetch_logos.py            # everything not already on disk
    python3 tools/fetch_logos.py --force
    python3 tools/fetch_logos.py --only anthropic ollama

Nothing here draws, resizes, or edits a mark. The point of the directory is
provenance, so the fetch is the only transformation these files get: the bytes
come off the network and into a file whose size is recorded in SOURCES.json.
The shrink into a 56-pixel badge happens in make_badges.py, where it is
repeatable, and a hand-tuned master would hide a decision nobody could redo.

Two rules about which sources are allowed in, and why they are strict:

* A slug on the Simple Icons list is a mark the project itself published for
  exactly this purpose -- developers labelling which service a thing talks to.
  That is the use we have. A logo found by searching a brand-assets aggregator
  is not the same consent, and a random blog's copy of it may be a stale or
  distorted version of it besides, so those are refused; the `why` field records
  the source that was rejected instead of quietly dropping it.
* A project name is not a trademark search. `strata` is a common word and
  several things answer to it, so an entry naming its repo is a claim about
  provenance, not a conclusion. Each entry has to be read off the project's own
  page by a person before it ships.

Marks that fail to fetch are left out, and the firmware draws its fallback for
them: a square coloured from a hash of the provider's name with its initial on
top. That is the designed path, not a degraded one, so a 404 here costs a
generic badge and nothing else.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "assets" / "logos"
MANIFEST = OUT / "SOURCES.json"

# How the mark is allowed to be used, recorded per file so the judgement travels
# with the asset instead of living in a commit message nobody re-reads.
USE = {
    "simple-icons": (
        "published by the project itself for developers to label the service; "
        "used here to show which provider a session is running"
    ),
    "project-brand": (
        "brand asset published in the project's own repository, for use in "
        "interfaces that identify it"
    ),
    "commons": (
        "file hosted on Wikimedia Commons, whose file page carries the mark's own "
        "terms; used to identify the company that owns the account being used"
    ),
    "org-avatar": (
        "the organization's own avatar; its identity as a mark is unconfirmed, "
        "so a person should check it before this ships"
    ),
}


class Entry(dict):
    """A mark to fetch. `urls` are tried in order; the first to answer wins."""


# key -> the provider id (pi's `model.provider`, or the engine's binary name) and
# where its mark comes from. The `key` is what make_badges.py names the bitmap
# after, and what the firmware table looks up, so it stays stable even if the
# source URL changes.
SOURCES: list[Entry] = [
    # ---- hosted model providers -------------------------------------------------
    Entry(key="anthropic", provider="anthropic", kind="simple-icons", slug="anthropic",
          urls=["https://cdn.simpleicons.org/anthropic"]),
    Entry(key="google", provider="google", kind="simple-icons", slug="google",
          urls=["https://cdn.simpleicons.org/google"]),
    Entry(key="meta", provider="meta", kind="simple-icons", slug="meta",
          urls=["https://cdn.simpleicons.org/meta"]),
    Entry(key="mistral", provider="mistral", kind="simple-icons", slug="mistralai",
          urls=["https://cdn.simpleicons.org/mistralai"]),
    Entry(key="deepseek", provider="deepseek", kind="simple-icons", slug="deepseek",
          urls=["https://cdn.simpleicons.org/deepseek"]),
    Entry(key="qwen", provider="qwen", kind="simple-icons", slug="qwen",
          urls=["https://cdn.simpleicons.org/qwen"]),
    Entry(key="moonshot", provider="moonshot", kind="simple-icons", slug="moonshotai",
          urls=["https://cdn.simpleicons.org/moonshotai"]),
    Entry(key="minimax", provider="minimax", kind="simple-icons", slug="minimax",
          urls=["https://cdn.simpleicons.org/minimax"]),
    # OpenAI left Simple Icons in 2025, so its published SVG is fetched from
    # Wikimedia, where the file page carries the trademark terms.
    Entry(key="openai", provider="openai", kind="commons", slug="OpenAI logo 2025 (symbol).svg",
          urls=["https://commons.wikimedia.org/wiki/Special:FilePath/OpenAI%20logo%202025%20(symbol).svg"]),
    Entry(key="xai", provider="xai", kind="commons", slug="XAI Logo.svg",
          urls=["https://commons.wikimedia.org/wiki/Special:FilePath/XAI%20Logo.svg"]),

    Entry(key="strata", provider="strata", kind="project-brand", slug="Niko1221/Strata",
          urls=["https://raw.githubusercontent.com/Niko1221/Strata/main/app/host/public/brand/strata-mark-dark.svg"]),

    # ---- local inference engines ------------------------------------------------
    Entry(key="ollama", provider="ollama", kind="simple-icons", slug="ollama",
          urls=["https://cdn.simpleicons.org/ollama"]),
    Entry(key="vllm", provider="vllm", kind="simple-icons", slug="vllm",
          urls=["https://cdn.simpleicons.org/vllm"]),
    Entry(key="huggingface", provider="huggingface", kind="simple-icons", slug="huggingface",
          urls=["https://cdn.simpleicons.org/huggingface"]),
    Entry(key="lmstudio", provider="lmstudio", kind="simple-icons", slug="lmstudio",
          urls=["https://cdn.simpleicons.org/lmstudio"]),
    Entry(key="sglang", provider="sglang", kind="org-avatar", slug="sgl-project",
          urls=["https://github.com/sgl-project.png?size=240"]),
    # No mark of its own that we could find: llama.cpp publishes model logos for
    # others and none for itself, and the ggml-org avatar is the organisation's
    # photo rather than the server's mark. Deliberately absent, so the badge is
    # generated and nobody mistakes a photograph for llama.cpp's logo.
]


def fetch(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "m5stack-desktop-buddy badge build"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read()


def ext_for(url: str, blob: bytes) -> str:
    # Trust the bytes over the URL: a redirect can hand back a PNG behind an SVG
    # looking path, and a bitmap mislabelled as one is how a converter fails
    # three steps later.
    if blob.startswith(b"<svg") or b"<svg" in blob[:4096]:
        return ".svg"
    if blob.startswith(b"\x89PNG"):
        return ".png"
    if blob.startswith(b"\xff\xd8"):
        return ".jpg"
    return ".bin"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true", help="re-download even if the file is present")
    ap.add_argument("--only", nargs="*", help="keys to fetch")
    args = ap.parse_args()

    manifest = json.loads(MANIFEST.read_text()) if MANIFEST.exists() else {"entries": {}}
    OUT.mkdir(parents=True, exist_ok=True)
    wanted = set(args.only) if args.only else None
    results: list[tuple[str, str]] = []

    def one(entry: Entry) -> tuple[str, str]:
        key = entry["key"]
        if wanted and key not in wanted:
            return key, "skipped"
        existing = manifest["entries"].get(key, {})
        if not args.force and existing.get("status") == "ok":
            path = OUT / existing["file"]
            if path.exists() and path.stat().st_size == existing["bytes"]:
                return key, "have"
        for url in entry["urls"]:
            try:
                blob = fetch(url)
            except (urllib.error.URLError, OSError) as error:
                reason = getattr(error, "reason", error)
                code = getattr(error, "code", "")
                detail = f"{code or reason}"
                prev = manifest["entries"].get(key, {})
                manifest["entries"][key] = {**prev, "status": "error", "url": url,
                                            "detail": str(detail), "at": now()}
                continue
            if len(blob) < 40:
                manifest["entries"][key] = {"status": "error", "url": url,
                                            "detail": f"only {len(blob)} bytes", "at": now()}
                continue
            name = f"{entry['key']}{ext_for(url, blob)}"
            (OUT / name).write_bytes(blob)
            manifest["entries"][key] = {
                "status": "ok",
                "file": name,
                "provider": entry["provider"],
                "kind": entry["kind"],
                "slug": entry.get("slug", ""),
                "url": url,
                "bytes": len(blob),
                "sha256": hashlib.sha256(blob).hexdigest(),
                "use": USE[entry["kind"]],
                "at": now(),
            }
            return key, "fetched"
        return key, "failed"

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        for key, status in pool.map(one, SOURCES):
            results.append((key, status))

    MANIFEST.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    for key, status in sorted(results):
        if status not in ("have", "skipped"):
            print(f"  {key:<12} {status:<8} {manifest['entries'][key].get('detail', '') or manifest['entries'][key].get('file', '')}")
    got = sum(1 for _, s in results if s in ("ok", "have", "fetched"))
    print(f"{got} marks on disk, {len(SOURCES)} in the list")
    return 0


def now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


if __name__ == "__main__":
    sys.exit(main())
