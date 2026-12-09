use std::sync::atomic::AtomicBool;
use std::sync::Mutex;
use codec_inspector_lib::parse_path;

fn main() {
    let mut args = std::env::args().skip(1);
    let mut deep = false;
    let mut path = None;
    for arg in args.by_ref() {
        if arg == "--deep" { deep = true; } else { path = Some(arg); }
    }
    let path = path.expect("usage: inspect [--deep] <file>");
    let report = parse_path(std::path::Path::new(&path), &AtomicBool::new(false)).expect("parse");
    if !deep {
        println!("{}", serde_json::to_string_pretty(&report).unwrap());
        return;
    }
    let duration = report.duration_sec.unwrap_or(1.0);
    let rt = tokio::runtime::Runtime::new().unwrap();
    let issues = rt.block_on(codec_inspector_lib::scan_region(
        std::path::Path::new(&path),
        0.0,
        duration,
        "full",
        &AtomicBool::new(false),
        &Mutex::new(Vec::new()),
    )).expect("deep");
    println!("{}", serde_json::to_string_pretty(&issues).unwrap());
}
