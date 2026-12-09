use crate::model::Badge;

#[derive(Clone, Debug)]
pub struct CodecDesc {
    pub codec_name: String,
    pub profile: Option<String>,
    pub badge: Badge,
    pub bit_depth: Option<u32>,
    pub chroma: Option<String>,
    pub codec_string: Option<String>,
    pub scan_type: String,
}

impl CodecDesc {
    fn basic(name: &str, badge: Badge) -> Self {
        Self { codec_name: name.into(), profile: None, badge, bit_depth: None, chroma: None, codec_string: None, scan_type: "unknown".into() }
    }
}

pub fn from_fourcc(fourcc: &str) -> CodecDesc {
    let mut c = match fourcc {
        "apch" => prores("Apple ProRes 422 HQ", "422 HQ", 10, "4:2:2"),
        "apcn" => prores("Apple ProRes 422", "422", 10, "4:2:2"),
        "apcs" => prores("Apple ProRes 422 LT", "422 LT", 10, "4:2:2"),
        "apco" => prores("Apple ProRes 422 Proxy", "422 Proxy", 10, "4:2:2"),
        "ap4h" => prores("Apple ProRes 4444", "4444", 12, "4:4:4"),
        "ap4x" => prores("Apple ProRes 4444 XQ", "4444 XQ", 12, "4:4:4"),
        "Hap1" => hap("HAP"),
        "Hap5" => hap("HAP Q"),
        "HapY" | "HapA" => hap("HAP Alpha"),
        "HapM" => hap("HAP Q Alpha"),
        "nclc" | "NCLC" => {
            let mut c = CodecDesc::basic("NotchLC", Badge::Notchlc);
            c.profile = Some("NotchLC".into());
            c.codec_string = Some(fourcc.into());
            c
        }
        "avc1" | "avc3" | "avc4" => {
            let mut c = CodecDesc::basic("H.264", Badge::H264);
            c.codec_string = Some(fourcc.into());
            c
        }
        "hvc1" | "hev1" | "dvh1" | "dvhe" => {
            let mut c = CodecDesc::basic("HEVC", Badge::Hevc);
            c.codec_string = Some(fourcc.into());
            c
        }
        "av01" => {
            let mut c = CodecDesc::basic("AV1", Badge::Av1);
            c.codec_string = Some("av01".into());
            c
        }
        "vp08" | "VP80" => named("VP8", fourcc),
        "vp09" | "VP90" => named("VP9", fourcc),
        "AVdn" => named("DNxHD", fourcc),
        "AVdh" => named("DNxHR", fourcc),
        "mjpg" | "MJPG" | "jpeg" => named("Motion JPEG", fourcc),
        other => {
            let lower = other.to_ascii_lowercase();
            if lower == "dxdi" || lower == "dxd3" || other == "DXV1" || other == "DXV " {
                let mut c = CodecDesc::basic("Resolume DXV", Badge::Neutral);
                c.profile = Some(other.trim().into());
                c.codec_string = Some(other.into());
                c
            } else {
                let mut c = CodecDesc::basic(if other.trim().is_empty() { "Unknown" } else { other.trim() }, Badge::Neutral);
                c.codec_string = Some(other.into());
                c
            }
        }
    };
    if c.codec_string.is_none() && matches!(fourcc, "apch" | "apcn" | "apcs" | "apco" | "ap4h" | "ap4x" | "Hap1" | "Hap5" | "HapY" | "HapA" | "HapM") {
        c.codec_string = Some(fourcc.into());
    }
    c
}

fn prores(name: &str, profile: &str, depth: u32, chroma: &str) -> CodecDesc {
    CodecDesc { codec_name: name.into(), profile: Some(profile.into()), badge: Badge::Prores, bit_depth: Some(depth), chroma: Some(chroma.into()), codec_string: None, scan_type: "unknown".into() }
}
fn hap(name: &str) -> CodecDesc {
    CodecDesc { codec_name: name.into(), profile: Some(name.into()), badge: Badge::Hap, bit_depth: None, chroma: None, codec_string: None, scan_type: "unknown".into() }
}
fn named(name: &str, fourcc: &str) -> CodecDesc {
    CodecDesc { codec_name: name.into(), profile: None, badge: Badge::Neutral, bit_depth: None, chroma: None, codec_string: Some(fourcc.into()), scan_type: "unknown".into() }
}

