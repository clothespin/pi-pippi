#!/usr/bin/env bash
#
# The release gate for the pi bridge, and the only thing allowed to bump its
# version.
#
#   scripts/release.sh                      same as --check
#   scripts/release.sh --check              verify the tree, change nothing
#   scripts/release.sh --bump patch|minor|major
#                                          bump, check, commit, tag. Does not push.
#
# What is in here is only ever a check this repository needed. Every gate below
# corresponds to something that has actually been wrong on this project, and each
# one says so, because a gate nobody remembers why it exists is a gate somebody
# deletes. It builds nothing new and uploads nothing: putting a build on a panel is
# a human decision, since a bad build on a desk pet makes no sound.
#
# The firmware's gate lives in the pippi-m5stack repository. The version equality
# that once bound the two is gone with the split: each repo tags on its own
# cadence, and the wire contract (REFERENCE.md, owned there) states the
# compatibility handshake this bridge implements instead.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
ROOT=$PWD

fails=0
# The log of whichever step complained, which is the only one worth naming at the end.
# Listing every step's log turns a failure report into a search.
FAIL_LOGS=()
LOG=/dev/null
_step_logged=0
ok()  { printf '  ok    %s\n' "$1"; }
# A failure explains itself where it happened, in the output of the command that
# caused it -- a gate that says "npm test" and points at a log path is a gate that
# makes me run it again by hand. Once per step, because the second complaint from a
# step is never the interesting one.
bad() {
  printf '  FAIL  %s\n' "$1"; fails=$((fails + 1))
  if (( ! _step_logged )) && [[ $LOG != /dev/null && -s $LOG ]]; then
    tail -25 "$LOG" | sed 's/^/        /'; _step_logged=1
    FAIL_LOGS+=("$LOG")
  fi
}
step() {
  _step_logged=0
  if [[ $1 != done ]]; then printf '\n\033[1m%s\033[0m\n' "$1"; fi
  LOG=$(mktemp "${TMPDIR:-/tmp}/pippi-bridge-release-XXXXXX"); KEEP_LOGS+=("$LOG")
}
run()  { printf '$ %s\n' "$*" >> "$LOG"; }

die() { printf '\033[31m%s\033[0m\n' "$1" >&2; exit 1; }

file_version() { node -p "require('./bridges/pi/package.json').version"; }

# The TypeScript baseline: the errors that exist today, so that any new one fails
# and any fixed one makes this script say so. Not a way to make the check pass --
# a way to make it stop lying about improving. Delete a line here only by fixing it.
TSC_BASELINE='usage.ts(470,30): error TS2322: Type '"'"'number'"'"' is not assignable to type '"'"'string'"'"'.
usage.ts(566,49): error TS2322: Type '"'"'{}'"'"' is not assignable to type '"'"'string'"'"'.
usage.ts(650,20): error TS2564: Property '"'"'now'"'"' has no initializer and is not definitely assigned in the constructor.'

