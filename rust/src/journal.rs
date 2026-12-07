//! Append-only journal storage: one fsync'd JSONL file per run (design doc 12 §2).
use serde_json::Value;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

pub trait JournalStore: Send + Sync {
    fn load(&self) -> Vec<Value>;
    fn append(&self, event: &Value);
}

#[derive(Default)]
pub struct MemoryJournalStore {
    pub events: Mutex<Vec<Value>>,
}

impl JournalStore for MemoryJournalStore {
    fn load(&self) -> Vec<Value> {
        self.events.lock().unwrap().clone()
    }
    fn append(&self, event: &Value) {
        self.events.lock().unwrap().push(event.clone());
    }
}

pub struct FileJournalStore {
    pub path: PathBuf,
}

impl FileJournalStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }
}

impl JournalStore for FileJournalStore {
    fn load(&self) -> Vec<Value> {
        let Ok(raw) = fs::read(&self.path) else { return vec![] };
        // Bytes after the last newline are a torn write: the process died
        // mid-append, so that event never happened. Cut them off, or the next
        // append would be glued onto the partial line.
        let end = raw.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
        if end < raw.len() {
            let f = OpenOptions::new().write(true).open(&self.path).expect("open journal");
            f.set_len(end as u64).expect("truncate torn journal line");
            f.sync_all().expect("fsync journal");
        }
        let text = String::from_utf8_lossy(&raw[..end]);
        let lines: Vec<&str> = text.split('\n').filter(|l| !l.trim().is_empty()).collect();
        let mut out = vec![];
        for (i, line) in lines.iter().enumerate() {
            match serde_json::from_str(line) {
                Ok(v) => out.push(v),
                Err(e) => panic!("journal {:?}: corrupt line {}: {e}", self.path, i + 1),
            }
        }
        out
    }
    fn append(&self, event: &Value) {
        if let Some(dir) = self.path.parent() {
            fs::create_dir_all(dir).ok();
        }
        let mut f = OpenOptions::new().create(true).append(true).open(&self.path).expect("open journal");
        let mut line = serde_json::to_string(event).unwrap();
        line.push('\n');
        f.write_all(line.as_bytes()).expect("write journal");
        f.sync_all().expect("fsync journal");
    }
}
