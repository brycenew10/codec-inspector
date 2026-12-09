use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

use crate::model::{Issue, IssueKind, Severity};

pub fn sidecar(name: &str) -> Result<PathBuf, String> {
    let triple = option_env!("TAURI_ENV_TARGET_TRIPLE").unwrap_or("x86_64-unknown-linux-gnu");
    let file = format!("{name}-{triple}{}", std::env::consts::EXE_SUFFIX);
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries").join(&file);
    if dev.exists() { return Ok(dev); }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let bundled = dir.join(&file);
            if bundled.exists() { return Ok(bundled); }
        }
    }
    Err(format!("FFmpeg sidecar {file} was not found. Run scripts/fetch-ffmpeg.sh."))
}

pub fn ffmpeg_version_line(name: &str) -> Option<String> {
    let path = sidecar(name).ok()?;
    let out = std::process::Command::new(path).arg("-version").output().ok()?;
    String::from_utf8_lossy(&out.stdout).lines().next().map(|s| format!("{name}: {s}"))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WaveEvent {
    min: Vec<f32>,
    max: Vec<f32>,
    filled: usize,
    source: &'static str,
}

pub async fn stream_waveform(app: AppHandle, path: PathBuf, duration_sec: f64, cancel: Arc<AtomicBool>, pids: Arc<Mutex<Vec<u32>>>) -> Result<(), String> {
    if duration_sec <= 0.0 {
        let _ = app.emit("waveform", WaveEvent { min: vec![], max: vec![], filled: 0, source: "ffmpeg" });
        return Ok(());
    }
    let ffmpeg = sidecar("ffmpeg")?;
    let mut child = Command::new(ffmpeg)
        .args(["-hide_banner", "-nostdin", "-vn", "-i"])
        .arg(&path)
        .args(["-map", "0:a:0", "-ac", "1", "-ar", "8000", "-f", "f32le", "pipe:1"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    if let Some(pid) = child.id() { pids.lock().map_err(|_| "lock")?.push(pid); }
    let mut stdout = child.stdout.take().ok_or("ffmpeg produced no audio stream")?;
    let buckets = 720usize;
    let total = (duration_sec * 8000.0).max(1.0) as u64;
    let mut min = vec![0f32; buckets];
    let mut max = vec![0f32; buckets];
    let mut seen = vec![false; buckets];
    let mut filled = 0usize;
    let mut index = 0u64;
    let mut buf = vec![0u8; 16 * 1024];
    let mut pending = Vec::new();
    let mut last_emit = std::time::Instant::now();
    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = child.start_kill();
            return Err("cancelled".into());
        }
        let n = tokio::io::AsyncReadExt::read(&mut stdout, &mut buf).await.map_err(|e| e.to_string())?;
        if n == 0 { break; }
        pending.extend_from_slice(&buf[..n]);
        let samples = pending.len() / 4;
        for s in 0..samples {
            let bytes: [u8; 4] = pending[s * 4..s * 4 + 4].try_into().unwrap();
            let value = f32::from_le_bytes(bytes);
            let b = ((index.saturating_mul(buckets as u64)) / total).min(buckets as u64 - 1) as usize;
            if !seen[b] { min[b] = value; max[b] = value; seen[b] = true; }
            else { min[b] = min[b].min(value); max[b] = max[b].max(value); }
            filled = filled.max(b + 1);
            index += 1;
        }
        pending.drain(..samples * 4);
        if last_emit.elapsed() > Duration::from_millis(80) {
            let _ = app.emit("waveform", WaveEvent { min: min.clone(), max: max.clone(), filled, source: "ffmpeg" });
            last_emit = std::time::Instant::now();
        }
    }
    let _ = child.wait().await;
    let _ = app.emit("waveform", WaveEvent { min, max, filled, source: "ffmpeg" });
    Ok(())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeepEvent {
    completed: usize,
    total: usize,
    message: String,
    issues: Vec<Issue>,
    done: bool,
    note: Option<String>,
}

pub fn plan_regions(duration: f64, times: &[f64], mode: &str) -> (Vec<(f64, f64, &'static str)>, bool) {
    if mode == "full" {
        if duration <= 0.0 { return (Vec::new(), false); }
        let chunk = 10.0;
        let total = (duration / chunk).ceil() as usize;
        let keep = total.min(200);
        let regions = (0..keep).map(|i| {
            let start = i as f64 * chunk;
            (start, (start + chunk).min(duration), "full")
        }).collect();
        return (regions, keep < total);
    }
    let mut regions = Vec::new();
    for t in times {
        let start = (t - 1.0).max(0.0);
        let end = if duration > 0.0 { (t + 1.0).min(duration) } else { t + 1.0 };
        if end > start { regions.push((start, end, "suspect")); }
    }
    if duration > 0.0 {
        let mut t = 0.0;
        while t < duration {
            regions.push((t, (t + 0.5).min(duration), "sparse"));
            t += 20.0;
        }
    }
    regions.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    let mut merged: Vec<(f64, f64, &'static str)> = Vec::new();
    for region in regions {
        if let Some(last) = merged.last_mut() {
            if region.0 <= last.1 + 0.05 {
                last.1 = last.1.max(region.1);
                if region.2 == "suspect" || last.2 == "suspect" { last.2 = "suspect"; }
                continue;
            }
        }
        merged.push(region);
    }
    let capped = merged.len() > 48;
    if capped { merged.truncate(48); }
    (merged, capped)
}

pub async fn deep_scan(app: AppHandle, path: PathBuf, duration: f64, times: Vec<f64>, mode: String, cancel: Arc<AtomicBool>, pids: Arc<Mutex<Vec<u32>>>) -> Result<(), String> {
    let (regions, capped) = plan_regions(duration, &times, &mode);
    let total = regions.len();
    if total == 0 {
        let _ = app.emit("deep", DeepEvent { completed: 0, total: 0, message: "Nothing to scan".into(), issues: vec![], done: true, note: Some("Pass 2 had no regions. Pass 1 still stands.".into()) });
        return Ok(());
    }
    let limit = (std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2) / 2).clamp(1, 3);
    let sem = Arc::new(tokio::sync::Semaphore::new(limit));
    let mut joins = Vec::new();
    for (index, (start, end, reason)) in regions.into_iter().enumerate() {
        if cancel.load(Ordering::Relaxed) { break; }
        let permit = sem.clone().acquire_owned().await.map_err(|e| e.to_string())?;
        let app = app.clone();
        let path = path.clone();
        let cancel = cancel.clone();
        let pids = pids.clone();
        joins.push(tokio::spawn(async move {
            let _permit = permit;
            let result = scan_region(&path, start, end, reason, &cancel, &pids).await;
            let _ = app.emit("deep", DeepEvent {
                completed: index + 1,
                total,
                message: format!("Decoded {reason} window at {start:.2}s"),
                issues: result.unwrap_or_default(),
                done: false,
                note: None,
            });
        }));
    }
    for join in joins { let _ = join.await; }
    let note = Some(format!(
        "{}Pass 2 decoded {} with ffmpeg (err_detect explode, showinfo, freezedetect). It is not an exhaustive frame-by-frame review.",
        if capped { "The region list was capped. " } else { "" },
        if mode == "full" { "fixed chunks of the file" } else { "suspect regions plus a sparse sample" }
    ));
    let _ = app.emit("deep", DeepEvent { completed: total, total, message: "Deep scan finished".into(), issues: vec![], done: true, note });
    Ok(())
}

pub async fn scan_region(path: &Path, start: f64, end: f64, reason: &str, cancel: &AtomicBool, pids: &Mutex<Vec<u32>>) -> Result<Vec<Issue>, String> {
    if cancel.load(Ordering::Relaxed) { return Err("cancelled".into()); }
    let ffmpeg = sidecar("ffmpeg")?;
    let start_s = format!("{start:.3}");
    let end_s = format!("{end:.3}");
    let mut child = Command::new(ffmpeg)
        .args(["-hide_banner", "-nostdin", "-ss", &start_s, "-to", &end_s, "-err_detect", "explode", "-i"])
        .arg(path)
        .args(["-map", "0:v:0", "-an", "-vf", "freezedetect=n=-60dB:d=0.5,showinfo", "-f", "null", "-"])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    if let Some(pid) = child.id() { pids.lock().map_err(|_| "lock")?.push(pid); }
    let stderr = child.stderr.take().ok_or("no stderr")?;
    let mut lines = BufReader::new(stderr).lines();
    let mut issues = Vec::new();
    let mut seq = 0u32;
    while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
        if cancel.load(Ordering::Relaxed) {
            let _ = child.start_kill();
            break;
        }
        let lower = line.to_ascii_lowercase();
        if lower.contains("error") || lower.contains("corrupt") || lower.contains("invalid") || lower.contains("concealing") {
            let corrupt = lower.contains("corrupt") || lower.contains("invalid");
            issues.push(Issue {
                id: format!("ff-{reason}-{seq}"),
                kind: if corrupt { IssueKind::CorruptFrame } else { IssueKind::DecodeError },
                severity: Severity::Error,
                pass: 2,
                timestamp_sec: start,
                frame_number: None,
                description: format!("ffmpeg reported a decode problem in the {reason} window at {start:.3}s: {}", line.trim()),
                byte_offset: None,
                sample_index: None,
            });
            seq += 1;
        }
        if lower.contains("freeze_start") || lower.contains("freezedetect") && lower.contains("start") {
            issues.push(Issue {
                id: format!("freeze-{reason}-{seq}"),
                kind: IssueKind::FrozenFrames,
                severity: Severity::Info,
                pass: 2,
                timestamp_sec: start,
                frame_number: None,
                description: format!("freezedetect saw nearly identical frames around {start:.3}s. This can be a freeze or a deliberate hold. Threshold: -60 dB for 0.5s. The scan is sampled, not exhaustive."),
                byte_offset: None,
                sample_index: None,
            });
            seq += 1;
        }
    }
    let status = child.wait().await.map_err(|e| e.to_string())?;
    if !status.success() && issues.is_empty() {
        issues.push(Issue {
            id: format!("ff-exit-{start}"),
            kind: IssueKind::DecodeError,
            severity: Severity::Error,
            pass: 2,
            timestamp_sec: start,
            frame_number: None,
            description: format!("ffmpeg exited with {} while decoding the window at {start:.3}s. The picture data in that range could not be decoded.", status.code().unwrap_or(-1)),
            byte_offset: None,
            sample_index: None,
        });
    }
    Ok(issues)
}

pub async fn preview_frame(path: &Path, time_sec: f64) -> Result<Option<String>, String> {
    let ffmpeg = sidecar("ffmpeg")?;
    let stamp = format!("{time_sec:.2}");
    let cache = std::env::temp_dir().join("codec-inspector-thumbs");
    let _ = std::fs::create_dir_all(&cache);
    let key = format!("{:x}-{}", simple_hash(path), stamp.replace('.', "_"));
    let dest = cache.join(format!("{key}.jpg"));
    if dest.exists() {
        if let Ok(bytes) = std::fs::read(&dest) {
            return Ok(Some(data_url(&bytes)));
        }
    }
    trim_cache(&cache, 40);
    let mut child = Command::new(ffmpeg)
        .args(["-hide_banner", "-nostdin", "-ss", &stamp, "-i"])
        .arg(path)
        .args(["-frames:v", "1", "-vf", "scale=640:-1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        tokio::io::AsyncReadExt::read_to_end(&mut stdout, &mut out).await.map_err(|e| e.to_string())?;
    }
    let _ = child.wait().await;
    if out.len() < 16 { return Ok(None); }
    let _ = std::fs::write(&dest, &out);
    Ok(Some(data_url(&out)))
}

fn data_url(bytes: &[u8]) -> String {
    format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
}

fn simple_hash(path: &Path) -> u64 {
    let mut h = 0xcbf29ce484222325u64;
    for b in path.to_string_lossy().bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn trim_cache(dir: &Path, keep: usize) {
    let mut files: Vec<_> = std::fs::read_dir(dir).ok().into_iter().flatten().filter_map(|e| e.ok()).collect();
    if files.len() <= keep { return; }
    files.sort_by_key(|e| e.metadata().and_then(|m| m.modified()).ok());
    let extra = files.len().saturating_sub(keep);
    for entry in files.into_iter().take(extra) {
        let _ = std::fs::remove_file(entry.path());
    }
}
