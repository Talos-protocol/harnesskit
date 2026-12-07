use harnesskit::journal::{FileJournalStore, JournalStore};
use serde_json::json;
use std::io::Write;

fn ev(seq: u64) -> serde_json::Value {
    json!({"v": "harnesskit/0.1", "run_id": "r", "seq": seq, "ts": "t", "type": "run.started", "data": {"n": seq}})
}

#[test]
fn torn_final_line_is_truncated_so_next_append_is_clean() {
    let dir = std::env::temp_dir().join(format!("hk-torn-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("journal.jsonl");
    let _ = std::fs::remove_file(&path);
    let store = FileJournalStore::new(&path);
    store.append(&ev(0));
    store.append(&ev(1));
    let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
    f.write_all(br#"{"v":"harnesskit/0.1","run_id":"r","seq":2,"ty"#).unwrap();
    drop(f);
    let reopened = FileJournalStore::new(&path);
    assert_eq!(reopened.load().len(), 2);
    reopened.append(&ev(2));
    reopened.append(&ev(3));
    let seqs: Vec<u64> = FileJournalStore::new(&path).load().iter().map(|e| e["seq"].as_u64().unwrap()).collect();
    assert_eq!(seqs, vec![0, 1, 2, 3]);
}
