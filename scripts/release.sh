#!/usr/bin/env bash
#
# The release gate for the desk buddy, and the only thing allowed to bump its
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
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
ROOT=$PWD

SKIP_PIO=${SKIP_PIO:-0}
if [[ ${CI:-} == "true" ]]; then SKIP_PIO=1; fi   # CI builds firmware in its own job

fails=0
LOG=/dev/null
_step_failed=0
ok()   { printf '  ok    %s\n' "$1"; }
bad()  { printf '  FAIL  %s\n' "$1"; fails=$((fails + 1)); _step_failed=1; }
# A failure has to explain itself where it happened. Everything a gate prints goes to
# that step's own log, and only the step that failed gets shown -- a suite that ran
# four hundred green tests before one gate complained should not spend its output
# re-reading them at me. `step done` flushes the last one.
step() {
  if (( _step_failed )) && [[ $LOG != /dev/null && -s $LOG ]]; then
    tail -25 "$LOG" | sed 's/^/          /'
  fi
  _step_failed=0
  if [[ $1 != done ]]; then printf '\n\033[1m%s\033[0m\n' "$1"; fi
  LOG=$(mktemp "${TMPDIR:-/tmp}/buddy-release-XXXXXX"); KEEP_LOGS+=("$LOG")
}
run()  { printf '$ %s\n' "$*" >> "$LOG"; }

die() { printf '\033[31m%s\033[0m\n' "$1" >&2; exit 1; }

# The version lives in two files, one per artifact, because the firmware and the
# bridge are installed by different hands onto different machines. It is still one
# release: a panel and a bridge that believe they are different versions is the pair
# of bug reports that eats a week.
file_version() {
  case $1 in
    firmware) sed -n 's/.*define BUDDY_VERSION "\(.*\)".*/\1/p' src/version.h ;;
    bridge)   node -p "require('./bridges/pi/package.json').version" ;;
  esac
}

# Every key the firmware parses off the wire, and every field the reference
# documents. Both directions matter: an undocumented field is a promise the docs
# cannot keep, and a documented one the parser dropped is a bridge still sending it.
wire_docs()  { awk '/^\| Field/{f=1;next} f && !/^\|/{exit} f' REFERENCE.md | grep -oP '^\| `\K[a-z_]+' | sort -u; }
wire_parse() { grep -oP 'doc\["\K[a-z_]+' src/data.h | sort -u; }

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
  if [[ -n $(git status --porcelain) ]]; then
    bad "working tree is not clean — a release is built from a commit, not a moment"
    git status --short | sed 's/^/          /'
  else
    ok "clean, on $(git rev-parse --abbrev-ref HEAD) at $(git rev-parse --short HEAD)"
  fi

  local fv bv
  fv=$(file_version firmware); bv=$(file_version bridge)
  if [[ $fv == "$bv" ]]; then ok "one version: $fv"
  else bad "src/version.h says $fv, bridges/pi/package.json says $bv"; fi

  step "Wire"
  local missing stale
  missing=$(comm -13 <(wire_docs) <(wire_parse))
  stale=$(comm -23 <(wire_docs) <(wire_parse))
  if [[ -z $missing && -z $stale ]]; then
    ok "$(wire_docs | wc -l | tr -d ' ') fields documented, and every one of them parsed"
  else
    [[ -n $missing ]] && { bad "parsed by the firmware, absent from REFERENCE.md: $(echo $missing | tr '\n' ' ')"; }
    [[ -n $stale   ]] && { bad "documented, no longer parsed: $(echo $stale | tr '\n' ' ')"; }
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

  step "Art"
  run "make_badges.py --verify"
  if python3 tools/make_badges.py --verify >> "$LOG" 2>&1; then
    ok "$(tail -1 "$LOG" | sed 's/^ *//')"
  else
    bad "provider art in src/provider_badges.cpp does not match what the tool builds"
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

  if [[ $SKIP_PIO != 1 ]]; then
    step "Firmware"
    run "pio run -e m5stack-core2 -e m5stick-s3"
    if pio run -e m5stack-core2 -e m5stick-s3 >> "$LOG" 2>&1; then
      grep -E '^m5(stack|ick)' "$LOG" | sed 's/^/  ok    /'
      # A capture build left in a shipping environment is a firmware that reads its
      # own panel: 119 ms of SPI stolen from the frame, and a serial port that will
      # stream the screen to anyone who asks. It must not be shippable by accident.
      local shots
      for env in m5stack-core2 m5stick-s3; do
        shots=$(strings ".pio/build/$env/firmware.bin" | grep -c '\[shot\]' || true)
        if [[ $shots != 0 ]]; then
          bad "$env firmware contains $shots capture hooks — readback belongs to -e m5stack-core2-capture"
        fi
      done
      ok "neither shipping binary can read its own panel"
    else
      bad "firmware build"
    fi
  else
    printf '\n\033[1mFirmware\033[0m\n  skipped (SKIP_PIO)\n'
  fi

  step done
  local secs=$(( $(date +%s) - t0 ))
  if (( fails )); then
    printf '\033[31m%d gate(s) failed\033[0m in %ss\n' "$fails" "$secs"
    printf 'logs: %s\n' "${KEEP_LOGS[*]}"
    return 1
  fi
  rm -f "${KEEP_LOGS[@]}"
  printf 'ok  every gate. %s is releasable (%ss)\n' "$fv" "$secs"
}

bump() {
  local part=$1
  [[ -n $(git status --porcelain) ]] && die "working tree is not clean — bump nothing that is not committed"
  local before after
  before=$(file_version bridge)
  after=$(node -e '
    const [maj, min, pat] = process.argv[1].split(".").map(Number);
    const p = process.argv[2];
    console.log([p=="major"?maj+1:maj, p=="major"||p=="minor"?0:min, p=="patch"||p=="major"?0:pat+1].join("."));
  ' "$before" "$part") || die "usage: --bump patch|minor|major"

  # Both files, or neither: sed on the one line that holds the firmware's stamp, and
  # node on the JSON so its formatting survives.
  sed -i "s/^#define BUDDY_VERSION \".*\"/#define BUDDY_VERSION \"$after\"/" src/version.h
  ( cd bridges/pi && npm version "$part" --no-git-tag-version --allow-same-version=false >/dev/null ) \
    || { sed -i "s/^#define BUDDY_VERSION \".*\"/#define BUDDY_VERSION \"$before\"/" src/version.h; die "npm version failed; firmware stamp restored to $before"; }

  echo "version $before -> $after, checking before committing..."
  if ! check; then
    sed -i "s/^#define BUDDY_VERSION \".*\"/#define BUDDY_VERSION \"$before\"/" src/version.h
    ( cd bridges/pi && npm version "$before" --no-git-tag-version --allow-same-version=true >/dev/null )
    die "release $after did not pass its own gate; both versions rolled back to $before"
  fi

  git add src/version.h bridges/pi/package.json
  git commit -q -m "chore(release): v$after

Two files, one version: src/version.h is what the panel prints on its boot line
and bridges/pi/package.json is what the bridge installs as. Bumped together, because a
desk buddy and a bridge that each believe a different release number is a bug report
nobody can reproduce."
  git tag "v$after"
  echo
  echo "committed and tagged v$after. Nothing was pushed, and nothing was flashed."
  echo "  git push && git push --tags"
  echo "  pio run -e m5stack-core2 -t upload    # a panel is upgraded by hand, on a desk"
}

case ${1:---check} in
  --check)         check ;;
  --bump)          bump "${2:-patch}" ;;
  -h|--help)       sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' ;;
  *)               die "unknown option: $1 (try --help)" ;;
esac
