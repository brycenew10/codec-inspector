use std::sync::atomic::{AtomicBool, Ordering};

use crate::codecs::{audio_fourcc, describe_av1, describe_avc, describe_hevc, from_fourcc, iso_label, matroska_codec};
use crate::model::{empty_report, AudioStream, BoxNode, Issue, IssueKind, Progress, ProgressBox, Report, Severity, TimingSummary, VideoStream};
use crate::reader::{be_u16, be_u32, be_u64, fourcc, le_u16, le_u32, le_u64, ReadAt};
use crate::timing::{analyze_timing, TimingInput, TrackKind};

const CONTAINERS: &[&str] = &["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "udta", "mvex", "moof", "traf"];

pub fn parse_mapped(src: &dyn ReadAt, file_name: &str, cancel: &AtomicBool, mut progress: impl FnMut(Progress)) -> Result<Report, String> {
    if src.len() < 12 {
        let mut report = empty_report(file_name, src.len(), "unknown", "Unknown");
        report.notes.push("This file is too small to be a media container. Nothing was uploaded.".into());
        return Ok(report);
    }
    let head = src.slice_at(0, 12.min(src.len() as usize))?;
    if head.len() >= 4 && head[0] == 0x1a && head[1] == 0x45 && head[2] == 0xdf && head[3] == 0xa3 {
        return parse_matroska(src, file_name, cancel, &mut progress);
    }
    let magic = fourcc(head);
    if magic == "RIFF" || magic == "RF64" {
        return parse_riff(src, file_name, cancel, &mut progress);
    }
    if head.len() >= 4 && head[0] == 0x06 && head[1] == 0x0e && head[2] == 0x2b && head[3] == 0x34 {
        return Ok(parse_mxf(src, file_name));
    }
    if head.len() >= 8 {
        let kind = fourcc(&head[4..8]);
        if ["ftyp", "moov", "mdat", "free", "wide", "skip", "uuid", "pnot"].contains(&kind.as_str()) {
            return parse_mp4(src, file_name, cancel, &mut progress);
        }
    }
    if head[0] == 0xff && head[1] & 0xe0 == 0xe0 || (head.len() >= 3 && &head[..3] == b"ID3") {
        return Ok(parse_mp3(src, file_name));
    }
    let mut report = empty_report(file_name, src.len(), "unknown", "Unknown");
    report.notes.push("This file does not look like a media container Codec Inspector can read. Nothing was uploaded.".into());
    report.notes.push(format!("First bytes: {}", head.iter().take(16).map(|b| format!("{b:02x}")).collect::<Vec<_>>().join(" ")));
    Ok(report)
}

fn emit(progress: &mut dyn FnMut(Progress), phase: &str, accounted: u64, total: u64, seen: u64, current: Option<ProgressBox>) {
    progress(Progress { phase: phase.into(), accounted_bytes: accounted.min(total), total_bytes: total, boxes_seen: seen, current });
}

struct Track {
    handler: String,
    timescale: u64,
    duration_ticks: u64,
    language: Option<String>,
    width: u32,
    height: u32,
    codec_id: String,
    codec_name: String,
    codec_string: Option<String>,
    profile: Option<String>,
    badge: crate::model::Badge,
    bit_depth: Option<u32>,
    chroma: Option<String>,
    scan_type: String,
    channels: u32,
    sample_rate: u32,
    audio_depth: Option<u32>,
    runs: Vec<(u64, u64)>,
    ctts: Vec<(u64, i64)>,
    uniform_size: Option<u64>,
    sizes: Vec<u32>,
    frame_count: u64,
    stss_present: bool,
    sync: Vec<u64>,
    chunk_offsets: Vec<u64>,
    stsc: Vec<(u64, u64)>,
    sample_bytes: u64,
}

impl Track {
    fn new() -> Self {
        Self {
            handler: String::new(), timescale: 0, duration_ticks: 0, language: None, width: 0, height: 0,
            codec_id: String::new(), codec_name: "Unknown".into(), codec_string: None, profile: None,
            badge: crate::model::Badge::Neutral, bit_depth: None, chroma: None, scan_type: "unknown".into(),
            channels: 0, sample_rate: 0, audio_depth: None, runs: Vec::new(), ctts: Vec::new(),
            uniform_size: None, sizes: Vec::new(), frame_count: 0, stss_present: false, sync: Vec::new(),
            chunk_offsets: Vec::new(), stsc: Vec::new(), sample_bytes: 0,
        }
    }
}

fn parse_mp4(src: &dyn ReadAt, file_name: &str, cancel: &AtomicBool, progress: &mut dyn FnMut(Progress)) -> Result<Report, String> {
    let mut notes = Vec::new();
    let mut boxes = Vec::new();
    let mut tracks = Vec::new();
    let mut movie_timescale = 0u64;
    let mut movie_duration = 0u64;
    let mut major = String::new();
    let mut brands = Vec::new();
    let mut seen = 0u64;
    walk_iso(src, 0, src.len(), 0, &mut boxes, &mut tracks, &mut movie_timescale, &mut movie_duration, &mut major, &mut brands, &mut notes, &mut seen, cancel, progress, None)?;
    emit(progress, "Indexed container", src.len(), src.len(), seen, None);
    let mut video = Vec::new();
    let mut audio = Vec::new();
    let mut issues = Vec::new();
    let mut timing = None;
    for track in &tracks {
        let audio_ids = ["mp4a", "sowt", "twos", "lpcm", "in24", "in32", "fl32", "fl64", "ac-3", "ec-3", "Opus", "alac", ".mp3"];
        let as_audio = track.handler == "soun" || (track.handler != "vide" && audio_ids.contains(&track.codec_id.as_str()));
        let as_video = !as_audio && (track.handler == "vide" || track.width > 0);
        let timescale = if track.timescale > 0 { track.timescale } else { movie_timescale };
        let mut analysis = None;
        if timescale > 0 && !track.runs.is_empty() && track.frame_count > 0 {
            let mut result = analyze_timing(&TimingInput {
                timescale,
                declared_duration_ticks: Some(track.duration_ticks),
                runs: track.runs.clone(),
                ctts: track.ctts.clone(),
                uniform_size: None,
                size_table: None,
                sync_samples: if as_video { if track.stss_present { Some(track.sync.clone()) } else { None } } else { None },
                file_size: src.len(),
                data_start: 0,
                track_kind: if as_video { TrackKind::Video } else { TrackKind::Audio },
                skip_size_checks: true,
            });
            notes.extend(result.notes.drain(..));
            for mut issue in result.issues.drain(..) {
                if let Some(index) = issue.sample_index {
                    issue.byte_offset = locate(track, index);
                }
                issues.push(issue);
            }
            analysis = Some(result);
        }
        if !track.chunk_offsets.is_empty() && track.frame_count > 0 && (track.uniform_size.is_some() || !track.sizes.is_empty()) {
            let mut sample_index = 0u64;
            let mut stsc_i = 0usize;
            for (chunk_i, &chunk_off) in track.chunk_offsets.iter().enumerate() {
                let chunk_no = chunk_i as u64 + 1;
                while stsc_i + 1 < track.stsc.len() && track.stsc[stsc_i + 1].0 <= chunk_no { stsc_i += 1; }
                let spc = track.stsc.get(stsc_i).map(|s| s.1).unwrap_or(1);
                let mut pos = chunk_off;
                for _ in 0..spc {
                    if sample_index >= track.frame_count { break; }
                    let size = track.uniform_size.unwrap_or_else(|| track.sizes.get(sample_index as usize).copied().unwrap_or(0) as u64);
                    let time = if timescale > 0 { dts_of(track, sample_index) as f64 / timescale as f64 } else { 0.0 };
                    if size == 0 {
                        issues.push(simple_issue(IssueKind::ZeroSizeSample, Severity::Error, time, sample_index + 1, sample_index, Some(pos), format!("Frame {} has a sample size of 0.", sample_index + 1)));
                    } else if pos.saturating_add(size) > src.len() {
                        issues.push(simple_issue(IssueKind::TruncatedSample, Severity::Error, time, sample_index + 1, sample_index, Some(pos), format!("Frame {} at byte {pos} extends past the end of the file ({} bytes).", sample_index + 1, src.len())));
                        issues.push(simple_issue(IssueKind::TruncatedFile, Severity::Error, time, sample_index + 1, sample_index, Some(pos), format!("Sample data runs past the end of the file, starting at frame {}. The file looks truncated or the index is longer than the media.", sample_index + 1)));
                        break;
                    } else {
                        pos += size;
                    }
                    sample_index += 1;
                }
            }
        }
        let duration = if timescale > 0 && track.duration_ticks > 0 { Some(track.duration_ticks as f64 / timescale as f64) } else { None };
        let nominal_fps = analysis.as_ref().and_then(|a| a.nominal_delta).filter(|d| *d > 0).map(|d| timescale as f64 / d as f64);
        let bitrate = duration.filter(|d| *d > 0.0 && track.sample_bytes > 0).map(|d| track.sample_bytes as f64 * 8.0 / d);
        if as_video {
            if timing.is_none() {
                if let Some(a) = &analysis {
                    timing = Some(TimingSummary { frame_count: Some(a.frame_count), nominal_fps, vfr: a.vfr, max_gop_frames: a.max_gop_frames });
                }
            }
            video.push(VideoStream {
                index: video.len(),
                codec_id: if track.codec_id.is_empty() { "unknown".into() } else { track.codec_id.clone() },
                codec_name: track.codec_name.clone(),
                codec_string: track.codec_string.clone(),
                profile: track.profile.clone(),
                badge: track.badge.clone(),
                width: if track.width > 0 { Some(track.width) } else { None },
                height: if track.height > 0 { Some(track.height) } else { None },
                bit_depth: track.bit_depth,
                chroma: track.chroma.clone(),
                scan_type: track.scan_type.clone(),
                frame_rate: nominal_fps,
                frame_rate_mode: analysis.as_ref().map(|a| if a.vfr { "vfr" } else { "cfr" }).unwrap_or("unknown").into(),
                duration_sec: duration,
                bitrate,
                frame_count: Some(track.frame_count).filter(|n| *n > 0),
                language: track.language.clone(),
            });
        } else if as_audio {
            audio.push(AudioStream {
                index: audio.len(),
                codec_id: if track.codec_id.is_empty() { "unknown".into() } else { track.codec_id.clone() },
                codec_name: track.codec_name.clone(),
                codec_string: track.codec_string.clone(),
                profile: track.profile.clone(),
                channels: if track.channels > 0 { Some(track.channels) } else { None },
                sample_rate: if track.sample_rate > 0 { Some(track.sample_rate) } else { None },
                bit_depth: track.audio_depth.or(track.bit_depth),
                bitrate,
                duration_sec: duration,
                language: track.language.clone(),
            });
        }
    }
    let is_mov = major == "qt  " || brands.iter().any(|b| b == "qt  ");
    let mut duration_sec = if movie_timescale > 0 && movie_duration > 0 { Some(movie_duration as f64 / movie_timescale as f64) } else { None };
    if duration_sec.is_none() {
        duration_sec = video.iter().filter_map(|v| v.duration_sec).chain(audio.iter().filter_map(|a| a.duration_sec)).reduce(f64::max);
    }
    let mut report = empty_report(file_name, src.len(), if is_mov { "mov" } else { "mp4" }, if is_mov { "QuickTime MOV" } else { "MP4" });
    report.duration_sec = duration_sec;
    if let Some(d) = duration_sec.filter(|d| *d > 0.0) { report.overall_bitrate = Some(src.len() as f64 * 8.0 / d); }
    report.video = video;
    report.audio = audio;
    report.boxes = boxes;
    report.issues = issues;
    report.notes = notes;
    report.timing = timing;
    Ok(report)
}

fn simple_issue(kind: IssueKind, severity: Severity, time: f64, frame: u64, sample: u64, offset: Option<u64>, description: String) -> Issue {
    Issue { id: format!("{kind:?}-{frame}"), kind, severity, pass: 1, timestamp_sec: time, frame_number: Some(frame), description, byte_offset: offset, sample_index: Some(sample) }
}

fn dts_of(track: &Track, index: u64) -> u64 {
    let mut left = index;
    let mut dts = 0u64;
    for &(count, delta) in &track.runs {
        if left < count { return dts + left * delta; }
        left -= count;
        dts += count * delta;
    }
    dts
}

fn locate(track: &Track, index: u64) -> Option<u64> {
    if track.chunk_offsets.is_empty() { return None; }
    let mut sample = 0u64;
    let mut stsc_i = 0usize;
    for (chunk_i, &offset) in track.chunk_offsets.iter().enumerate() {
        let chunk_no = chunk_i as u64 + 1;
        while stsc_i + 1 < track.stsc.len() && track.stsc[stsc_i + 1].0 <= chunk_no { stsc_i += 1; }
        let spc = track.stsc.get(stsc_i).map(|s| s.1).unwrap_or(1);
        if index < sample + spc {
            let local = index - sample;
            let mut pos = offset;
            if let Some(size) = track.uniform_size { return Some(pos + local * size); }
            for i in 0..local {
                pos += track.sizes.get((sample + i) as usize).copied().unwrap_or(0) as u64;
            }
            return Some(pos);
        }
        sample += spc;
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn walk_iso(
    src: &dyn ReadAt,
    start: u64,
    end: u64,
    depth: u32,
    children: &mut Vec<BoxNode>,
    tracks: &mut Vec<Track>,
    movie_timescale: &mut u64,
    movie_duration: &mut u64,
    major: &mut String,
    brands: &mut Vec<String>,
    notes: &mut Vec<String>,
    seen: &mut u64,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(Progress),
    track_index: Option<usize>,
) -> Result<(), String> {
    if depth > 24 { return Ok(()); }
    let mut offset = start;
    while offset + 8 <= end && offset + 8 <= src.len() {
        if cancel.load(Ordering::Relaxed) { return Err("cancelled".into()); }
        let header = match src.slice_at(offset, 16.min((src.len() - offset) as usize).min((end - offset) as usize)) {
            Ok(h) => h,
            Err(_) => break,
        };
        if header.len() < 8 { break; }
        let size32 = be_u32(&header[..4]);
        let kind = fourcc(&header[4..8]);
        let (size, header_size) = if size32 == 1 {
            if header.len() < 16 { break; }
            (be_u64(&header[8..16]), 16u64)
        } else if size32 == 0 {
            (end.saturating_sub(offset), 8)
        } else {
            (size32 as u64, 8)
        };
        if size < header_size {
            notes.push(format!("Stopped at offset {offset}: box “{kind}” has an invalid size."));
            break;
        }
        let box_end = (offset + size).min(src.len());
        let mut node = BoxNode {
            id: format!("{kind}-{offset:x}"),
            kind: kind.clone(),
            label: iso_label(&kind).into(),
            offset,
            size,
            header_size,
            children: Vec::new(),
        };
        *seen += 1;
        if *seen < 12 || *seen % 40 == 0 {
            emit(progress, node.label.as_str(), box_end, src.len(), *seen, Some(ProgressBox {
                kind: kind.clone(), label: node.label.clone(), offset, size, header: header[..header_size as usize].to_vec(),
            }));
        }
        let payload = offset + header_size;
        if kind == "ftyp" {
            if let Ok(data) = src.slice_at(payload, (box_end - payload).min(256) as usize) {
                if data.len() >= 4 {
                    *major = fourcc(&data[..4]);
                    brands.push(major.clone());
                    let mut i = 8;
                    while i + 4 <= data.len() { brands.push(fourcc(&data[i..i + 4])); i += 4; }
                }
            }
        } else if kind == "mvhd" {
            if let Ok(data) = src.slice_at(payload, (box_end - payload).min(64) as usize) {
                if !data.is_empty() && data[0] == 1 && data.len() >= 32 {
                    *movie_timescale = be_u32(&data[20..24]) as u64;
                    *movie_duration = be_u64(&data[24..32]);
                } else if data.len() >= 20 {
                    *movie_timescale = be_u32(&data[12..16]) as u64;
                    *movie_duration = be_u32(&data[16..20]) as u64;
                }
            }
        } else if kind == "trak" {
            tracks.push(Track::new());
            let idx = tracks.len() - 1;
            walk_iso(src, payload, box_end, depth + 1, &mut node.children, tracks, movie_timescale, movie_duration, major, brands, notes, seen, cancel, progress, Some(idx))?;
        } else if kind == "meta" {
            walk_iso(src, payload + 4, box_end, depth + 1, &mut node.children, tracks, movie_timescale, movie_duration, major, brands, notes, seen, cancel, progress, track_index)?;
        } else if CONTAINERS.contains(&kind.as_str()) {
            walk_iso(src, payload, box_end, depth + 1, &mut node.children, tracks, movie_timescale, movie_duration, major, brands, notes, seen, cancel, progress, track_index)?;
        } else if let Some(idx) = track_index {
            if !matches!(kind.as_str(), "mdat" | "free" | "skip" | "wide") {
                parse_leaf(src, &mut tracks[idx], &kind, payload, box_end, notes);
            }
        } else if matches!(kind.as_str(), "trun" | "tfhd") && notes.iter().all(|n| !n.starts_with("Fragmented MP4")) {
            notes.push("Fragmented MP4 boxes are present. Timing uses the movie sample tables when they exist.".into());
        }
        children.push(node);
        offset += size;
        if size == 0 { break; }
    }
    Ok(())
}

fn parse_leaf(src: &dyn ReadAt, track: &mut Track, kind: &str, start: u64, end: u64, notes: &mut Vec<String>) {
    let len = end.saturating_sub(start);
    if len > 32 * 1024 * 1024 {
        notes.push(format!("Skipped a metadata box of {len} bytes at {start}."));
        return;
    }
    let Ok(data) = src.slice_at(start, len as usize) else { return };
    match kind {
        "tkhd" if data.len() >= 84 => {
            if data[0] == 1 && data.len() >= 96 {
                track.width = (be_u32(&data[88..92]) as f64 / 65536.0) as u32;
                track.height = (be_u32(&data[92..96]) as f64 / 65536.0) as u32;
            } else {
                track.width = (be_u32(&data[76..80]) as f64 / 65536.0) as u32;
                track.height = (be_u32(&data[80..84]) as f64 / 65536.0) as u32;
            }
        }
        "mdhd" if data.len() >= 20 => {
            if data[0] == 1 && data.len() >= 32 {
                track.timescale = be_u32(&data[20..24]) as u64;
                track.duration_ticks = be_u64(&data[24..32]);
                if data.len() >= 34 { track.language = lang(be_u16(&data[32..34])); }
            } else {
                track.timescale = be_u32(&data[12..16]) as u64;
                track.duration_ticks = be_u32(&data[16..20]) as u64;
                if data.len() >= 22 { track.language = lang(be_u16(&data[20..22])); }
            }
        }
        "hdlr" if data.len() >= 12 => track.handler = fourcc(&data[8..12]),
        "elst" => {
            if notes.iter().all(|n| !n.starts_with("A track has an edit list")) {
                notes.push("A track has an edit list. Timestamps are media times; the edit list is not applied.".into());
            }
        }
        "stts" => {
            if data.len() >= 8 {
                let count = be_u32(&data[4..8]) as usize;
                track.runs.clear();
                for i in 0..count {
                    let o = 8 + i * 8;
                    if o + 8 > data.len() { break; }
                    track.runs.push((be_u32(&data[o..o + 4]) as u64, be_u32(&data[o + 4..o + 8]) as u64));
                }
            }
        }
        "ctts" => {
            if data.len() >= 8 {
                let count = be_u32(&data[4..8]) as usize;
                track.ctts.clear();
                for i in 0..count {
                    let o = 8 + i * 8;
                    if o + 8 > data.len() { break; }
                    let raw = be_u32(&data[o + 4..o + 8]);
                    let offset = raw as i32 as i64;
                    track.ctts.push((be_u32(&data[o..o + 4]) as u64, offset));
                }
            }
        }
        "stss" => {
            track.stss_present = true;
            if data.len() >= 8 {
                let count = be_u32(&data[4..8]) as usize;
                track.sync.clear();
                for i in 0..count.min(2_000_000) {
                    let o = 8 + i * 4;
                    if o + 4 > data.len() { break; }
                    track.sync.push(be_u32(&data[o..o + 4]) as u64);
                }
            }
        }
        "stsc" => {
            if data.len() >= 8 {
                let count = be_u32(&data[4..8]) as usize;
                track.stsc.clear();
                for i in 0..count {
                    let o = 8 + i * 12;
                    if o + 8 > data.len() { break; }
                    track.stsc.push((be_u32(&data[o..o + 4]) as u64, be_u32(&data[o + 4..o + 8]) as u64));
                }
            }
        }
        "stsz" => {
            if data.len() >= 12 {
                let sample_size = be_u32(&data[4..8]) as u64;
                let count = be_u32(&data[8..12]) as u64;
                track.frame_count = count.min(5_000_000);
                if sample_size != 0 {
                    track.uniform_size = Some(sample_size);
                    track.sample_bytes = sample_size.saturating_mul(count);
                } else {
                    let cap = count.min(5_000_000) as usize;
                    track.sizes = Vec::with_capacity(cap);
                    let mut sum = 0u64;
                    for i in 0..cap {
                        let o = 12 + i * 4;
                        if o + 4 > data.len() { break; }
                        let sz = be_u32(&data[o..o + 4]);
                        track.sizes.push(sz);
                        sum += sz as u64;
                    }
                    track.sample_bytes = sum;
                    track.frame_count = track.sizes.len() as u64;
                }
            }
        }
        "stco" | "co64" => {
            if data.len() >= 8 {
                let count = be_u32(&data[4..8]) as usize;
                track.chunk_offsets.clear();
                for i in 0..count.min(5_000_000) {
                    if kind == "co64" {
                        let o = 8 + i * 8;
                        if o + 8 > data.len() { break; }
                        track.chunk_offsets.push(be_u64(&data[o..o + 8]));
                    } else {
                        let o = 8 + i * 4;
                        if o + 4 > data.len() { break; }
                        track.chunk_offsets.push(be_u32(&data[o..o + 4]) as u64);
                    }
                }
            }
        }
        "stsd" => parse_stsd(track, data),
        "stz2" => notes.push("Compact sample sizes (stz2) were seen. Per-sample sizes may be incomplete.".into()),
        _ => {}
    }
}

fn parse_stsd(track: &mut Track, data: &[u8]) {
    if data.len() < 16 { return; }
    let entry_size = be_u32(&data[8..12]) as usize;
    if entry_size < 8 || 8 + entry_size > data.len() { return; }
    let entry = &data[8..8 + entry_size];
    let format = fourcc(&entry[4..8]);
    track.codec_id = format.clone();
    let audio_ids = ["mp4a", "sowt", "twos", "lpcm", "in24", "in32", "fl32", "fl64", "ac-3", "ec-3", "Opus", "alac", ".mp3", "ulaw", "alaw"];
    let is_audio = track.handler == "soun" || audio_ids.contains(&format.as_str());
    if is_audio && entry.len() >= 36 {
        track.channels = be_u16(&entry[24..26]) as u32;
        let depth = be_u16(&entry[26..28]) as u32;
        if depth > 0 { track.audio_depth = Some(depth); }
        track.sample_rate = (be_u32(&entry[32..36]) >> 16) as u32;
        let (name, codec_string, bits) = audio_fourcc(&format);
        track.codec_name = name;
        track.codec_string = codec_string;
        if track.audio_depth.is_none() { track.audio_depth = bits; }
        if let Some(aac) = find_aac(entry) {
            track.codec_name = aac.0;
            track.codec_string = Some(aac.1);
            if let Some(profile) = aac.2 { track.profile = Some(profile); }
        }
        return;
    }
    if entry.len() >= 36 {
        track.width = be_u16(&entry[32..34]) as u32;
        track.height = be_u16(&entry[34..36]) as u32;
    }
    let mut codec = from_fourcc(&format);
    let mut o = 86.min(entry.len());
    while o + 8 <= entry.len() {
        let size = be_u32(&entry[o..o + 4]) as usize;
        if size < 8 || o + size > entry.len() { break; }
        let child = fourcc(&entry[o + 4..o + 8]);
        let payload = &entry[o + 8..o + size];
        if child == "avcC" { codec = describe_avc(payload, &format); }
        if child == "hvcC" { codec = describe_hevc(payload, &format); }
        if child == "av1C" { codec = describe_av1(payload); }
        if child == "fiel" && !payload.is_empty() {
            codec.scan_type = if payload[0] == 1 { "progressive".into() } else if payload[0] == 2 { "interlaced".into() } else { codec.scan_type.clone() };
        }
        o += size;
    }
    track.codec_name = codec.codec_name;
    track.codec_string = codec.codec_string;
    track.profile = codec.profile;
    track.badge = codec.badge;
    track.bit_depth = codec.bit_depth;
    track.chroma = codec.chroma;
    track.scan_type = codec.scan_type;
}

fn find_aac(entry: &[u8]) -> Option<(String, String, Option<String>)> {
    let window = entry.windows(2).position(|w| w == [0x11, 0x90]);
    if window.is_some() { return Some(("AAC-LC".into(), "mp4a.40.2".into(), Some("LC".into()))); }
    if entry.windows(1).any(|w| w[0] == 0x40) { return Some(("AAC".into(), "mp4a.40.2".into(), None)); }
    None
}

fn lang(code: u16) -> Option<String> {
    let a = (((code >> 10) & 31) as u8).saturating_add(0x60) as char;
    let b = (((code >> 5) & 31) as u8).saturating_add(0x60) as char;
    let c = ((code & 31) as u8).saturating_add(0x60) as char;
    let s = format!("{a}{b}{c}");
    if s == "und" || !s.chars().all(|ch| ch.is_ascii_lowercase()) { None } else { Some(s) }
}

fn parse_riff(src: &dyn ReadAt, file_name: &str, cancel: &AtomicBool, progress: &mut dyn FnMut(Progress)) -> Result<Report, String> {
    let head = src.slice_at(0, 12)?;
    let form = fourcc(&head[8..12]);
    if form == "WAVE" { return Ok(parse_wave(src, file_name, cancel, progress)); }
    if form == "AVI " { return Ok(parse_avi(src, file_name, progress)); }
    let mut report = empty_report(file_name, src.len(), "wav", &format!("RIFF {}", form.trim()));
    report.notes.push(format!("RIFF form “{}” is recognized, but only WAVE and AVI are inspected.", form.trim()));
    Ok(report)
}

fn parse_wave(src: &dyn ReadAt, file_name: &str, cancel: &AtomicBool, progress: &mut dyn FnMut(Progress)) -> Report {
    let mut boxes = vec![BoxNode { id: "RIFF-0".into(), kind: "RIFF".into(), label: "RIFF container".into(), offset: 0, size: src.len(), header_size: 12, children: Vec::new() }];
    let mut offset = 12u64;
    let mut channels = 0u32;
    let mut sample_rate = 0u32;
    let mut bits = 0u32;
    let mut format = 1u16;
    let mut byte_rate = 0u32;
    let mut data_size = 0u64;
    let mut seen = 0u64;
    while offset + 8 <= src.len() {
        if cancel.load(Ordering::Relaxed) { break; }
        let Ok(hdr) = src.slice_at(offset, 8) else { break };
        let kind = fourcc(hdr);
        let size = le_u32(&hdr[4..8]) as u64;
        if kind.trim() == "fmt" && size >= 16 {
            if let Ok(body) = src.slice_at(offset + 8, size.min(64) as usize) {
                if body.len() >= 16 {
                    format = le_u16(&body[..2]);
                    channels = le_u16(&body[2..4]) as u32;
                    sample_rate = le_u32(&body[4..8]);
                    byte_rate = le_u32(&body[8..12]);
                    bits = le_u16(&body[14..16]) as u32;
                }
            }
        }
        if kind.trim() == "data" {
            data_size = if size == 0xffff_ffff { src.len().saturating_sub(offset + 8) } else { size };
        }
        seen += 1;
        emit(progress, if kind.trim() == "fmt" { "Format" } else if kind.trim() == "data" { "Sample data" } else { "Chunk" }, offset + 8, src.len(), seen, Some(ProgressBox {
            kind: kind.trim().into(), label: kind.trim().into(), offset, size: 8 + size, header: hdr.to_vec(),
        }));
        boxes[0].children.push(BoxNode { id: format!("{}-{offset:x}", kind.trim()), kind: kind.trim().into(), label: if kind.trim() == "fmt" { "Format" } else if kind.trim() == "data" { "Sample data" } else { "Chunk" }.into(), offset, size: 8 + size, header_size: 8, children: Vec::new() });
        if size == 0xffff_ffff { break; }
        let advance = 8 + size + (size % 2);
        if advance < 8 { break; }
        offset += advance;
    }
    let duration = if byte_rate > 0 && data_size > 0 { Some(data_size as f64 / byte_rate as f64) } else { None };
    let codec_name = if format == 1 { format!("PCM {bits}-bit") } else if format == 3 { format!("PCM float {bits}-bit") } else { format!("WAVE format {format}") };
    let mut report = empty_report(file_name, src.len(), "wav", "WAVE");
    report.duration_sec = duration;
    if let Some(d) = duration.filter(|d| *d > 0.0) { report.overall_bitrate = Some(src.len() as f64 * 8.0 / d); }
    if channels > 0 {
        report.audio.push(AudioStream {
            index: 0, codec_id: codec_name.clone(), codec_name, codec_string: if format == 1 { Some("pcm".into()) } else { None },
            profile: None, channels: Some(channels), sample_rate: Some(sample_rate), bit_depth: Some(bits).filter(|b| *b > 0),
            bitrate: if byte_rate > 0 { Some(byte_rate as f64 * 8.0) } else { None }, duration_sec: duration, language: None,
        });
    }
    report.boxes = boxes;
    report
}

fn parse_avi(src: &dyn ReadAt, file_name: &str, progress: &mut dyn FnMut(Progress)) -> Report {
    let mut report = empty_report(file_name, src.len(), "avi", "AVI");
    report.notes.push("AVI timing comes from the stream header and index. It is not a per-frame timestamp table.".into());
    emit(progress, "AVI header", 12, src.len(), 1, None);
    // A lightweight scan of the header list only: read up to 1 MB looking for avih/strh/strf strings is less accurate
    // than a chunk walk, so walk chunks but skip movi payloads.
    let mut offset = 12u64;
    let mut width = 0u32;
    let mut height = 0u32;
    let mut four = String::new();
    let mut scale = 0u32;
    let mut rate = 0u32;
    let mut frames = 0u32;
    while offset + 8 <= src.len() {
        let Ok(hdr) = src.slice_at(offset, 8) else { break };
        let kind = fourcc(hdr);
        let size = le_u32(&hdr[4..8]) as u64;
        if kind == "LIST" && size >= 4 {
            if let Ok(t) = src.slice_at(offset + 8, 4) {
                let list = fourcc(t);
                if list != "movi" {
                    // descend by continuing inside; the outer advance still skips the whole list,
                    // so parse the first 256 KB of hdrl inline.
                    if list == "hdrl" {
                        let window = (size - 4).min(256 * 1024) as usize;
                        if let Ok(body) = src.slice_at(offset + 12, window) {
                            scan_avi_header(body, &mut width, &mut height, &mut four, &mut scale, &mut rate, &mut frames);
                        }
                    }
                }
            }
        }
        let advance = 8 + size + (size % 2);
        if advance < 8 { break; }
        offset += advance;
        if offset > src.len() { break; }
    }
    let fps = if scale > 0 && rate > 0 { Some(rate as f64 / scale as f64) } else { None };
    let codec = from_fourcc(if four.is_empty() { "    " } else { &four });
    let duration = fps.zip(Some(frames)).filter(|(_, f)| *f > 0).map(|(fps, f)| f as f64 / fps);
    if width > 0 {
        report.video.push(VideoStream {
            index: 0,
            codec_id: if four.is_empty() { "vids".into() } else { four.clone() },
            codec_name: if codec.codec_name == four || codec.codec_name.trim().is_empty() { four.clone() } else { codec.codec_name },
            codec_string: Some(four),
            profile: codec.profile,
            badge: codec.badge,
            width: Some(width),
            height: Some(height),
            bit_depth: codec.bit_depth,
            chroma: codec.chroma,
            scan_type: "unknown".into(),
            frame_rate: fps,
            frame_rate_mode: "cfr".into(),
            duration_sec: duration,
            bitrate: None,
            frame_count: if frames > 0 { Some(frames as u64) } else { None },
            language: None,
        });
        report.duration_sec = duration;
        report.timing = Some(TimingSummary { frame_count: if frames > 0 { Some(frames as u64) } else { None }, nominal_fps: fps, vfr: false, max_gop_frames: None });
    }
    if let Some(d) = report.duration_sec.filter(|d| *d > 0.0) { report.overall_bitrate = Some(src.len() as f64 * 8.0 / d); }
    report
}

fn scan_avi_header(body: &[u8], width: &mut u32, height: &mut u32, four: &mut String, scale: &mut u32, rate: &mut u32, frames: &mut u32) {
    let mut i = 0;
    while i + 8 <= body.len() {
        let kind = fourcc(&body[i..i + 4]);
        let size = le_u32(&body[i + 4..i + 8]) as usize;
        let data = i + 8;
        if kind == "avih" && data + 40 <= body.len() {
            *frames = le_u32(&body[data + 16..data + 20]);
            *width = le_u32(&body[data + 32..data + 36]);
            *height = le_u32(&body[data + 36..data + 40]);
        }
        if kind == "strh" && data + 36 <= body.len() && &body[data..data + 4] == b"vids" {
            *four = fourcc(&body[data + 4..data + 8]);
            *scale = le_u32(&body[data + 20..data + 24]);
            *rate = le_u32(&body[data + 24..data + 28]);
            *frames = le_u32(&body[data + 32..data + 36]);
        }
        if kind == "strf" && data + 20 <= body.len() {
            let bi = le_u32(&body[data..data + 4]);
            if bi >= 40 {
                if *width == 0 { *width = le_u32(&body[data + 4..data + 8]); }
                if *height == 0 { *height = le_u32(&body[data + 8..data + 12]); }
                let tag = fourcc(&body[data + 16..data + 20]);
                if !tag.trim().is_empty() { *four = tag; }
            }
        }
        let advance = 8 + size + (size % 2);
        if advance < 8 { break; }
        i += advance;
    }
}

fn parse_mp3(src: &dyn ReadAt, file_name: &str) -> Report {
    let mut report = empty_report(file_name, src.len(), "mp3", "MPEG audio");
    let window_len = 4096.min(src.len() as usize);
    let Ok(window) = src.slice_at(0, window_len) else { return report };
    let mut at = 0usize;
    if window.len() >= 10 && &window[..3] == b"ID3" {
        let size = ((window[6] as usize & 0x7f) << 21) | ((window[7] as usize & 0x7f) << 14) | ((window[8] as usize & 0x7f) << 7) | (window[9] as usize & 0x7f);
        at = 10 + size;
    }
    let search_from = at.min(window.len().saturating_sub(4));
    let Some(rel) = window[search_from..].windows(2).position(|w| w[0] == 0xff && w[1] & 0xe0 == 0xe0) else {
        report.notes.push("No MPEG audio frame sync was found.".into());
        return report;
    };
    let i = search_from + rel;
    if i + 4 > window.len() { return report; }
    let h = be_u32(&window[i..i + 4]);
    let version = (h >> 19) & 3;
    let bitrate_index = (h >> 12) & 0xf;
    let sample_index = (h >> 10) & 3;
    let channel_mode = (h >> 6) & 3;
    let rates = if version == 3 { [44100u32, 48000, 32000] } else { [22050, 24000, 16000] };
    let table = if version == 3 { [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0] } else { [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0] };
    let kbps = table.get(bitrate_index as usize).copied().unwrap_or(0);
    let sample_rate = rates.get(sample_index as usize).copied().unwrap_or(0);
    let duration = if kbps > 0 { Some((src.len().saturating_sub(at as u64) as f64 * 8.0) / (kbps as f64 * 1000.0)) } else { None };
    report.duration_sec = duration;
    report.overall_bitrate = if kbps > 0 { Some(kbps as f64 * 1000.0) } else { None };
    report.audio.push(AudioStream {
        index: 0,
        codec_id: "mp3".into(),
        codec_name: format!("MPEG {} Layer III", if version == 3 { "1" } else { "2" }),
        codec_string: Some("mp3".into()),
        profile: Some("Layer III".into()),
        channels: Some(if channel_mode == 3 { 1 } else { 2 }),
        sample_rate: Some(sample_rate).filter(|n| *n > 0),
        bit_depth: None,
        bitrate: if kbps > 0 { Some(kbps as f64 * 1000.0) } else { None },
        duration_sec: duration,
        language: None,
    });
    report
}

fn parse_mxf(src: &dyn ReadAt, file_name: &str) -> Report {
    let mut report = empty_report(file_name, src.len(), "mxf", "MXF");
    report.notes.push("MXF is recognized from the partition-pack key. This probe reads the header partition only and does not walk body partitions or the full index.".into());
    if let Ok(head) = src.slice_at(0, 256.min(src.len() as usize)) {
        if head.len() > 16 && head[16] < 0x80 {
            let value = 17;
            if head.len() >= value + 80 {
                let op = &head[value + 64..value + 80];
                report.notes.push(format!("Operational pattern UL: {}", op.iter().map(|b| format!("{b:02x}")).collect::<Vec<_>>().join(" ")));
            }
        }
    }
    report
}

fn parse_matroska(src: &dyn ReadAt, file_name: &str, cancel: &AtomicBool, progress: &mut dyn FnMut(Progress)) -> Result<Report, String> {
    let mut notes = Vec::new();
    let mut boxes = Vec::new();
    let mut tracks: Vec<MkTrack> = Vec::new();
    let mut doc_type = "matroska".to_string();
    let mut scale = 1_000_000u64;
    let mut duration_units: Option<f64> = None;
    let mut cluster_count = 0u64;
    let mut first_cluster = 0u64;
    let mut seen = 0u64;
    walk_ebml(src, 0, src.len(), 0, &mut boxes, &mut tracks, &mut doc_type, &mut scale, &mut duration_units, &mut cluster_count, &mut first_cluster, &mut seen, cancel, progress, &mut notes)?;
    if cluster_count > 0 {
        boxes.push(BoxNode { id: "clusters".into(), kind: "Clusters".into(), label: format!("Clusters × {cluster_count}"), offset: first_cluster, size: src.len().saturating_sub(first_cluster), header_size: 0, children: Vec::new() });
    }
    let duration = duration_units.map(|u| u * scale as f64 / 1e9);
    let mut video = Vec::new();
    let mut audio = Vec::new();
    let mut issues = Vec::new();
    let mut timing = None;
    for track in &tracks {
        let mut codec = matroska_codec(&track.codec_id);
        if track.codec_id == "V_MPEG4/ISO/AVC" {
            if let Some(priv_data) = &track.private { codec = describe_avc(priv_data, "avc1"); }
        }
        if track.codec_id == "V_MPEGH/ISO/HEVC" {
            if let Some(priv_data) = &track.private { codec = describe_hevc(priv_data, "hvc1"); }
        }
        if track.track_type == 1 {
            let runs = deltas(&track.times_ns);
            let frame_count = runs.iter().map(|r| r.0).sum::<u64>();
            if frame_count > 0 {
                let analysis = analyze_timing(&TimingInput {
                    timescale: 1_000_000_000,
                    declared_duration_ticks: duration.map(|d| (d * 1e9).round() as u64),
                    runs,
                    ctts: Vec::new(),
                    uniform_size: None,
                    size_table: None,
                    sync_samples: Some(track.keyframes.clone()),
                    file_size: src.len(),
                    data_start: 0,
                    track_kind: TrackKind::Video,
                    skip_size_checks: true,
                });
                notes.extend(analysis.notes.clone());
                issues.extend(analysis.issues);
                if timing.is_none() {
                    timing = Some(TimingSummary {
                        frame_count: Some(track.times_ns.len() as u64),
                        nominal_fps: analysis.nominal_delta.filter(|d| *d > 0).map(|d| 1e9 / d as f64),
                        vfr: analysis.vfr,
                        max_gop_frames: analysis.max_gop_frames,
                    });
                }
            }
            video.push(VideoStream {
                index: video.len(),
                codec_id: if track.codec_id.is_empty() { "unknown".into() } else { track.codec_id.clone() },
                codec_name: codec.codec_name,
                codec_string: codec.codec_string,
                profile: codec.profile,
                badge: codec.badge,
                width: track.width,
                height: track.height,
                bit_depth: codec.bit_depth.or(track.bit_depth),
                chroma: codec.chroma,
                scan_type: "unknown".into(),
                frame_rate: track.default_duration_ns.filter(|n| *n > 0).map(|n| 1e9 / n as f64).or(timing.as_ref().and_then(|t| t.nominal_fps)),
                frame_rate_mode: timing.as_ref().map(|t| if t.vfr { "vfr" } else { "cfr" }).unwrap_or("unknown").into(),
                duration_sec: duration,
                bitrate: None,
                frame_count: if track.times_ns.is_empty() { None } else { Some(track.times_ns.len() as u64) },
                language: None,
            });
        } else if track.track_type == 2 {
            audio.push(AudioStream {
                index: audio.len(),
                codec_id: track.codec_id.clone(),
                codec_name: codec.codec_name,
                codec_string: codec.codec_string,
                profile: None,
                channels: track.channels,
                sample_rate: track.sample_rate.map(|n| n.round() as u32),
                bit_depth: track.bit_depth,
                bitrate: None,
                duration_sec: duration,
                language: None,
            });
        }
    }
    let webm = doc_type.eq_ignore_ascii_case("webm");
    let mut report = empty_report(file_name, src.len(), if webm { "webm" } else { "mkv" }, if webm { "WebM" } else { "Matroska" });
    report.duration_sec = duration;
    if let Some(d) = duration.filter(|d| *d > 0.0) { report.overall_bitrate = Some(src.len() as f64 * 8.0 / d); }
    report.video = video;
    report.audio = audio;
    report.boxes = boxes;
    report.issues = issues;
    report.notes = notes;
    report.timing = timing;
    Ok(report)
}

struct MkTrack {
    number: u64,
    track_type: u64,
    codec_id: String,
    width: Option<u32>,
    height: Option<u32>,
    channels: Option<u32>,
    sample_rate: Option<f64>,
    bit_depth: Option<u32>,
    default_duration_ns: Option<u64>,
    private: Option<Vec<u8>>,
    times_ns: Vec<u64>,
    keyframes: Vec<u64>,
}

fn deltas(times: &[u64]) -> Vec<(u64, u64)> {
    let mut runs: Vec<(u64, u64)> = Vec::new();
    for pair in times.windows(2) {
        let delta = pair[1].saturating_sub(pair[0]);
        if let Some(last) = runs.last_mut() {
            if last.1 == delta { last.0 += 1; continue; }
        }
        runs.push((1u64, delta));
    }
    runs
}

#[allow(clippy::too_many_arguments)]
fn walk_ebml(
    src: &dyn ReadAt,
    start: u64,
    end: u64,
    depth: u32,
    children: &mut Vec<BoxNode>,
    tracks: &mut Vec<MkTrack>,
    doc_type: &mut String,
    scale: &mut u64,
    duration_units: &mut Option<f64>,
    cluster_count: &mut u64,
    first_cluster: &mut u64,
    seen: &mut u64,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(Progress),
    notes: &mut Vec<String>,
) -> Result<(), String> {
    let mut offset = start;
    let mut open: Option<usize> = None;
    while offset + 2 <= end && offset + 2 <= src.len() {
        if cancel.load(Ordering::Relaxed) { return Err("cancelled".into()); }
        let Some(el) = read_element(src, offset)? else { break };
        let payload = offset + el.header as u64;
        let element_end = if el.unknown { end } else { (payload + el.size).min(src.len()) };
        *seen += 1;
        let name = ebml_name(el.id);
        if depth < 6 && matches!(el.id, 0x1a45dfa3 | 0x4282 | 0x18538067 | 0x1549a966 | 0x1654ae6b | 0xae | 0xe0 | 0xe1 | 0x1c53bb6b) {
            children.push(BoxNode { id: format!("{name}-{offset:x}"), kind: name.into(), label: name.into(), offset, size: if el.unknown { element_end.saturating_sub(offset) } else { el.header as u64 + el.size }, header_size: el.header as u64, children: Vec::new() });
        }
        if *seen < 8 || *seen % 80 == 0 {
            let header = src.slice_at(offset, el.header.min(12)).unwrap_or(&[]);
            emit(progress, name, element_end, src.len(), *seen, Some(ProgressBox { kind: name.into(), label: name.into(), offset, size: el.header as u64 + el.size, header: header.to_vec() }));
        }
        match el.id {
            0x4282 if !el.unknown && el.size < 64 => {
                if let Ok(raw) = src.slice_at(payload, el.size as usize) { *doc_type = String::from_utf8_lossy(raw).trim_matches('\0').to_string(); }
            }
            0x2ad7b1 if !el.unknown && el.size <= 8 => {
                if let Ok(raw) = src.slice_at(payload, el.size as usize) { *scale = uint_bytes(raw).max(1); }
            }
            0x4489 if !el.unknown && el.size <= 8 => {
                if let Ok(raw) = src.slice_at(payload, el.size as usize) { *duration_units = float_bytes(raw); }
            }
            0xae => {
                tracks.push(MkTrack { number: tracks.len() as u64 + 1, track_type: 0, codec_id: String::new(), width: None, height: None, channels: None, sample_rate: None, bit_depth: None, default_duration_ns: None, private: None, times_ns: Vec::new(), keyframes: Vec::new() });
                let mut bucket = Vec::new();
                walk_ebml(src, payload, element_end, depth + 1, &mut bucket, tracks, doc_type, scale, duration_units, cluster_count, first_cluster, seen, cancel, progress, notes)?;
                if children.last().is_some_and(|n| n.offset == offset) {
                    if let Some(node) = children.last_mut() { node.children.append(&mut bucket); }
                }
            }
            0x1f43b675 => {
                if *cluster_count == 0 { *first_cluster = offset; }
                *cluster_count += 1;
                read_cluster(src, payload, element_end, *scale, tracks, cancel)?;
            }
            0x1a45dfa3 | 0x18538067 | 0x1549a966 | 0x1654ae6b | 0xe0 | 0xe1 | 0x1c53bb6b => {
                let mut bucket = Vec::new();
                walk_ebml(src, payload, element_end, depth + 1, &mut bucket, tracks, doc_type, scale, duration_units, cluster_count, first_cluster, seen, cancel, progress, notes)?;
                if children.last().is_some_and(|n| n.offset == offset) {
                    if let Some(node) = children.last_mut() { node.children.append(&mut bucket); }
                }
            }
            _ => {
                if let Some(idx) = tracks.len().checked_sub(1).filter(|_| depth > 1) {
                    apply_track_field(src, &mut tracks[idx], el.id, payload, el.size, el.unknown)?;
                }
                let _ = open;
            }
        }
        if el.unknown { break; }
        let next = payload + el.size;
        if next <= offset { break; }
        offset = next;
    }
    Ok(())
}

fn apply_track_field(src: &dyn ReadAt, track: &mut MkTrack, id: u64, payload: u64, size: u64, unknown: bool) -> Result<(), String> {
    if unknown || size > 1_048_576 { return Ok(()); }
    let raw = src.slice_at(payload, size as usize)?;
    match id {
        0xd7 => track.number = uint_bytes(raw),
        0x83 => track.track_type = uint_bytes(raw),
        0x86 => track.codec_id = String::from_utf8_lossy(raw).trim_matches('\0').to_string(),
        0xb0 => track.width = Some(uint_bytes(raw) as u32),
        0xba => track.height = Some(uint_bytes(raw) as u32),
        0x9f => track.channels = Some(uint_bytes(raw) as u32),
        0x6264 => track.bit_depth = Some(uint_bytes(raw) as u32),
        0xb5 => track.sample_rate = float_bytes(raw),
        0x23e383 => track.default_duration_ns = Some(uint_bytes(raw)),
        0x63a2 => track.private = Some(raw.to_vec()),
        _ => {}
    }
    Ok(())
}

fn read_cluster(src: &dyn ReadAt, start: u64, end: u64, scale: u64, tracks: &mut [MkTrack], cancel: &AtomicBool) -> Result<(), String> {
    let mut cursor = start;
    let mut cluster_units = 0u64;
    while cursor + 2 <= end && cursor + 2 <= src.len() {
        if cancel.load(Ordering::Relaxed) { return Err("cancelled".into()); }
        let Some(el) = read_element(src, cursor)? else { break };
        let payload = cursor + el.header as u64;
        if el.id == 0xe7 && !el.unknown && el.size <= 8 {
            if let Ok(raw) = src.slice_at(payload, el.size as usize) { cluster_units = uint_bytes(raw); }
        } else if (el.id == 0xa3 || el.id == 0xa1) && !el.unknown {
            read_block(src, payload, el.size, cluster_units, scale, tracks)?;
        } else if el.id == 0xa0 && !el.unknown {
            read_cluster(src, payload, (payload + el.size).min(end), scale, tracks, cancel)?;
        }
        if el.unknown { break; }
        let next = payload + el.size;
        if next <= cursor { break; }
        cursor = next;
    }
    Ok(())
}

fn read_block(src: &dyn ReadAt, payload: u64, size: u64, cluster_units: u64, scale: u64, tracks: &mut [MkTrack]) -> Result<(), String> {
    if size < 4 { return Ok(()); }
    let peek = src.slice_at(payload, 16.min(size as usize))?;
    let Some(track_v) = read_vint(peek, 0, false) else { return Ok(()) };
    if track_v.len + 3 > peek.len() { return Ok(()); }
    let raw_tc = ((peek[track_v.len] as u16) << 8) | peek[track_v.len + 1] as u16;
    let signed = raw_tc as i16 as i64;
    let flags = peek[track_v.len + 2];
    if let Some(track) = tracks.iter_mut().find(|t| t.number == track_v.value && t.track_type == 1) {
        if track.times_ns.len() < 5_000_000 {
            let units = cluster_units as i64 + signed;
            track.times_ns.push((units.max(0) as u64).saturating_mul(scale));
            if flags & 0x80 != 0 { track.keyframes.push(track.times_ns.len() as u64); }
        }
    }
    Ok(())
}

struct El { id: u64, header: usize, size: u64, unknown: bool }

fn read_element(src: &dyn ReadAt, offset: u64) -> Result<Option<El>, String> {
    if offset + 2 > src.len() { return Ok(None); }
    let peek = src.slice_at(offset, 12.min((src.len() - offset) as usize))?;
    let Some(id) = read_vint(peek, 0, true) else { return Ok(None) };
    let Some(size) = read_vint(peek, id.len, false) else { return Ok(None) };
    Ok(Some(El { id: id.value, header: id.len + size.len, size: size.value, unknown: size.unknown }))
}

struct Vint { value: u64, len: usize, unknown: bool }

fn read_vint(data: &[u8], offset: usize, keep_marker: bool) -> Option<Vint> {
    if offset >= data.len() || data[offset] == 0 { return None; }
    let first = data[offset];
    let mut mask = 0x80u8;
    let mut len = 1usize;
    while len <= 8 && first & mask == 0 { mask >>= 1; len += 1; }
    if len > 8 || offset + len > data.len() { return None; }
    let mut value = if keep_marker { first as u64 } else { (first & (mask - 1)) as u64 };
    if keep_marker { value = first as u64; }
    for i in 1..len { value = value * 256 + data[offset + i] as u64; }
    let unknown = if keep_marker { false } else {
        let bits = 7 * len;
        let max = if bits >= 63 { u64::MAX } else { (1u64 << bits) - 1 };
        value == max
    };
    Some(Vint { value, len, unknown })
}

fn uint_bytes(data: &[u8]) -> u64 {
    let mut n = 0u64;
    for b in data { n = n * 256 + *b as u64; }
    n
}

fn float_bytes(data: &[u8]) -> Option<f64> {
    if data.len() == 4 { Some(f32::from_be_bytes(data.try_into().ok()?) as f64) }
    else if data.len() == 8 { Some(f64::from_be_bytes(data.try_into().ok()?)) }
    else { None }
}

fn ebml_name(id: u64) -> &'static str {
    match id {
        0x1a45dfa3 => "EBML",
        0x4282 => "DocType",
        0x18538067 => "Segment",
        0x1549a966 => "Info",
        0x2ad7b1 => "TimecodeScale",
        0x4489 => "Duration",
        0x1654ae6b => "Tracks",
        0xae => "TrackEntry",
        0x86 => "CodecID",
        0xe0 => "Video",
        0xe1 => "Audio",
        0x1f43b675 => "Cluster",
        0xa3 => "SimpleBlock",
        0x1c53bb6b => "Cues",
        _ => "EBML element",
    }
}
