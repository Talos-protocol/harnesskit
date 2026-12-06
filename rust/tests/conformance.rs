use harnesskit::conformance::{conformance_dir, load_case, normalize, run_case};
use harnesskit::jcs::{canonicalize, sha256_hex};
use harnesskit::journal::{FileJournalStore, JournalStore};
use serde_json::Value;
use std::fs;

fn golden(name: &str) -> Vec<String> {
    fs::read_to_string(conformance_dir().join(format!("golden/{name}.jsonl"))).unwrap().trim().split('\n').map(String::from).collect()
}

fn cases() -> Vec<Value> {
    let mut paths: Vec<_> = fs::read_dir(conformance_dir().join("cases")).unwrap().map(|e| e.unwrap().path()).collect();
    paths.sort();
    paths.iter().map(|p| load_case(p)).collect()
}

#[test]
fn jcs_vectors() {
    let v: Vec<Value> = serde_json::from_str(&fs::read_to_string(conformance_dir().join("../spec/examples/jcs-vectors.json")).unwrap()).unwrap();
    for x in v {
        let parsed: Value = serde_json::from_str(x["input"].as_str().unwrap()).unwrap();
        let c = canonicalize(&parsed);
        assert_eq!(c, x["canonical"].as_str().unwrap(), "vector {}", x["name"]);
        assert_eq!(sha256_hex(&c), x["sha256"].as_str().unwrap());
    }
}

#[tokio::test(flavor = "current_thread")]
async fn golden_and_crash_matrix() {
    for case in cases() {
        let name = case["name"].as_str().unwrap().to_string();
        let expected = golden(&name);
        let dir = tempfile::tempdir().unwrap();
        let j = dir.path().join("j.jsonl").to_string_lossy().to_string();
        assert_eq!(run_case(&case, &j, None, None).await, 0, "{name}");
        assert_eq!(normalize(&FileJournalStore::new(&j).load()), expected, "golden {name}");
        for n in 1..expected.len() {
            let j = dir.path().join(format!("c{n}.jsonl")).to_string_lossy().to_string();
            assert_eq!(run_case(&case, &j, Some(n), None).await, 75, "{name} crash-after {n}");
            let code = run_case(&case, &j, None, None).await;
            if name == "unknown-outcome" && code == 76 {
                continue;
            }
            assert_eq!(code, 0, "{name} resume after {n}");
            assert_eq!(normalize(&FileJournalStore::new(&j).load()), expected, "{name} crash-after {n}");
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn reconcile_and_unknown_outcome() {
    let all = cases();
    let dir = tempfile::tempdir().unwrap();
    let rec = all.iter().find(|c| c["name"] == "external-reconcile").unwrap();
    let j = dir.path().join("r.jsonl").to_string_lossy().to_string();
    assert_eq!(run_case(rec, &j, None, Some("post_comment".into())).await, 75);
    assert_eq!(run_case(rec, &j, None, None).await, 0);
    let ext: serde_json::Map<String, Value> = serde_json::from_str(&fs::read_to_string(format!("{j}.external.json")).unwrap()).unwrap();
    assert_eq!(ext.len(), 1);
    assert_eq!(normalize(&FileJournalStore::new(&j).load()), golden("external-reconcile"));

    let unk = all.iter().find(|c| c["name"] == "unknown-outcome").unwrap();
    let j = dir.path().join("u.jsonl").to_string_lossy().to_string();
    assert_eq!(run_case(unk, &j, None, Some("page_oncall".into())).await, 75);
    assert_eq!(run_case(unk, &j, None, None).await, 76);
    let last = FileJournalStore::new(&j).load().pop().unwrap();
    assert_eq!(last["type"], "run.suspended");
}