pub fn describe_avc(payload: &[u8], fourcc: &str) -> CodecDesc {
    if payload.len() < 4 || payload[0] != 1 { return from_fourcc(fourcc); }
    let profile = payload[1];
    let compat = payload[2];
    let level = payload[3];
    let (profile_name, depth, chroma) = match profile {
        66 => ("Baseline", Some(8), Some("4:2:0")),
        77 => ("Main", Some(8), Some("4:2:0")),
        88 => ("Extended", Some(8), Some("4:2:0")),
        100 => ("High", Some(8), Some("4:2:0")),
        110 => ("High 10", Some(10), Some("4:2:0")),
        122 => ("High 4:2:2", Some(10), Some("4:2:2")),
        144 | 244 => ("High 4:4:4", Some(8), Some("4:4:4")),
        _ => ("profile", None, None),
    };
    let profile_label = if profile_name == "profile" {
        format!("profile {profile}@L{}.{}", level / 10, level % 10)
    } else {
        format!("{profile_name}@L{}.{}", level / 10, level % 10)
    };
    CodecDesc {
        codec_name: format!("H.264 {profile_label}"),
        profile: Some(profile_label),
        badge: Badge::H264,
        bit_depth: depth,
        chroma: chroma.map(|s| s.to_string()),
        codec_string: Some(format!("{fourcc}.{profile:02X}{compat:02X}{level:02X}")),
        scan_type: "unknown".into(),
    }
}

pub fn describe_hevc(payload: &[u8], fourcc: &str) -> CodecDesc {
    if payload.len() < 13 || payload[0] != 1 { return from_fourcc(fourcc); }
    let profile_idc = payload[1] & 0x1f;
    let level = payload[12];
    let profile = match profile_idc { 1 => "Main", 2 => "Main 10", 3 => "Main Still Picture", _ => "profile" };
    let major = level / 30;
    let minor = ((level % 30) as f32 / 3.0).round() as u8;
    let label = format!("{profile}@L{major}.{minor}");
    let (depth, chroma) = match profile_idc {
        1 => (Some(8), Some("4:2:0".into())),
        2 => (Some(10), Some("4:2:0".into())),
        _ => (None, None),
    };
    CodecDesc {
        codec_name: format!("HEVC {label}"),
        profile: Some(label),
        badge: Badge::Hevc,
        bit_depth: depth,
        chroma,
        codec_string: Some(format!("{fourcc}.{profile_idc}.6.L{level}.B0")),
        scan_type: "unknown".into(),
    }
}

pub fn describe_av1(payload: &[u8]) -> CodecDesc {
    if payload.len() < 4 { return from_fourcc("av01"); }
    let profile = (payload[1] >> 5) & 7;
    let level = payload[1] & 0x1f;
    let tier = (payload[2] >> 7) & 1;
    let high = (payload[2] >> 6) & 1;
    let twelve = (payload[2] >> 5) & 1;
    let mono = (payload[2] >> 4) & 1;
    let sub_x = (payload[2] >> 3) & 1;
    let sub_y = (payload[2] >> 2) & 1;
    let depth = if high == 1 { if twelve == 1 { 12 } else { 10 } } else { 8 };
    let chroma = if mono == 1 { "4:0:0" } else if sub_x == 1 && sub_y == 1 { "4:2:0" } else if sub_x == 1 { "4:2:2" } else { "4:4:4" };
    let profile_name = match profile { 0 => "Main", 1 => "High", 2 => "Professional", _ => "profile" };
    CodecDesc {
        codec_name: format!("AV1 {profile_name}"),
        profile: Some(profile_name.into()),
        badge: Badge::Av1,
        bit_depth: Some(depth),
        chroma: Some(chroma.into()),
        codec_string: Some(format!("av01.{profile}.{level:02}{}{depth:02}", if tier == 1 { "H" } else { "M" })),
        scan_type: "unknown".into(),
    }
}

