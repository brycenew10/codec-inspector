#!/usr/bin/env bash
# Download LGPL FFmpeg and ffprobe sidecars for a Tauri target triple.
# Linux and Windows come from BtbN FFmpeg-Builds (*-lgpl).
# macOS arm64 uses the static LGPL build from PattingHead/cutdone-ffmpeg.
# macOS x86_64 uses the static LGPL core build from soloradish/ffmpeg-dist.
# Both link only macOS system libraries. Do not ship a shared FFmpeg.
set -euo pipefail

TARGET="${1:-$(rustc -vV | sed -n 's/^host: //p')}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/apps/desktop/src-tauri/binaries"
mkdir -p "$DEST"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT
SHA256=""

case "$TARGET" in
  x86_64-unknown-linux-gnu)
    URL="https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-lgpl.tar.xz"
    KIND=tar
    ;;
  aarch64-unknown-linux-gnu)
    URL="https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linuxarm64-lgpl.tar.xz"
    KIND=tar
    ;;
  x86_64-pc-windows-msvc)
    URL="https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl.zip"
    KIND=zip
    ;;
  aarch64-apple-darwin)
    URL="https://github.com/PattingHead/cutdone-ffmpeg/releases/download/ffmpeg-9.0.2-darwin-arm64-r2/ffmpeg-9.0.2-darwin-arm64.tar.xz"
    KIND=tar
    ;;
  x86_64-apple-darwin)
    # Static LGPL-2.1-or-later ffmpeg and ffprobe (built-in codecs, no GPL or
    # nonfree libraries). SHA-256 is pinned to release v8.1.2-r1.
    URL="https://github.com/soloradish/ffmpeg-dist/releases/download/v8.1.2-r1/ffmpeg-8.1.2-r1-core-macos-x86_64.tar.xz"
    KIND=tar
    SHA256="64c5b59351e2a50de5d212c934c169fcaedf4c5d53d7a813ffb6a90d68b048fc"
    ;;
  *)
    echo "No LGPL FFmpeg URL mapped for $TARGET" >&2
    exit 1
    ;;
esac

echo "Fetching $URL"
curl -L --fail --retry 3 -o "$WORKDIR/ffmpeg.archive" "$URL"
if [[ -n "$SHA256" ]]; then
  if command -v sha256sum >/dev/null 2>&1; then
    echo "${SHA256}  $WORKDIR/ffmpeg.archive" | sha256sum -c -
  else
    echo "${SHA256}  $WORKDIR/ffmpeg.archive" | shasum -a 256 -c -
  fi
fi
mkdir -p "$WORKDIR/src"
if [[ "$KIND" == "zip" ]]; then
  # Git Bash on windows-latest has no unzip, and its tar does not read zip files.
  archive="$WORKDIR/ffmpeg.archive"
  dest="$WORKDIR/src"
  if command -v unzip >/dev/null 2>&1; then
    unzip -q "$archive" -d "$dest"
  else
    if command -v cygpath >/dev/null 2>&1; then
      archive="$(cygpath -w "$archive")"
      dest="$(cygpath -w "$dest")"
    fi
    py="$(command -v python3 || command -v python || true)"
    if [[ -z "$py" ]]; then
      echo "Need unzip or python to extract the Windows FFmpeg zip" >&2
      exit 1
    fi
    "$py" -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$archive" "$dest"
  fi
else
  tar -xJf "$WORKDIR/ffmpeg.archive" -C "$WORKDIR/src" || tar -xf "$WORKDIR/ffmpeg.archive" -C "$WORKDIR/src"
fi

# macOS find has no -quit. Temporarily drop pipefail so head can close the pipe.
set +o pipefail
FFMPEG="$(find "$WORKDIR/src" \( -type f -name 'ffmpeg' -o -type f -name 'ffmpeg.exe' \) | head -n 1)"
FFPROBE="$(find "$WORKDIR/src" \( -type f -name 'ffprobe' -o -type f -name 'ffprobe.exe' \) | head -n 1)"
set -o pipefail
if [[ -z "$FFMPEG" || -z "$FFPROBE" ]]; then
  echo "Archive did not contain ffmpeg and ffprobe" >&2
  exit 1
fi

SUFFIX=""
if [[ "$TARGET" == *windows* ]]; then SUFFIX=".exe"; fi
install -m 755 "$FFMPEG" "$DEST/ffmpeg-${TARGET}${SUFFIX}"
install -m 755 "$FFPROBE" "$DEST/ffprobe-${TARGET}${SUFFIX}"

echo "Installed sidecars for $TARGET in $DEST"
"$DEST/ffmpeg-${TARGET}${SUFFIX}" -version | head -1 || true
