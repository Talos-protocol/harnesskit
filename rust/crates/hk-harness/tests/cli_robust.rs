//! The `harnesskit` command behaves like a well-mannered CLI: read-only commands leave nothing
//! behind, a closed stdout ends it quietly, and bad input is a short message with exit code 2.

use std::io::Read;
use std::process::{Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_harnesskit");

fn run(dir: &std::path::Path, args: &[&str]) -> (i32, String, String) {
    let out = Command::new(BIN)
        .args(args)
        .current_dir(dir)
        .env_remove("HARNESSKIT_LAUNCHER")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    (
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into(),
        String::from_utf8_lossy(&out.stderr).into(),
    )
}

#[test]
fn read_only_commands_leave_no_state_behind() {
    let dir = tempfile::tempdir().unwrap();
    for args in [
        &["doctor"][..],
        &["board"],
        &["memory", "list"],
        &["memory", "search", "x"],
        &["memory", "review"],
        &["memory", "stats"],
        &["models"],
        &["skills", "list"],
        &["skills", "report"],
        &["runs"],
    ] {
        let (code, _, err) = run(dir.path(), args);
        assert!(
            code == 0 || args == ["doctor"],
            "{args:?} exited {code}: {err}"
        );
        assert!(!err.contains("panicked"), "{args:?}: {err}");
    }
    let left: Vec<_> = std::fs::read_dir(dir.path()).unwrap().collect();
    assert!(left.is_empty(), "read-only commands created {left:?}");
}

#[test]
fn an_empty_memory_says_so() {
    let dir = tempfile::tempdir().unwrap();
    let (code, out, _) = run(dir.path(), &["memory", "list"]);
    assert_eq!(code, 0);
    assert!(out.contains("No shared memory"), "{out}");
}

#[test]
fn a_closed_stdout_ends_quietly() {
    let dir = tempfile::tempdir().unwrap();
    // `harnesskit doctor | head -0`: the reader is gone before the command writes.
    let mut child = Command::new(BIN)
        .arg("doctor")
        .current_dir(dir.path())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    drop(child.stdout.take());
    let mut err = String::new();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut err)
        .unwrap();
    let status = child.wait().unwrap();
    assert!(!err.contains("panicked"), "{err}");
    assert!(!err.contains("internal error"), "{err}");
    assert_ne!(status.code(), Some(101), "{err}");
}

#[test]
fn a_missing_project_folder_is_a_usage_error() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("nope");
    let (code, _, err) = run(
        dir.path(),
        &["--project", missing.to_str().unwrap(), "runs"],
    );
    assert_eq!(code, 2);
    assert!(err.contains("not a folder"), "{err}");
}

#[test]
fn an_unknown_memory_status_names_the_valid_ones() {
    let dir = tempfile::tempdir().unwrap();
    run(dir.path(), &["board", "post", "status", "hello"]);
    let (code, _, err) = run(dir.path(), &["memory", "list", "--status", "bogus"]);
    assert_eq!(code, 2);
    assert!(err.contains("active, proposed"), "{err}");
}
