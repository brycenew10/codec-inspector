use serde::{Deserialize, Serialize};

pub const GAP_FACTOR: f64 = 1.75;
pub const JITTER_RATIO: f64 = 0.15;
pub const SHORT_FACTOR: f64 = 0.25;
pub const LONG_GOP_FRAMES: u64 = 250;
pub const LONG_GOP_SECONDS: u64 = 10;
pub const MAX_ISSUES: usize = 400;
pub const MAX_SAMPLES: u64 = 5_000_000;

pub const THRESHOLDS_SUMMARY: &str =
    "Nominal frame duration is the most common duration in the sample table. \
A gap is a frame at least 1.75× that long. Jitter is a departure of more than 15% that is still shorter than a gap. \
Normal B-frame reordering is not treated as out of order; only a composition offset larger than 10 seconds is. \
Long GOP means more than 250 frames or 10 seconds between keyframes. \
Pass 2 is a sampled decode, not a certificate that every frame is clean.";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum IssueKind {
    TimestampGap,
    MissingFrames,
    DuplicateFrames,
    VfrJitter,
    OutOfOrder,
    NegativeTimestamp,
    ZeroSizeSample,
    TruncatedSample,
    MissingKeyframe,
    LongGop,
    TruncatedFile,
    DurationMismatch,
    DecodeError,
    CorruptFrame,
    FrozenFrames,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Info,
    Warning,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Badge {
    H264,
    Hevc,
    Av1,
    Prores,
    Hap,
    Notchlc,
    Neutral,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub id: String,
    pub kind: IssueKind,
    pub severity: Severity,
    pub pass: u8,
    pub timestamp_sec: f64,
    pub frame_number: Option<u64>,
    pub description: String,
    pub byte_offset: Option<u64>,
    pub sample_index: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoxNode {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub offset: u64,
    pub size: u64,
    pub header_size: u64,
    pub children: Vec<BoxNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoStream {
    pub index: usize,
    pub codec_id: String,
    pub codec_name: String,
    pub codec_string: Option<String>,
    pub profile: Option<String>,
    pub badge: Badge,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub bit_depth: Option<u32>,
    pub chroma: Option<String>,
    pub scan_type: String,
    pub frame_rate: Option<f64>,
    pub frame_rate_mode: String,
    pub duration_sec: Option<f64>,
    pub bitrate: Option<f64>,
    pub frame_count: Option<u64>,
    pub language: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioStream {
    pub index: usize,
    pub codec_id: String,
    pub codec_name: String,
    pub codec_string: Option<String>,
    pub profile: Option<String>,
    pub channels: Option<u32>,
    pub sample_rate: Option<u32>,
    pub bit_depth: Option<u32>,
    pub bitrate: Option<f64>,
    pub duration_sec: Option<f64>,
    pub language: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OtherStream {
    pub index: usize,
    pub codec_id: String,
    pub codec_name: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThresholdInfo {
    pub gap_factor: f64,
    pub jitter_ratio: f64,
    pub short_factor: f64,
    pub long_gop_frames: u64,
    pub long_gop_seconds: u64,
    pub deep_scan_exhaustive: bool,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimingSummary {
    pub frame_count: Option<u64>,
    pub nominal_fps: Option<f64>,
    pub vfr: bool,
    pub max_gop_frames: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub file_name: String,
    pub file_size: u64,
    pub container: String,
    pub container_label: String,
    pub duration_sec: Option<f64>,
    pub overall_bitrate: Option<f64>,
    pub video: Vec<VideoStream>,
    pub audio: Vec<AudioStream>,
    pub other: Vec<OtherStream>,
    pub boxes: Vec<BoxNode>,
    pub issues: Vec<Issue>,
    pub notes: Vec<String>,
    pub thresholds: ThresholdInfo,
    pub timing: Option<TimingSummary>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub phase: String,
    pub accounted_bytes: u64,
    pub total_bytes: u64,
    pub boxes_seen: u64,
    pub current: Option<ProgressBox>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressBox {
    pub kind: String,
    pub label: String,
    pub offset: u64,
    pub size: u64,
    pub header: Vec<u8>,
}

pub fn threshold_info() -> ThresholdInfo {
    ThresholdInfo {
        gap_factor: GAP_FACTOR,
        jitter_ratio: JITTER_RATIO,
        short_factor: SHORT_FACTOR,
        long_gop_frames: LONG_GOP_FRAMES,
        long_gop_seconds: LONG_GOP_SECONDS,
        deep_scan_exhaustive: false,
        summary: THRESHOLDS_SUMMARY.to_string(),
    }
}

pub fn empty_report(name: &str, size: u64, container: &str, label: &str) -> Report {
    Report {
        file_name: name.to_string(),
        file_size: size,
        container: container.to_string(),
        container_label: label.to_string(),
        duration_sec: None,
        overall_bitrate: None,
        video: Vec::new(),
        audio: Vec::new(),
        other: Vec::new(),
        boxes: Vec::new(),
        issues: Vec::new(),
        notes: Vec::new(),
        thresholds: threshold_info(),
        timing: None,
    }
}
