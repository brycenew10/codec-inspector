use crate::model::{
    Issue, IssueKind, Severity, GAP_FACTOR, JITTER_RATIO, LONG_GOP_FRAMES, LONG_GOP_SECONDS, MAX_ISSUES,
    MAX_SAMPLES, SHORT_FACTOR,
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum TrackKind {
    Video,
    Audio,
}

pub struct TimingInput {
    pub timescale: u64,
    pub declared_duration_ticks: Option<u64>,
    pub runs: Vec<(u64, u64)>,
    pub ctts: Vec<(u64, i64)>,
    pub uniform_size: Option<u64>,
    pub size_table: Option<Vec<u64>>,
    pub sync_samples: Option<Vec<u64>>,
    pub file_size: u64,
    pub data_start: u64,
    pub track_kind: TrackKind,
    pub skip_size_checks: bool,
}

pub struct TimingAnalysis {
    pub issues: Vec<Issue>,
    pub notes: Vec<String>,
    pub nominal_delta: Option<u64>,
    pub frame_count: u64,
    pub vfr: bool,
    pub max_gop_frames: Option<u64>,
    pub duration_ticks: u64,
}

struct OpenGroup {
    kind: IssueKind,
    frame_number: u64,
    timestamp_sec: f64,
    count: u64,
    delta: u64,
    byte_offset: Option<u64>,
    sample_index: u64,
}

pub fn analyze_timing(input: &TimingInput) -> TimingAnalysis {
    let mut notes = Vec::new();
    let mut issues = Vec::new();
    let mut seq = 0u32;
    let nominal = nominal_from_runs(&input.runs);
    let timescale = if input.timescale == 0 { 1 } else { input.timescale };
    let mut open: Option<OpenGroup> = None;
    let mut ctts_i = 0usize;
    let mut ctts_left = input.ctts.first().map(|r| r.0).unwrap_or(0);
    let mut sample_index = 0u64;
    let mut dts = 0u64;
    let mut byte = input.data_start;
    let have_sizes = input.uniform_size.is_some() || input.size_table.as_ref().map(|t| !t.is_empty()).unwrap_or(false);
    let mut sizes_stopped = input.skip_size_checks || !have_sizes;
    let offset_limit = timescale.saturating_mul(LONG_GOP_SECONDS);

    let mut flush = |open: &mut Option<OpenGroup>, issues: &mut Vec<Issue>, seq: &mut u32| {
        if let Some(group) = open.take() {
            push_issue(issues, seq, Issue {
                id: String::new(),
                kind: group.kind.clone(),
                severity: severity_for(&group.kind),
                pass: 1,
                timestamp_sec: group.timestamp_sec,
                frame_number: Some(group.frame_number),
                description: describe_group(&group, nominal, timescale),
                byte_offset: group.byte_offset,
                sample_index: Some(group.sample_index),
            });
        }
    };

    'outer: for &(count, delta) in &input.runs {
        if count == 0 { continue; }
        for _ in 0..count {
            if sample_index >= MAX_SAMPLES {
                notes.push(format!("Timing walk stopped after {MAX_SAMPLES} samples. Later frames were not judged individually."));
                break 'outer;
            }
            let frame = sample_index + 1;
            while ctts_i < input.ctts.len() && ctts_left == 0 {
                ctts_i += 1;
                ctts_left = input.ctts.get(ctts_i).map(|r| r.0).unwrap_or(0);
            }
            let comp = if input.ctts.is_empty() || ctts_i >= input.ctts.len() {
                0
            } else {
                ctts_left = ctts_left.saturating_sub(1);
                input.ctts[ctts_i].1
            };
            let cts = dts as i64 + comp;
            let size = if sizes_stopped { None } else { size_of(input, sample_index) };
            let sample_start = byte;
            if !sizes_stopped {
                if let Some(size) = size {
                    if size == 0 {
                        push_issue(&mut issues, &mut seq, Issue {
                            id: String::new(),
                            kind: IssueKind::ZeroSizeSample,
                            severity: Severity::Error,
                            pass: 1,
                            timestamp_sec: dts as f64 / timescale as f64,
                            frame_number: Some(frame),
                            description: format!("Frame {frame} has a sample size of 0."),
                            byte_offset: Some(byte),
                            sample_index: Some(sample_index),
                        });
                    } else if byte.saturating_add(size) > input.file_size {
                        push_issue(&mut issues, &mut seq, Issue {
                            id: String::new(),
                            kind: IssueKind::TruncatedSample,
                            severity: Severity::Error,
                            pass: 1,
                            timestamp_sec: dts as f64 / timescale as f64,
                            frame_number: Some(frame),
                            description: format!("Frame {frame} at byte {byte} extends past the end of the file ({} bytes).", input.file_size),
                            byte_offset: Some(byte),
                            sample_index: Some(sample_index),
                        });
                        push_issue(&mut issues, &mut seq, Issue {
                            id: String::new(),
                            kind: IssueKind::TruncatedFile,
                            severity: Severity::Error,
                            pass: 1,
                            timestamp_sec: dts as f64 / timescale as f64,
                            frame_number: Some(frame),
                            description: format!("Sample data runs past the end of the file, starting at frame {frame}. The file looks truncated or the index is longer than the media."),
                            byte_offset: Some(byte),
                            sample_index: Some(sample_index),
                        });
                        sizes_stopped = true;
                    } else {
                        byte += size;
                    }
                }
            }
            if let Some(kind) = if input.track_kind == TrackKind::Audio { None } else { classify(delta, nominal) } {
                if let Some(group) = open.as_mut() {
                    if group.kind == kind {
                        group.count += 1;
                    } else {
                        flush(&mut open, &mut issues, &mut seq);
                        open = Some(OpenGroup {
                            kind,
                            frame_number: frame,
                            timestamp_sec: dts as f64 / timescale as f64,
                            count: 1,
                            delta,
                            byte_offset: if have_sizes { Some(sample_start) } else { None },
                            sample_index,
                        });
                    }
                } else {
                    open = Some(OpenGroup {
                        kind,
                        frame_number: frame,
                        timestamp_sec: dts as f64 / timescale as f64,
                        count: 1,
                        delta,
                        byte_offset: if have_sizes { Some(sample_start) } else { None },
                        sample_index,
                    });
                }
            } else if open.is_some() {
                flush(&mut open, &mut issues, &mut seq);
            }
            if input.track_kind == TrackKind::Video && cts < 0 {
                let early = frame == 1 || dts < timescale;
                push_issue(&mut issues, &mut seq, Issue {
                    id: String::new(),
                    kind: IssueKind::NegativeTimestamp,
                    severity: if early { Severity::Warning } else { Severity::Error },
                    pass: 1,
                    timestamp_sec: cts as f64 / timescale as f64,
                    frame_number: Some(frame),
                    description: if early {
                        format!("Composition time is {:.3}s at frame {frame}. Encoders often start a file slightly below zero and players shift it. A negative time later in the file is a bad timestamp.", cts as f64 / timescale as f64)
                    } else {
                        format!("Negative composition time {:.3}s at frame {frame}, past the start of the file.", cts as f64 / timescale as f64)
                    },
                    byte_offset: None,
                    sample_index: Some(sample_index),
                });
            }
            if input.track_kind == TrackKind::Video && comp.unsigned_abs() > offset_limit {
                push_issue(&mut issues, &mut seq, Issue {
                    id: String::new(),
                    kind: IssueKind::OutOfOrder,
                    severity: Severity::Warning,
                    pass: 1,
                    timestamp_sec: dts as f64 / timescale as f64,
                    frame_number: Some(frame),
                    description: format!("Composition offset at frame {frame} moves the frame {:.3}s away from its decode time, past the {LONG_GOP_SECONDS}s reorder window. Normal B-frame reordering is smaller than this and is not flagged.", comp.unsigned_abs() as f64 / timescale as f64),
                    byte_offset: None,
                    sample_index: Some(sample_index),
                });
            }
            dts += delta;
            sample_index += 1;
        }
    }
    flush(&mut open, &mut issues, &mut seq);

    let frame_count = sample_index;
    let mut max_gop = None;
    if input.track_kind == TrackKind::Video && frame_count > 0 {
        let fps = nominal.map(|n| if n > 0 { timescale as f64 / n as f64 } else { 0.0 }).unwrap_or(0.0);
        let limit = LONG_GOP_FRAMES.max((LONG_GOP_SECONDS as f64 * fps).round() as u64);
        match &input.sync_samples {
            None => max_gop = Some(1),
            Some(sync) if sync.is_empty() => {
                max_gop = Some(frame_count);
                push_issue(&mut issues, &mut seq, Issue {
                    id: String::new(),
                    kind: IssueKind::MissingKeyframe,
                    severity: Severity::Warning,
                    pass: 1,
                    timestamp_sec: 0.0,
                    frame_number: Some(1),
                    description: "No sync samples are listed for this video track, so a player has no keyframe index. The bitstream may still contain keyframes the index forgot.".into(),
                    byte_offset: None,
                    sample_index: Some(0),
                });
            }
            Some(sync) => {
                let mut points: Vec<u64> = sync.iter().copied().filter(|n| *n >= 1 && *n <= frame_count).collect();
                points.sort_unstable();
                points.dedup();
                if points.first().copied() != Some(1) {
                    push_issue(&mut issues, &mut seq, Issue {
                        id: String::new(),
                        kind: IssueKind::MissingKeyframe,
                        severity: Severity::Warning,
                        pass: 1,
                        timestamp_sec: 0.0,
                        frame_number: Some(1),
                        description: "Frame 1 is not a sync sample. That is normal for some open GOPs and a problem if the file never presents a keyframe soon after.".into(),
                        byte_offset: None,
                        sample_index: Some(0),
                    });
                }
                if points.is_empty() { points.push(1); }
                let mut max = 1u64;
                for i in 0..points.len() {
                    let next = if i + 1 < points.len() { points[i + 1] } else { frame_count + 1 };
                    let distance = next.saturating_sub(points[i]);
                    if distance > max { max = distance; }
                    if distance > limit {
                        push_issue(&mut issues, &mut seq, Issue {
                            id: String::new(),
                            kind: IssueKind::LongGop,
                            severity: Severity::Warning,
                            pass: 1,
                            timestamp_sec: 0.0,
                            frame_number: Some(points[i]),
                            description: format!("Keyframe gap of {distance} frames starting at frame {} (threshold {limit} frames). Long GOPs make scrubbing and error recovery harder. They are not by themselves corruption.", points[i]),
                            byte_offset: None,
                            sample_index: Some(points[i].saturating_sub(1)),
                        });
                    }
                }
                max_gop = Some(max);
            }
        }
    }

    if let (Some(declared), Some(nominal)) = (input.declared_duration_ticks, nominal) {
        if nominal > 0
            && dts.saturating_add(nominal) < ((declared as f64) * 0.98) as u64
            && declared.saturating_sub(dts) >= nominal.saturating_mul(2)
        {
            push_issue(&mut issues, &mut seq, Issue {
                id: String::new(),
                kind: IssueKind::MissingFrames,
                severity: Severity::Warning,
                pass: 1,
                timestamp_sec: dts as f64 / timescale as f64,
                frame_number: Some(frame_count.max(1)),
                description: format!(
                    "The sample table covers {:.3}s but the track header declares {:.3}s. The index is shorter than the declared duration, which often means a truncated file or a dropped tail.",
                    dts as f64 / timescale as f64,
                    declared as f64 / timescale as f64
                ),
                byte_offset: None,
                sample_index: Some(frame_count.saturating_sub(1)),
            });
        }
    }
    if issues.len() >= MAX_ISSUES {
        notes.push(format!("Issue list stopped at {MAX_ISSUES}. There may be more."));
    }
    let vfr = {
        let mut set = std::collections::BTreeSet::new();
        for &(count, delta) in &input.runs {
            if count > 0 && delta > 0 { set.insert(delta); }
        }
        set.len() > 1
    };
    TimingAnalysis { issues, notes, nominal_delta: nominal, frame_count, vfr, max_gop_frames: max_gop, duration_ticks: dts }
}

