# Codec Inspector

A local media inspector for show files. Drop a video or audio file and read the container, codecs, timing, and a first pass for glitches. Nothing is uploaded.

It is built for Bryce, who loads content onto disguise, LED, and Blackmagic systems and wants to know what a file actually is before it goes into a show.

## What you see

- Container: MP4, QuickTime MOV, Matroska, WebM, AVI, WAV, MP3, and a header-only MXF probe.
- Video codec with a plain name and the raw codec string. Examples: `H.264 High@L4.1 (avc1.640029)`, `HEVC Main 10`, `Apple ProRes 422 HQ`, `AV1`, `VP9`, `HAP`, `HAP Q`, `HAP Alpha`, `NotchLC`, `DXV`.
- Resolution, frame rate, duration, overall and per-stream bitrate, bit depth, chroma, and scan type when the file actually carries them.
- Audio codec, channels, sample rate, and PCM bit depth.
- Every elementary stream, plus copy-as-text and JSON export.
- Whether the browser can play the file (`canPlayType` and `MediaSource.isTypeSupported`), with a preview when it can.
- A live scan while the file is indexed. The bar is real progress (bytes and boxes accounted for). A waveform is drawn only after real samples are decoded: PCM read from a WAV, a short Web Audio decode in the browser, or ffmpeg on the desktop. If audio cannot be decoded, the scanner stays a progress meter and does not pretend to be audio.
- Color badges for H.264, HEVC, AV1, ProRes, HAP, and NotchLC. AV1 has a small glow. Everything else stays neutral. The colors stay readable in light and dark.
- A collapsible hex dump. The box tree uses plain labels (file type, movie metadata, sample table, cluster, format chunk) and jumps to the byte offset. The dump asks for a small window, so a multi-gigabyte file stays responsive.
- A very light film-grain and scanline overlay. It turns off under `prefers-reduced-motion` for the drift, and there is an off switch in settings.
- Glitch detection. Pass 1 reads the timing tables only. Pass 2 decodes suspect spots, plus a sparse sample, and says so. Thresholds are printed on the issue list. A clean result is not a certificate that every frame is perfect.

## Privacy

Parsing happens on the machine in front of you. The web build never uploads the file. The desktop build memory-maps it and only sends structured metadata, small hex windows, peak buckets, and one preview JPEG into the interface.

## Layout

```
packages/core-ts   TypeScript parsers used by the web build
packages/ui        Shared React interface
apps/web           Vite app. `npm run build` writes `dist/` for Netlify
apps/desktop       Tauri 2 shell and the Rust parsers
```

One interface talks to two backends. The web backend slices the `File`. The desktop backend calls Rust commands. A capability flag tells the UI which path it is on.

## Run the web app

```bash
npm install
npm run dev      # http://127.0.0.1:1420
npm test
npm run build    # static site in dist/
```

`netlify.toml` publishes `dist/`. The site works offline after the first load. Fonts are bundled.

The web build is for quick checks of smaller files. Above about 2 GB it warns you. Multi-gigabyte show masters belong in the desktop app. The browser build does not memory-map, and a deep decode there is limited to codecs WebCodecs can open (typically H.264, HEVC, AV1, VP9). ProRes, HAP, and NotchLC keep their pass 1 results and say that the deep scan is not available.

## Desktop app

The desktop app is the one to use for show files, including large ProRes masters. Rust walks the file through a read-only memory map (`memmap2`). It does not read the whole file into a `Vec`, and it does not send media bytes over IPC except a hex window you asked for (4–64 KB) or a small JPEG preview.

Parsed containers:

- MP4/MOV atoms, including 64-bit largesize and a `moov` atom at the end of the file. Sample tables: `stts`, `ctts`, `stss`, `stsz`, `stsc`, `stco`/`co64`.
- Matroska/WebM EBML, including unknown-size elements, Cues, and cluster block timestamps.
- WAV RIFF/RF64 and a basic AVI header plus `idx1`.

Glitch pass 1 uses the same thresholds as the TypeScript analyzer (most common frame duration; gap at 1.75×; jitter above 15%; composition offsets only past 10 seconds so normal B-frames are not flagged; long GOP past 250 frames or 10 seconds).

Pass 2, waveforms, and thumbnails use a bundled **LGPL** `ffmpeg` (and `ffprobe`) sidecar, not a library link:

- Waveform: PCM is streamed from ffmpeg stdout and reduced to peak buckets. The full audio is never buffered.
- Deep scan: each region is `-ss` / `-to` plus a margin, with `-err_detect explode`, `showinfo`, and `freezedetect`. At most `min(cores/2, 3)` ffmpeg processes run. Cancel kills them. A full-file mode walks fixed 10 second chunks with the same cap on how many chunks are queued.
- Preview: one JPEG (`-ss` before `-i`, one frame, scaled down), cached on disk with a small LRU.

ProRes, HAP, HEVC, and AV1 all go through this desktop deep pass when the sidecar can decode them.

Drag a file onto the window (Tauri gives a path, not bytes), or use **File → Open** / the Open button. The app registers `.mp4`, `.mov`, `.mkv`, `.webm`, `.avi`, `.wav`, `.mp3`, and `.mxf`. The webview CSP has no network, and the capability set is the default core plus the open dialog. The page cannot ask the shell to run a command.

### Develop

```bash
npm install
bash scripts/fetch-ffmpeg.sh
cd apps/desktop
npx tauri dev
```

Rust tests, including the shared timing fixtures:

```bash
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
```

### Build an installer on this machine

Sidecars first:

```bash
bash scripts/fetch-ffmpeg.sh
# or: bash scripts/fetch-ffmpeg.sh x86_64-unknown-linux-gnu
#     bash scripts/fetch-ffmpeg.sh aarch64-apple-darwin
#     bash scripts/fetch-ffmpeg.sh x86_64-apple-darwin
#     bash scripts/fetch-ffmpeg.sh x86_64-pc-windows-msvc
```

Then:

| OS | Command | Output |
| --- | --- | --- |
| Linux | `cd apps/desktop && npx tauri build --bundles deb` | `.deb` (add `--bundles appimage` if FUSE and linuxdeploy are available) |
| macOS | `cd apps/desktop && npx tauri build --bundles dmg` | `.dmg` for the Mac you are on. Run the fetch script once per triple (`aarch64-apple-darwin`, `x86_64-apple-darwin`) before a universal or split build. |
| Windows | `cd apps/desktop && npx tauri build --bundles nsis` | NSIS `.exe` |

Linux needs the usual Tauri packages: `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `patchelf`, and a C toolchain.

macOS builds are **ad-hoc signed** (`signingIdentity` `-`). There is no Apple Developer certificate and no notarization. Gatekeeper shows the unidentified-developer prompt: right-click the app and choose **Open**, then confirm.

Windows builds are **unsigned**. SmartScreen: **More info → Run anyway**.

Updater signing and Apple notarization stay optional CI secrets: `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`. The release workflow forces `APPLE_SIGNING_IDENTITY=-` on macOS, so a developer certificate is not used.

### CI

`.github/workflows/release.yml` runs on a version tag (or by hand). It fetches the matching LGPL sidecar and uses `tauri-action` for:

- macOS Apple silicon and Intel `.dmg`
- Windows NSIS `.exe`
- Ubuntu `.deb` / AppImage

That workflow is the path for macOS and Windows installers. The Linux package can also be built on a Linux machine with the command above.

## FFmpeg license

The desktop app runs FFmpeg and ffprobe as separate programs. It does not link them into the Codec Inspector binary.

- License: **LGPL-2.1-or-later**.
- Source: <https://ffmpeg.org> and <https://github.com/FFmpeg/FFmpeg>.
- Linux and Windows binaries: BtbN [FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds) `*-lgpl` artifacts, via `scripts/fetch-ffmpeg.sh`.
- macOS arm64: static LGPL build published by [PattingHead/cutdone-ffmpeg](https://github.com/PattingHead/cutdone-ffmpeg) (no `--enable-gpl`, no `--enable-nonfree`). It links only macOS system libraries.
- macOS Intel: static LGPL-2.1-or-later core build from [soloradish/ffmpeg-dist](https://github.com/soloradish/ffmpeg-dist) release `v8.1.2-r1` (`ffmpeg-8.1.2-r1-core-macos-x86_64`). Configured with `--disable-gpl`, `--disable-nonfree`, `--disable-version3`, and `--enable-static`. FFmpeg and ffprobe link only `/usr/lib` and `/System`. Corresponding source is the `ffmpeg-8.1.2-r1-sources` archive on that release.

The BtbN license text shipped with the Linux build we used for testing is in `apps/desktop/src-tauri/FFMPEG-LICENSE.txt`. The same note is on the About screen.

## Large files

The desktop parsers only touch atom headers, sample tables, and the block headers inside Matroska clusters. `mdat` and frame payloads are skipped by size. Hex dumps copy a window. The timing pass keeps compact run-length durations and stops storing individual issues after 400. Sample tables above 5 million frames are summarized and the report says the walk stopped.

Measured on this machine with a sparse but valid 6,442,451,338-byte (6.00 GiB) MP4 (`ftyp`, a 64-bit `mdat`, and `moov` at the end):

| Process | VmHWM |
| --- | --- |
| `memory_bench` after a small MP4 | 2,236 KB |
| `memory_bench` after the 6 GiB file | 2,240 KB |
| Increase inside that process | 0 KB |
| Desktop app, small ProRes file, including WebKit | 186,212 KB (~182 MB) |
| Desktop app, the 6 GiB file, including WebKit | 177,116 KB (~173 MB) |

The parser process stays at about 2 MB. The desktop app’s high-water mark stays under 200 MB with the webview loaded, and opening the 6 GiB file does not push it higher. The bench refuses to pass if the parser high-water mark goes above 400 MB.

```bash
cargo run --release --manifest-path apps/desktop/src-tauri/Cargo.toml --bin memory_bench
```

## Tests

Unit tests build tiny containers in memory. No media files are committed.

- `npm test` covers codec names, the timing-table analyzer (clean CFR, a gap, VFR jitter, a truncated file, and the other cases in `fixtures/timing-cases.json`), and the MP4, WebM, and WAV parsers.
- `FIXTURE_DIR=/tmp/codec-fixtures npm test` also checks clips made by ffmpeg.
- `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` runs the same timing cases in Rust.

Checked against ffmpeg clips: H.264 High@L4.1 + AAC, ProRes 422 HQ, HAP (`Hap1`), HEVC Main, VP9 + Opus, WAV PCM, a file with a timestamp gap (pass 1 reports `timestamp-gap`), and a file with a corrupted GOP (pass 2 reports `corrupt-frame` / `decode-error`). A clean H.264 file and the ProRes and HAP clips decode in pass 2 without a false error.