pub fn audio_fourcc(fourcc: &str) -> (String, Option<String>, Option<u32>) {
    match fourcc {
        "sowt" | "twos" => ("PCM".into(), Some(fourcc.into()), Some(16)),
        "lpcm" => ("PCM".into(), Some(fourcc.into()), None),
        "in24" => ("PCM".into(), Some(fourcc.into()), Some(24)),
        "in32" => ("PCM".into(), Some(fourcc.into()), Some(32)),
        "fl32" => ("PCM float".into(), Some(fourcc.into()), Some(32)),
        "fl64" => ("PCM float".into(), Some(fourcc.into()), Some(64)),
        "mp4a" => ("AAC".into(), Some("mp4a.40.2".into()), None),
        "ac-3" | "sac3" => ("AC-3".into(), Some("ac-3".into()), None),
        "ec-3" => ("E-AC-3".into(), Some("ec-3".into()), None),
        "Opus" | "opus" => ("Opus".into(), Some("opus".into()), None),
        ".mp3" | "mp3 " => ("MP3".into(), Some("mp3".into()), None),
        "alac" => ("ALAC".into(), Some("alac".into()), None),
        other => (other.trim().to_string(), Some(other.into()), None),
    }
}

pub fn matroska_codec(id: &str) -> CodecDesc {
    match id {
        "V_MPEG4/ISO/AVC" => from_fourcc("avc1"),
        "V_MPEGH/ISO/HEVC" => from_fourcc("hvc1"),
        "V_AV1" => from_fourcc("av01"),
        "V_VP8" => named("VP8", "vp8"),
        "V_VP9" => named("VP9", "vp9"),
        "V_PRORES" => {
            let mut c = CodecDesc::basic("Apple ProRes", Badge::Prores);
            c.codec_string = Some(id.into());
            c
        }
        "A_AAC" => {
            let mut c = CodecDesc::basic("AAC", Badge::Neutral);
            c.codec_string = Some("mp4a.40.2".into());
            c
        }
        "A_OPUS" => named("Opus", "opus"),
        "A_VORBIS" => CodecDesc::basic("Vorbis", Badge::Neutral),
        "A_AC3" => named("AC-3", "ac-3"),
        "A_PCM/INT/LIT" | "A_PCM/INT/BIG" => CodecDesc::basic("PCM", Badge::Neutral),
        "A_PCM/FLOAT/IEEE" => CodecDesc::basic("PCM float", Badge::Neutral),
        "A_MPEG/L3" => named("MP3", "mp3"),
        other => CodecDesc::basic(if other.is_empty() { "Unknown" } else { other }, Badge::Neutral),
    }
}

pub fn iso_label(kind: &str) -> &'static str {
    match kind {
        "ftyp" => "File type",
        "moov" => "Movie metadata",
        "mvhd" => "Movie header",
        "trak" => "Track",
        "tkhd" => "Track header",
        "mdia" => "Media",
        "mdhd" => "Media header",
        "hdlr" => "Handler",
        "minf" => "Media information",
        "stbl" => "Sample table",
        "stsd" => "Sample description",
        "stts" => "Time-to-sample",
        "ctts" => "Composition offsets",
        "stss" => "Sync samples",
        "stsc" => "Sample-to-chunk",
        "stsz" => "Sample sizes",
        "stco" => "Chunk offsets",
        "co64" => "Chunk offsets (64-bit)",
        "mdat" => "Media data",
        "edts" => "Edit list",
        "elst" => "Edit list entries",
        "udta" => "User data",
        "meta" => "Metadata",
        "mvex" => "Movie extends",
        "moof" => "Movie fragment",
        "traf" => "Track fragment",
        "trun" => "Track run",
        "free" | "skip" | "wide" => "Free space",
        _ => "Box",
    }
}