fn nominal_from_runs(runs: &[(u64, u64)]) -> Option<u64> {
    let mut counts: Vec<(u64, u64)> = Vec::new();
    for &(count, delta) in runs {
        if count == 0 || delta == 0 { continue; }
        if let Some(found) = counts.iter_mut().find(|item| item.0 == delta) {
            found.1 += count;
        } else {
            counts.push((delta, count));
        }
    }
    counts.into_iter().max_by_key(|item| item.1).map(|item| item.0)
}

fn classify(delta: u64, nominal: Option<u64>) -> Option<IssueKind> {
    if delta == 0 { return Some(IssueKind::DuplicateFrames); }
    let nominal = nominal?;
    if nominal == 0 { return None; }
    let ratio = delta as f64 / nominal as f64;
    if ratio >= GAP_FACTOR { return Some(IssueKind::TimestampGap); }
    if ratio <= SHORT_FACTOR { return Some(IssueKind::DuplicateFrames); }
    if (ratio - 1.0).abs() > JITTER_RATIO { return Some(IssueKind::VfrJitter); }
    None
}

fn size_of(input: &TimingInput, index: u64) -> Option<u64> {
    if let Some(size) = input.uniform_size { return Some(size); }
    input.size_table.as_ref().and_then(|t| t.get(index as usize).copied())
}

