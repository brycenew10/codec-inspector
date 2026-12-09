#!/usr/bin/env bash
# Download LGPL FFmpeg and ffprobe sidecars for a Tauri target triple.
# Linux and Windows come from BtbN FFmpeg-Builds (*-lgpl).
# macOS arm64 prefers the static LGPL build from PattingHead/cutdone-ffmpeg.
# macOS x86_64 uses dfloresc/ffmpeg-macos-builds lgpl and rewrites dylib ids
# so they load from the same directory as the sidecar.
set -euo pipefail

TARGET="${1:-$(rustc -vV | sed -n 's/^host: //p')}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/apps/desktop/src-tauri/binaries"
mkdir -p "$DEST"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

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
    URL="https://github.com/dfloresc/ffmpeg-macos-builds/releases/download/v9.0.1-1/ffmpeg-9.0.1-1-lgpl-macos-x86_64.tar.xz"
    KIND=tar
    ;;
  *)
    echo "No LGPL FFmpeg URL mapped for $TARGET" >&2
    exit 1
    ;;
esac

echo "Fetching $URL"
curl -L --fail --retry 3 -o "$WORKDIR/ffmpeg.archive" "$URL"
mkdir -p "$WORKDIR/src"
if [[ "$KIND" == "zip" ]]; then
  # Git Bash on Windows runners does not always ship unzip. bsdtar extracts zip.
  if command -v unzip >/dev/null 2>&1; then
    unzip -q "$WORKDIR/ffmpeg.archive" -d "$WORKDIR/src"
  else
    tar -xf "$WORKDIR/ffmpeg.archive" -C "$WORKDIR/src"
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

if [[ "$TARGET" == *-apple-darwin ]]; then
  LIBDIR="$(find "$WORKDIR/src" -type d -name lib | head -1 || true)"
  if [[ -n "${LIBDIR}" ]] && command -v install_name_tool >/dev/null; then
    find "$LIBDIR" -name '*.dylib' -exec cp {} "$DEST/" \;
    rewrite() {
      local bin="$1"
      otool -L "$bin" | awk 'NR>1 {print $1}' | while read -r dep; do
        base="$(basename "$dep")"
        if [[ -f "$DEST/$base" ]]; then
          install_name_tool -change "$dep" "@executable_path/$base" "$bin" || true
        fi
      done
    }
    rewrite "$DEST/ffmpeg-${TARGET}"
    rewrite "$DEST/ffprobe-${TARGET}"
    for lib in "$DEST"/*.dylib; do
      [[ -f "$lib" ]] || continue
      rewrite "$lib"
    done
    echo "macOS dylibs were copied beside the sidecar. Copy those .dylib files next to the bundled binary (Contents/MacOS)."
  fi
fi

echo "Installed sidecars for $TARGET in $DEST"
"$DEST/ffmpeg-${TARGET}${SUFFIX}" -version | head -1 || true
