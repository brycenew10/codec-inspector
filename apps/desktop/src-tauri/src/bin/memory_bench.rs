use std::io::{Seek, SeekFrom, Write};
use std::sync::atomic::AtomicBool;
use codec_inspector_lib::parse_path;

fn rss_kb() -> u64 {
    let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmHWM:") {
            return rest.split_whitespace().next().unwrap_or("0").parse().unwrap_or(0);
        }
    }
    0
}

fn main() {
    let dir = std::env::temp_dir().join("codec-inspector-mem");
    let _ = std::fs::create_dir_all(&dir);
    let small = dir.join("small.mp4");
    let big = dir.join("sparse.mp4");
    let bytes = sample_mp4();
    std::fs::write(&small, &bytes).unwrap();
    let before = rss_kb();
    let _ = parse_path(&small, &AtomicBool::new(false)).expect("small parse");
    let after_small = rss_kb();

    let mdat_payload = 6u64 * 1024 * 1024 * 1024;
    write_sparse(&big, &bytes, mdat_payload);
    let before_big = rss_kb();
    let report = parse_path(&big, &AtomicBool::new(false)).expect("sparse parse");
    let map_note = report.boxes.iter().any(|b| b.kind == "mdat");
    let after_big = rss_kb();
    println!("small_hwm_kb {after_small}");
    println!("before_kb {before}");
    println!("sparse_bytes {}", std::fs::metadata(&big).unwrap().len());
    println!("sparse_hwm_kb {after_big}");
    println!("delta_kb {}", after_big.saturating_sub(before_big));
    println!("saw_mdat {map_note}");
    println!("container {}", report.container);
    if after_big > 400_000 {
        eprintln!("RSS high-water mark is above 400 MB");
        std::process::exit(2);
    }
}

fn write_sparse(path: &std::path::Path, template: &[u8], payload: u64) {
    // Rebuild: ftyp from the template is not reused. Write a fresh sparse file:
    // ftyp + mdat largesize + sparse payload + moov copied from a tiny file's moov is hard.
    // Instead extend a valid file by rewriting the mdat size and shifting moov to the end.
    let mut file = std::fs::File::create(path).unwrap();
    // Use the template as the moov-bearing file placed AFTER the sparse mdat.
    let ftyp = find_box(template, b"ftyp").unwrap_or((0, template.len().min(32)));
    let moov = find_box(template, b"moov").expect("template moov");
    file.write_all(&template[ftyp.0..ftyp.0 + ftyp.1]).unwrap();
    let mut header = [0u8; 16];
    let total = 16 + payload;
    header[0..4].copy_from_slice(&1u32.to_be_bytes());
    header[4..8].copy_from_slice(b"mdat");
    header[8..16].copy_from_slice(&total.to_be_bytes());
    file.write_all(&header).unwrap();
    let moov_at = file.stream_position().unwrap() + payload;
    file.set_len(moov_at + moov.1 as u64).unwrap();
    file.seek(SeekFrom::Start(moov_at)).unwrap();
    file.write_all(&template[moov.0..moov.0 + moov.1]).unwrap();
}

fn find_box(data: &[u8], kind: &[u8; 4]) -> Option<(usize, usize)> {
    let mut o = 0;
    while o + 8 <= data.len() {
        let size = u32::from_be_bytes(data[o..o + 4].try_into().unwrap()) as usize;
        if size < 8 || o + size > data.len() { return None; }
        if &data[o + 4..o + 8] == kind { return Some((o, size)); }
        o += size;
    }
    None
}

fn sample_mp4() -> Vec<u8> {
    fn u32b(n: u32) -> [u8; 4] { n.to_be_bytes() }
    fn box_of(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&u32b(8 + payload.len() as u32));
        out.extend_from_slice(kind);
        out.extend_from_slice(payload);
        out
    }
    let ftyp = box_of(b"ftyp", b"isom\0\0\0\0isom");
    let mut mvhd = vec![0u8; 20];
    mvhd[12..16].copy_from_slice(&u32b(1000));
    mvhd[16..20].copy_from_slice(&u32b(1000));
    let mvhd = box_of(b"mvhd", &full(mvhd));
    let mut tkhd = vec![0u8; 84];
    tkhd[12..16].copy_from_slice(&u32b(1));
    tkhd[76..80].copy_from_slice(&u32b(320 << 16));
    tkhd[80..84].copy_from_slice(&u32b(180 << 16));
    let tkhd = box_of(b"tkhd", &tkhd);
    let mut mdhd = vec![0u8; 24];
    mdhd[12..16].copy_from_slice(&u32b(1000));
    mdhd[16..20].copy_from_slice(&u32b(1000));
    let mdhd = box_of(b"mdhd", &mdhd);
    let mut hdlr_p = Vec::new();
    hdlr_p.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0]);
    hdlr_p.extend_from_slice(b"vide");
    hdlr_p.extend_from_slice(&[0u8; 12]);
    let hdlr = box_of(b"hdlr", &full(hdlr_p));
    let mut entry = vec![0u8; 86];
    entry[0..4].copy_from_slice(&u32b(86));
    entry[4..8].copy_from_slice(b"apch");
    entry[32..34].copy_from_slice(&320u16.to_be_bytes());
    entry[34..36].copy_from_slice(&180u16.to_be_bytes());
    let stsd = box_of(b"stsd", &full([&u32b(1)[..], &entry].concat()));
    let mut stts_p = u32b(1).to_vec();
    stts_p.extend_from_slice(&u32b(24));
    stts_p.extend_from_slice(&u32b(1000));
    let stts = box_of(b"stts", &full(stts_p));
    let stbl = box_of(b"stbl", &[stsd, stts].concat());
    let minf = box_of(b"minf", &stbl);
    let mdia = box_of(b"mdia", &[mdhd, hdlr, minf].concat());
    let trak = box_of(b"trak", &[tkhd, mdia].concat());
    let moov = box_of(b"moov", &[mvhd, trak].concat());
    let mdat = box_of(b"mdat", &[0u8; 16]);
    [ftyp, moov, mdat].concat()
}

fn full(payload: Vec<u8>) -> Vec<u8> {
    let mut out = vec![0, 0, 0, 0];
    out.extend(payload);
    out
}