fn severity_for(kind: &IssueKind) -> Severity {
    match kind {
        IssueKind::ZeroSizeSample | IssueKind::TruncatedSample | IssueKind::TruncatedFile | IssueKind::DecodeError | IssueKind::CorruptFrame => Severity::Error,
        _ => Severity::Warning,
    }
}

fn ms(ticks: u64, timescale: u64) -> String {
    let v = ticks as f64 / timescale as f64 * 1000.0;
    if v >= 100.0 { format!("{v:.1}") } else { format!("{v:.2}") }
}

fn describe_group(group: &OpenGroup, nominal: Option<u64>, timescale: u64) -> String {
    let nominal_ms = nominal.filter(|n| *n > 0).map(|n| ms(n, timescale)).unwrap_or_else(|| "unknown".into());
    match group.kind {
        IssueKind::TimestampGap => {
            let missing = nominal.filter(|n| *n > 0).map(|n| ((group.delta as f64 / n as f64).round() as i64 - 1).max(1)).unwrap_or(0);
            if group.count == 1 {
                format!("Gap at {:.3}s (frame {}): this frame lasts {} ms, about {missing} frame(s) longer than the nominal {nominal_ms} ms.", group.timestamp_sec, group.frame_number, ms(group.delta, timescale))
            } else {
                format!("Timestamp gap starting at {:.3}s (frame {}), covering {} frames. The first lasts {} ms versus the nominal {nominal_ms} ms.", group.timestamp_sec, group.frame_number, group.count, ms(group.delta, timescale))
            }
        }
        IssueKind::VfrJitter => format!(
            "Variable frame timing starting at {:.3}s (frame {}): {} frame(s) differ from the nominal {nominal_ms} ms by more than {}%. This can be intentional variable frame rate.",
            group.timestamp_sec, group.frame_number, group.count, (JITTER_RATIO * 100.0).round() as u32
        ),
        _ => format!(
            "Collapsed frame duration starting at {:.3}s (frame {}), {} frame(s) at {} ms versus the nominal {nominal_ms} ms. Possible duplicate or broken timestamp.",
            group.timestamp_sec, group.frame_number, group.count, ms(group.delta, timescale)
        ),
    }
}

