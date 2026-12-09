import type { Progress, Report } from "@codec-inspector/core-ts";
import type { AboutInfo, InspectorBackend, OpenedFile, WaveformState } from "@codec-inspector/ui";

type Unlisten = () => void;

async function api() {
  const core = await import("@tauri-apps/api/core");
  const event = await import("@tauri-apps/api/event");
  const dialog = await import("@tauri-apps/plugin-dialog");
  const webview = await import("@tauri-apps/api/webview");
  return { invoke: core.invoke, listen: event.listen, open: dialog.open, getCurrentWebview: webview.getCurrentWebview };
}

function baseName(path: string): string {
  return path.split(/[/\\]/).pop() || path;
}

export async function createTauriBackend(): Promise<InspectorBackend> {
  const { invoke, listen, open, getCurrentWebview } = await api();

  async function describe(path: string): Promise<OpenedFile> {
    const size = await invoke<number>("file_size", { path });
    return { name: baseName(path), size, path };
  }

  async function choose(): Promise<OpenedFile | null> {
    const picked = await open({
      multiple: false,
      filters: [{ name: "Media", extensions: ["mp4", "m4v", "mov", "mkv", "webm", "avi", "wav", "mp3", "mxf", "m4a"] }],
    });
    if (typeof picked !== "string") return null;
    return describe(picked);
  }

  return {
    kind: "desktop",
    capabilities: { largeFiles: true, deepScan: "ffmpeg", preview: "thumbnail" },
    pickFile: choose,
    listenForPaths(cb) {
      let dead = false;
      const stops: Unlisten[] = [];
      void (async () => {
        const web = getCurrentWebview();
        stops.push(await web.onDragDropEvent((event) => {
          if (event.payload.type === "drop" && event.payload.paths[0]) {
            void describe(event.payload.paths[0]).then(cb);
          }
        }));
        stops.push(await listen<string>("open-path", (event) => { void describe(event.payload).then(cb); }));
        stops.push(await listen("menu-open", () => { void choose().then((file) => file && cb(file)); }));
        const startup = await invoke<string | null>("startup_path");
        if (startup && !dead) cb(await describe(startup));
        if (dead) stops.splice(0).forEach((stop) => stop());
      })();
      return () => {
        dead = true;
        stops.splice(0).forEach((stop) => stop());
      };
    },
    async inspect(file, opts) {
      if (!file.path) throw new Error("Desktop inspect needs a path");
      const stop = await listen<Progress>("parse-progress", (event) => opts.onProgress(event.payload));
      const abort = () => { void invoke("cancel_job", { kind: "parse" }); };
      opts.signal.addEventListener("abort", abort, { once: true });
      try {
        return await invoke<Report>("parse_file", { path: file.path });
      } finally {
        stop();
      }
    },
    async hexWindow(file, offset, length) {
      if (!file.path) return new Uint8Array();
      const bytes = await invoke<number[]>("hex_window", { path: file.path, offset, length: Math.min(65536, length) });
      return Uint8Array.from(bytes);
    },
    async waveform(file, report, opts) {
      if (!file.path) return;
      const stop = await listen<WaveformState>("waveform", (event) => opts.onPeaks(event.payload));
      const abort = () => { void invoke("cancel_job", { kind: "waveform" }); };
      opts.signal.addEventListener("abort", abort, { once: true });
      try {
        await invoke("start_waveform", { path: file.path, durationSec: report.durationSec ?? 0 });
      } finally {
        stop();
      }
    },
    async deepScan(file, report, mode, opts) {
      if (!file.path) return;
      const stop = await listen<import("@codec-inspector/ui").DeepUpdate>("deep", (event) => opts.onUpdate(event.payload));
      const abort = () => { void invoke("cancel_job", { kind: "deep" }); };
      opts.signal.addEventListener("abort", abort, { once: true });
      try {
        await invoke("start_deep", {
          path: file.path,
          mode,
          issueTimes: report.issues.map((issue) => issue.timestampSec),
          durationSec: report.durationSec ?? 0,
        });
      } finally {
        stop();
      }
    },
    async previewFrame(file, timeSec) {
      if (!file.path) return null;
      return invoke<string | null>("preview_frame", { path: file.path, timeSec });
    },
    async about() {
      return invoke<AboutInfo>("about_info");
    },
  };
}
