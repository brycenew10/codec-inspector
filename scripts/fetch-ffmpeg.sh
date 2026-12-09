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
    # Dereference symlinks so each dylib name is a real library Tauri can bundle.
    find "$LIBDIR" \( -type f -o -type l \) -name '*.dylib' -exec cp -L {} "$DEST/" \;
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
    shopt -s nullglob
    for lib in "$DEST"/*.dylib; do
      rewrite "$lib"
      if command -v codesign >/dev/null; then
        codesign --force --sign - "$lib" || true
      fi
      # Tauri externalBin looks up "<name>-<triple>" and bundles it as "<name>".
      mv "$lib" "$DEST/$(basename "$lib")-${TARGET}"
    done
    shopt -u nullglob
    if command -v codesign >/dev/null; then
      codesign --force --sign - "$DEST/ffmpeg-${TARGET}" || true
      codesign --force --sign - "$DEST/ffprobe-${TARGET}" || true
    fi
    echo "macOS dylibs will be bundled next to the sidecar via externalBin."
  fi
fi

# Tell Tauri which sidecars exist for this target. Arrays in a --config overlay
# replace the list in tauri.conf.json, so this file is the full list.
CONFIG="$ROOT/apps/desktop/src-tauri/ci-external-bin.json"
bins=("binaries/ffmpeg" "binaries/ffprobe")
shopt -s nullglob
for lib in "$DEST"/*.dylib-"${TARGET}"; do
  base="$(basename "$lib")"
  bins+=("binaries/${base%-${TARGET}}")
done
shopt -u nullglob
{
  echo '{'
  echo '  "bundle": {'
  echo '    "externalBin": ['
  for i in "${!bins[@]}"; do
    comma=","
    if (( i == ${#bins[@]} - 1 )); then
      comma=""
    fi
    echo "      \"${bins[$i]}\"${comma}"
  done
  echo '    ]'
  echo '  }'
  echo '}'
} > "$CONFIG"
echo "Wrote $CONFIG"

echo "Installed sidecars for $TARGET in $DEST"
"$DEST/ffmpeg-${TARGET}${SUFFIX}" -version | head -1 || true
