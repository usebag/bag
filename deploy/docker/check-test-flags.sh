#!/usr/bin/env bash
# Checks that a relay build has none of the three test-only flags (--well-known-insecure-http, --well-known-resolve,
# --dns-resolve): its --help names none of them, and each is refused as an unexpected argument. Run it on a built
# binary or on the image, for example:
#
#   deploy/docker/check-test-flags.sh target/release/ac-relay
#   deploy/docker/check-test-flags.sh docker run --rm --entrypoint /ac-relay <image>
#
# A --help that lists a flag fails at once, and no flag is run. Otherwise each flag is given alone, under a deadline of
# CHECK_TEST_FLAGS_TIMEOUT seconds (default 10): a perl alarm, then exec, so the deadline holds on macOS and Linux with
# no other tool, and the alarm ends the very process it started. A run past the deadline fails as "the relay
# started". The image form runs each container under a name of its own, and a container still there at the deadline
# is stopped by that name. Prints one line per finding and a last line; exit 0 when the build has none of the flags,
# 1 otherwise, 2 for usage.
set -uo pipefail

if [[ $# -lt 1 ]]; then
  echo "usage: $0 <ac-relay command...>" >&2
  exit 2
fi
flags=(--well-known-insecure-http --well-known-resolve --dns-resolve)
limit="${CHECK_TEST_FLAGS_TIMEOUT:-10}"
deadline() { perl -e 'alarm shift; exec @ARGV or die "exec: $!\n"' "$limit" "$@"; }
image=false
[[ $# -ge 2 && $1 == docker && $2 == run ]] && image=true

fail() {
  echo "check-test-flags: FAIL, $* has test-only flags"
  exit 1
}

if ! help="$(deadline "$@" --help 2>&1)"; then
  echo "check-test-flags: $* --help failed"
  exit 1
fi
listed=0
for flag in "${flags[@]}"; do
  if grep -q -e "$flag" <<<"$help"; then
    echo "check-test-flags: --help lists $flag"
    listed=1
  fi
done
[[ $listed -eq 0 ]] || fail "$@"

status=0
n=0
for flag in "${flags[@]}"; do
  n=$((n + 1))
  if $image; then
    name="check-test-flags-$$-$n"
    out="$(deadline docker run --name "$name" "${@:3}" "$flag" 2>&1)"
    code=$?
    if [[ $code -eq 142 ]]; then
      docker stop "$name" >/dev/null 2>&1
      docker rm "$name" >/dev/null 2>&1
    fi
  else
    out="$(deadline "$@" "$flag" 2>&1)"
    code=$?
  fi
  if [[ $code -eq 142 ]]; then
    echo "check-test-flags: $flag was accepted: the relay started"
    status=1
  elif ! grep -q -e "unexpected argument '$flag'" <<<"$out"; then
    echo "check-test-flags: $flag is not refused as an unexpected argument"
    status=1
  fi
done
[[ $status -eq 0 ]] || fail "$@"
echo "check-test-flags: ok, none of ${flags[*]} in $*"