check() {
  local t0; t0=$(date +%s)
  LOG=$(mktemp); KEEP_LOGS=("$LOG")

  step "Tree"
  # The session note stays out of the repository on purpose -- it is a briefing for
  # whoever works here next, not something to install -- and a gate that fails on it
  # is a gate that gets ignored, which is worse than one that is missing.
  local dirty
  dirty=$(git status --porcelain | grep -v '^?? HANDOFF\.md$' || true)
  if [[ -n $dirty ]]; then
    bad "working tree is not clean — a release is built from a commit, not a moment"
    echo "$dirty" | sed 's/^/        /'
  else
    ok "clean, on $(git rev-parse --abbrev-ref HEAD) at $(git rev-parse --short HEAD)"
  fi

  local bv; bv=$(file_version)

  step "Vendored"
  # docs/REFERENCE.md is a copy of the contract owned by pippi-m5stack, where
  # the parser lives and the Wire gate checks it field-by-field. This gate
  # catches the drift that is visible from here: someone editing the vendored
  # copy in place, pretending this repo owns the protocol. Re-vendor by copying
  # the firmware's file and recording its hash together, in one commit.
  local want got
  want=$(cat docs/REFERENCE.sha256)
  got=$(sha256sum docs/REFERENCE.md | cut -d' ' -f1)
  if [[ $want == "$got" ]]; then
    ok "docs/REFERENCE.md matches docs/REFERENCE.sha256"
  else
    bad "the vendored wire contract was edited here — it is owned by pippi-m5stack; re-vendor, do not patch"
  fi

  step "Bridge"
  run "npm test"
  if (cd bridges/pi && npm test --silent) >> "$LOG" 2>&1; then
    ok "$(grep -oP '^ℹ pass \K[0-9]+' "$LOG" | tail -1) tests pass"
  else
    bad "npm test — see the tail below"
  fi
  run "tsc --noEmit"
  local tsc
  tsc=$( (cd bridges/pi && npx --no-install tsc --noEmit --strict --skipLibCheck \
          --target esnext --module nodenext --moduleResolution nodenext \
          --allowImportingTsExtensions --types node index.ts 2>&1) \
        | grep -E '\.ts\([0-9]+,[0-9]+\): error' | sed 's|.*/bridges/pi/||' | sort || true)
  if [[ $tsc == "$TSC_BASELINE" ]]; then
    ok "types: the $(echo "$TSC_BASELINE" | wc -l | tr -d ' ') known errors, and no others"
  else
    bad "types moved off the baseline"
    diff <(echo "$TSC_BASELINE") <(echo "$tsc") | sed 's/^/          /' || true
  fi

  step "Character packs"
  local pack bad_pack=0
  for manifest in characters/*/manifest.json; do
    pack=$(dirname "$manifest")
    local size; size=$(du -sb "$pack" | cut -f1)
    if (( size > 1800000 )); then
      bad "$pack: $size bytes, over the 1,800,000 LittleFS cap"; bad_pack=1
    fi
    if ! python3 - "$manifest" <<'PY' >> "$LOG" 2>&1
import json, sys
m = json.load(open(sys.argv[1]))
a = m.get("align")
if not a: sys.exit(1)
x, w, canvas = a["x"], a["w"], 96
sys.exit(0 if 0 <= x and 0 < w and x + w <= canvas else 1)
PY
    then
      bad "$pack: no usable \`align\` — the home screen centres on it, and without it the pack is laid out by its canvas"
      bad_pack=1
    fi
  done
  (( bad_pack )) || ok "$(ls -d characters/*/ | wc -l | tr -d ' ') packs under the cap, each declaring the box it paints"

  step done
  local secs=$(( $(date +%s) - t0 ))
  if (( fails )); then
    printf '\033[31m%d gate(s) failed\033[0m in %ss\n' "$fails" "$secs"
    if [[ ${#FAIL_LOGS[@]} -gt 0 ]]; then
    printf 'logs: %s\n' "${FAIL_LOGS[*]}"
  fi
    return 1
  fi
  rm -f "${KEEP_LOGS[@]}"
  printf 'ok  every gate. %s is releasable (%ss)\n' "$bv" "$secs"
}

bump() {
  local part=$1
  [[ -n $(git status --porcelain | grep -v '^?? HANDOFF\.md$' || true) ]] \
    && die "working tree is not clean — bump nothing that is not committed"
  local before after
  before=$(file_version)
  after=$(node -e '
    const [maj, min, pat] = process.argv[1].split(".").map(Number);
    const p = process.argv[2];
    console.log([p=="major"?maj+1:maj, p=="major"||p=="minor"?0:min, p=="patch"||p=="major"?0:pat+1].join("."));
  ' "$before" "$part") || die "usage: --bump patch|minor|major"

  ( cd bridges/pi && npm version "$part" --no-git-tag-version --allow-same-version=false >/dev/null ) \
    || die "npm version failed"

  echo "version $before -> $after, checking before committing..."
  if ! check; then
    ( cd bridges/pi && npm version "$before" --no-git-tag-version --allow-same-version=true >/dev/null )
    die "release $after did not pass its own gate; version rolled back to $before"
  fi

  git add bridges/pi/package.json
  git commit -q -m "chore(release): v$after

The bridge installs as this version; the firmware stamps its own in
pippi-m5stack, on its own cadence, and REFERENCE.md's Compatibility section
is where the two agree on a floor instead of an equality."
  git tag "v$after"
  echo
  echo "committed and tagged v$after. Nothing was pushed."
  echo "  git push && git push --tags"
}

case ${1:---check} in
  --check)         check ;;
  --bump)          bump "${2:-patch}" ;;
  -h|--help)       sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' ;;
  *)               die "unknown option: $1 (try --help)" ;;
esac
