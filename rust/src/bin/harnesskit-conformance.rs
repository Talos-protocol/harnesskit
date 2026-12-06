//! harnesskit-rust conformance CLI: run|normalize (see conformance/README.md).
use harnesskit::conformance::{load_case, normalize, run_case};
use harnesskit::journal::{FileJournalStore, JournalStore};
use std::collections::HashMap;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().cloned().unwrap_or_default();
    let mut opts = HashMap::new();
    let mut i = 1;
    while i + 1 < args.len() {
        opts.insert(args[i].trim_start_matches("--").to_string(), args[i + 1].clone());
        i += 2;
    }
    let journal = opts.get("journal").expect("--journal required").clone();
    match cmd.as_str() {
        "run" => {
            let case = load_case(std::path::Path::new(opts.get("case").expect("--case required")));
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
            let code = rt.block_on(run_case(&case, &journal, opts.get("crash-after").map(|n| n.parse().unwrap()), opts.get("crash-in-tool").cloned()));
            std::process::exit(code);
        }
        "normalize" => {
            for line in normalize(&FileJournalStore::new(&journal).load()) {
                println!("{line}");
            }
        }
        _ => {
            eprintln!("usage: harnesskit-conformance run|normalize --journal <path> [...]");
            std::process::exit(2);
        }
    }
}
