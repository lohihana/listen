#!/bin/sh
set -eu
umask 077
PATH=/usr/bin:/bin
export PATH
version='@VERSION@'
base='@BASE@'

fail() { echo "$1" >&2; exit 1; }
[ "$#" -eq 0 ] || { [ "$#" -eq 1 ] && [ "$1" = --verify ]; } || fail 'Usage: install.sh [--verify]'
trap 'exit 1' HUP INT TERM
os=$(uname -s)
@ACL@
case "$os-$(uname -m)" in
  Linux-x86_64) target=linux-x64 ;;
  Linux-aarch64) target=linux-arm64 ;;
  Darwin-arm64) target=darwin-arm64 ;;
  Darwin-x86_64)
    if [ "$(/usr/sbin/sysctl -in sysctl.proc_translated)" = 1 ]; then target=darwin-arm64; else target=darwin-x64; fi ;;
  *) fail 'Unsupported listener platform.' ;;
esac
pin() {
  case "$1" in
@PINS@
  *) fail 'Missing release pin.' ;;
  esac
}

# Only the owning account can publish an executable here. Never follow a
# pre-existing link or change permissions on someone else's directory.
uid=$(id -u)
properties() {
  safe_acl "$1"
  if [ "$os" = Darwin ]; then stat -f '%u:%Lp' "$1"; else stat -c '%u:%a' "$1"; fi
}
case "$HOME" in
  *'='*|*[[:cntrl:]]*) fail 'Unsafe home path.' ;;
  /*) ;;
  *) fail 'Use an absolute home path.' ;;
esac
[ "$uid" != 0 ] && [ "$(cd -P "$HOME" && pwd -P)" = "$HOME" ] || fail 'Use a canonical, non-root home.'
case "$(properties "$HOME")" in
  "$uid":7[0145][0145]) ;;
  *) fail 'Check home ownership and permissions.' ;;
esac
system=$(properties /)
parent=${HOME%/*}
while [ -n "$parent" ]; do
  case "$(properties "$parent")" in
    "$uid":7[0145][0145]|"${system%%:*}":7[0145][0145]|"${system%%:*}":1777) ;;
    *) fail 'Use a home with trusted parent directories.' ;;
  esac
  parent=${parent%/*}
done
root=$HOME/.lohihana-bin
dir=$root/v$version
bin=$dir/lohihana
documents='LICENSE NOTICE THIRD_PARTY_LICENSES.md'
private_directory() {
  [ -d "$1" ] && [ ! -L "$1" ] && [ "$(properties "$1")" = "$uid:700" ] ||
    fail 'Expected a private listener directory. Run the verified installer first.'
}
verify() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(properties "$1")" = "$uid:$2" ] ||
    fail 'Expected a private listener file.'
  actual=$(openssl dgst -sha256 < "$1")
  [ "${actual##* }" = "$sha" ] || fail 'Listener SHA-256 mismatch.'
}
verify_tree() {
  private_directory "$1"
  for doc in $documents; do
    pin "$doc"
    verify "$1/$doc" 600
  done
  pin "$target"
  verify "$1/lohihana" 700
}
get() { curl -q -gfsS --proto '=https' --tlsv1.2 --connect-timeout 30 --speed-time 30 --speed-limit 1024 --max-time 1800 --max-filesize "$size" "$@"; }
fetch() {
  url=$(get -o /dev/null -w '%{redirect_url}' "$base/$1")
  case "$url" in
    https://release-assets.githubusercontent.com/*) ;;
    *) fail 'Untrusted release redirect.' ;;
  esac
  get -o "$candidate/$2" "$url"
  chmod "$3" "$candidate/$2"
}
cleanup() {
  if [ -d "$candidate" ]; then
    for name in $documents lohihana; do rm -f "$candidate/$name"; done
    rmdir "$candidate"
  fi
  rmdir "$stage"
}

if [ ! -e "$root" ] && [ "$#" -eq 0 ]; then mkdir "$root"; fi
private_directory "$root"
if [ "$#" -eq 0 ] && [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
  stage=$(mktemp -d "$root/.fetch.XXXXXXXX")
  candidate=$stage/v$version
  trap cleanup EXIT
  private_directory "$stage"
  mkdir "$candidate"
  private_directory "$candidate"
  for doc in $documents; do
    pin "$doc"
    fetch "$doc" "$doc" 600
  done
  pin "$target"
  fetch "lohihana-$target" lohihana 700
  verify_tree "$candidate"
  actual=$(/usr/bin/env -i "$candidate/lohihana" --version) || fail 'Cannot run listener. Check CPU and OS requirements.'
  [ "$actual" = "$version" ] || fail 'Listener version mismatch.'
  # Both BSD and GNU mv -n can skip an occupied destination with success.
  mv -n "$candidate" "$root/"
  [ ! -d "$candidate" ] || fail 'Occupied listener destination.'
fi
verify_tree "$dir"
if [ "$#" -eq 0 ]; then printf 'lohihana %s  %s\n' "$version" "$bin"; fi