fn push_issue(issues: &mut Vec<Issue>, seq: &mut u32, mut issue: Issue) {
    if issues.len() >= MAX_ISSUES { return; }
    let n = *seq;
    *seq += 1;
    issue.id = format!("{:?}-{}-{n}", issue.kind, issue.frame_number.unwrap_or(0));
    issues.push(issue);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn shared_timing_cases() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../fixtures/timing-cases.json");
        let raw = std::fs::read_to_string(path).expect("fixture");
        let doc: Value = serde_json::from_str(&raw).unwrap();
        for case in doc["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let input_json = &case["input"];
            let sync = &input_json["sync"];
            let sync_samples = if sync.as_str() == Some("all") {
                None
            } else if sync.as_str() == Some("none") {
                Some(Vec::new())
            } else {
                Some(sync.as_array().unwrap().iter().map(|v| v.as_u64().unwrap()).collect())
            };
            let runs = input_json["runs"].as_array().unwrap().iter().map(|r| (r["count"].as_u64().unwrap(), r["delta"].as_u64().unwrap())).collect();
            let ctts = input_json["ctts"].as_array().unwrap().iter().map(|r| (r["count"].as_u64().unwrap(), r["offset"].as_i64().unwrap())).collect();
            let size_table = input_json["sizeTable"].as_array().map(|rows| rows.iter().map(|v| v.as_u64().unwrap()).collect());
            let analysis = analyze_timing(&TimingInput {
                timescale: input_json["timescale"].as_u64().unwrap(),
                declared_duration_ticks: input_json["declaredDurationTicks"].as_u64(),
                runs,
                ctts,
                uniform_size: input_json["uniformSize"].as_u64(),
                size_table,
                sync_samples,
                file_size: input_json["fileSize"].as_u64().unwrap(),
                data_start: input_json["dataStart"].as_u64().unwrap(),
                track_kind: TrackKind::Video,
                skip_size_checks: false,
            });
            let got: Vec<Value> = analysis.issues.iter().map(|issue| serde_json::json!({
                "kind": issue.kind,
                "severity": issue.severity,
                "frameNumber": issue.frame_number,
            })).collect();
            let expect = case["expect"].clone();
            assert_eq!(got, expect.as_array().cloned().unwrap_or_default(), "{name}");
        }
    }
}
