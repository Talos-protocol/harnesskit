//! The memory engine: opening a store, the gated write path, feedback, review, forgetting and
//! consolidation. Reads live in [`crate::search`].

use crate::api::*;
use crate::entities;
use crate::error::{Error, Result};
use crate::gate::{self, GateConfig, Verdict};
use crate::model::{Anchor, Draft, Item, Kind, Op, Record, Source, Status};
use crate::state::State;
use crate::store::{Base, Store, Tail};
use crate::MEMORY_VERSION;
use hk_core::lru::Lru;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

/// How the engine stores and judges memory.
#[derive(Debug, Clone)]
pub struct MemoryConfig {
    /// Persist under `dir`. Default true.
    pub persist: bool,
    /// Where the store lives. Default `<root>/.harness/memory`.
    pub dir: Option<PathBuf>,
    /// The write gate.
    pub gate: GateConfig,
    /// Scope of drafts that name none. Default `project`.
    pub default_scope: String,
    /// Notes written by agents start as proposed (served only on request) until a person
    /// accepts them or a second independent run writes the same note. Default true.
    pub review_agent_notes: bool,
    /// Proposed items not confirmed within this many days are retired by consolidation.
    /// Default 30.
    pub proposal_ttl_days: i64,
    /// Procedures retire once harmful reports exceed helpful ones by this margin. Default 3.
    pub harmful_margin: u32,
    /// The log is compacted once it exceeds half the base and at least this many bytes.
    /// Default 4 MiB.
    pub compact_log_bytes: u64,
    /// Search results kept in the read cache. Default 256.
    pub cache_entries: usize,
}

impl Default for MemoryConfig {
    fn default() -> Self {
        MemoryConfig {
            persist: true,
            dir: None,
            gate: GateConfig::default(),
            default_scope: "project".into(),
            review_agent_notes: true,
            proposal_ttl_days: 30,
            harmful_margin: 3,
            compact_log_bytes: 4 * 1024 * 1024,
            cache_entries: 256,
        }
    }
}

/// The memory engine over one workspace. Reads take `&self`; writes take `&mut self` and are
/// durable when they return.
pub struct Memory {
    pub(crate) config: MemoryConfig,
    pub(crate) dir: Option<PathBuf>,
    pub(crate) state: State,
    store: Option<Store>,
    pub(crate) cache: Mutex<Lru<String, Arc<SearchResult>>>,
    opened: OpenReport,
}

impl std::fmt::Debug for Memory {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Memory")
            .field("dir", &self.dir)
            .field("items", &self.state.items.len())
            .field("seq", &self.state.seq)
            .finish()
    }
}

/// Lowercase words of a text as a set, for near-duplicate detection. Every word counts, digits
/// and one-letter words included, so "service 1" and "service 2" stay apart.
fn word_set(text: &str) -> BTreeSet<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect()
}

fn jaccard(a: &BTreeSet<String>, b: &BTreeSet<String>) -> f64 {
    if a.is_empty() && b.is_empty() {
        return 1.0;
    }
    let inter = a.intersection(b).count();
    inter as f64 / (a.len() + b.len() - inter) as f64
}

fn parse_time(field: &str, v: &Option<String>) -> std::result::Result<Option<i64>, String> {
    match v {
        None => Ok(None),
        Some(s) if s.trim().is_empty() => Ok(None),
        Some(s) => hk_core::time::parse(s)
            .map(Some)
            .map_err(|e| format!("time:{field}: {e}")),
    }
}

fn clean(v: Option<String>) -> Option<String> {
    v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

impl Memory {
    /// Open the memory of the workspace at `root` (loading its store when there is one).
    ///
    /// Several processes may open the same store: writes are serialized by an exclusive lock on
    /// `<dir>/LOCK`, each write first catches up with what others appended, and [`Memory::sync`]
    /// picks up other processes' writes before a read.
    pub fn open(root: impl AsRef<Path>, config: MemoryConfig) -> Result<Memory> {
        let t0 = Instant::now();
        let dir = config.persist.then(|| {
            config
                .dir
                .clone()
                .unwrap_or_else(|| root.as_ref().join(".harness").join("memory"))
        });
        // Lock only when there is a store to repair; opening never creates files.
        let _guard = match &dir {
            Some(d) if d.join(crate::store::BASE_FILE).exists() => {
                Some(hk_core::log::lock_dir(d).map_err(|e| Error::io("lock", d, e))?)
            }
            _ => None,
        };
        let (state, store, mut opened) = Self::load_state(dir.as_deref(), true)?;
        let cache = Mutex::new(Lru::new(config.cache_entries, usize::MAX));
        opened.ms = (t0.elapsed().as_secs_f64() * 1e5).round() / 100.0;
        Ok(Memory {
            config,
            dir,
            state,
            store,
            cache,
            opened,
        })
    }

    fn load_state(dir: Option<&Path>, locked: bool) -> Result<(State, Option<Store>, OpenReport)> {
        let mut opened = OpenReport::default();
        let Some(d) = dir else {
            return Ok((State::default(), None, opened));
        };
        match Store::load(d, locked)? {
            Some((store, base, records, info)) => {
                let mut state = State::from_items(base.items, base.seq, base.head);
                for r in &records {
                    state.apply(r).map_err(|e| Error::Store {
                        path: d.to_path_buf(),
                        reason: format!("replay: {e}"),
                    })?;
                }
                opened.from_store = true;
                opened.replayed = info.replayed;
                opened.problem = info.problem;
                Ok((state, Some(store), opened))
            }
            None => Ok((State::default(), None, opened)),
        }
    }

    /// Reload state from disk (another process compacted, or a write failed).
    fn reload(&mut self) -> Result<()> {
        let (state, store, _) = Self::load_state(self.dir.as_deref(), false)?;
        self.state = state;
        self.store = store;
        Ok(())
    }

    /// Pick up what other processes wrote since this memory last looked. Cheap when nothing
    /// changed (one read of the log's header and length). Returns true when state changed.
    pub fn sync(&mut self) -> Result<bool> {
        let Some(dir) = self.dir.clone() else {
            return Ok(false);
        };
        let Some(store) = self.store.as_mut() else {
            if dir.join(crate::store::BASE_FILE).exists() {
                self.reload()?;
                return Ok(true);
            }
            return Ok(false);
        };
        match store.tail()? {
            Tail::Same => Ok(false),
            Tail::Grew(records) => {
                for r in &records {
                    if self.state.apply(r).is_err() {
                        self.reload()?;
                        return Ok(true);
                    }
                }
                Ok(true)
            }
            Tail::Replaced => {
                self.reload()?;
                Ok(true)
            }
        }
    }

    /// Take the write lock (when persisting) and catch up with other writers first.
    fn begin_write(&mut self) -> Result<Option<std::fs::File>> {
        let guard = match &self.dir {
            Some(d) => Some(hk_core::log::lock_dir(d).map_err(|e| Error::io("lock", d, e))?),
            None => None,
        };
        self.sync()?;
        Ok(guard)
    }

    /// True when any live item is anchored to code (so reads should consult the code index).
    pub fn has_anchors(&self) -> bool {
        self.state.anchor_paths.values().any(|v| !v.is_empty())
    }

    /// Where the memory is now.
    pub fn snapshot(&self) -> SnapshotRef {
        SnapshotRef {
            seq: self.state.seq,
            head: self.state.head.clone(),
        }
    }

    /// Size and shape.
    pub fn stats(&self) -> Stats {
        let mut by_kind = BTreeMap::new();
        let mut by_status = BTreeMap::new();
        let mut scopes = BTreeMap::new();
        for it in &self.state.items {
            let st = it.status();
            *by_status.entry(st.as_str().to_string()).or_insert(0) += 1;
            if st != Status::Forgotten {
                *by_kind.entry(it.kind.as_str().to_string()).or_insert(0) += 1;
                *scopes.entry(it.scope.clone()).or_insert(0) += 1;
            }
        }
        Stats {
            engine_version: MEMORY_VERSION,
            dir: self.dir.as_ref().map(|d| d.display().to_string()),
            snapshot: self.snapshot(),
            items: self.state.items.len(),
            by_kind,
            by_status,
            scopes,
            store: self.store.as_ref().map(|s| StoreStats {
                generation: s.generation(),
                base_bytes: s.base_bytes(),
                log_bytes: s.log_bytes(),
            }),
            cache: self.cache.lock().unwrap_or_else(|p| p.into_inner()).stats(),
            opened: self.opened.clone(),
        }
    }

    // ---- write path -------------------------------------------------------------------------

    /// Stage `op` at the next sequence number: apply it to the in-memory state now and keep the
    /// record for [`Memory::flush`].
    fn stage(&mut self, op: Op, now: i64, staged: &mut Vec<Record>) -> Result<()> {
        let r = Record {
            seq: self.state.seq + 1,
            at: now,
            op,
        };
        self.state.apply(&r).map_err(Error::invalid)?;
        staged.push(r);
        Ok(())
    }

    /// Make staged records durable. On failure the in-memory state is reloaded from disk, so it
    /// never runs ahead of what was persisted.
    fn flush(&mut self, staged: Vec<Record>, force_compact: bool) -> Result<()> {
        if staged.is_empty() && !force_compact {
            return Ok(());
        }
        let Some(dir) = self.dir.clone() else {
            return Ok(());
        };
        let result = (|| -> Result<()> {
            let compact = force_compact
                || self.store.is_none()
                || self
                    .store
                    .as_ref()
                    .is_some_and(|s| s.needs_compaction(self.config.compact_log_bytes));
            if !compact {
                self.store.as_mut().expect("checked").append(&staged)?;
                return Ok(());
            }
            let mut base = Base {
                engine_version: MEMORY_VERSION.to_string(),
                generation: 0,
                seq: self.state.seq,
                head: self.state.head.clone(),
                items: self.state.items.clone(),
            };
            let previous = self.store.as_ref().map(|s| s.generation());
            self.store = Some(Store::write_base(&dir, &mut base, previous)?);
            Ok(())
        })();
        if let Err(e) = result {
            if self.reload().is_err() {
                self.store = None;
            }
            return Err(e);
        }
        Ok(())
    }

    /// Write drafts through the gate. One durable write for the whole batch.
    pub fn remember(
        &mut self,
        drafts: Vec<Draft>,
        code: Option<&dyn CodeIndex>,
        now: i64,
    ) -> Result<WriteReport> {
        let _lock = self.begin_write()?;
        let mut staged = Vec::new();
        let mut results = Vec::with_capacity(drafts.len());
        for d in drafts {
            let r = self.remember_one(d, code, now, &mut staged)?;
            results.push(r);
        }
        self.flush(staged, false)?;
        Ok(WriteReport {
            results,
            snapshot: self.snapshot(),
        })
    }

    fn remember_one(
        &mut self,
        mut d: Draft,
        code: Option<&dyn CodeIndex>,
        now: i64,
        staged: &mut Vec<Record>,
    ) -> Result<WriteResult> {
        let rejected = |reasons: Vec<String>| WriteResult {
            status: WriteStatus::Rejected,
            id: None,
            supersedes: vec![],
            superseded_by: None,
            reasons,
        };
        let verdict = gate::check(&mut d, &self.config.gate);
        let (mut status, mut reasons) = match verdict {
            Verdict::Reject(r) => return Ok(rejected(r)),
            Verdict::Quarantine(r) => (Status::Quarantined, r),
            Verdict::Accept(flags) => (Status::Active, flags),
        };
        let flags = if status == Status::Active {
            reasons.clone()
        } else {
            vec![]
        };
        let times = (
            parse_time("valid_from", &d.valid_from),
            parse_time("valid_to", &d.valid_to),
            parse_time("expires_at", &d.expires_at),
        );
        let (valid_from, valid_to, expires_at) = match times {
            (Ok(a), Ok(b), Ok(c)) => (a, b, c),
            (a, b, c) => {
                let errs = [a.err(), b.err(), c.err()].into_iter().flatten().collect();
                return Ok(rejected(errs));
            }
        };
        let scope = clean(d.scope.take()).unwrap_or_else(|| self.config.default_scope.clone());
        let key = clean(d.key.take());
        let session = clean(d.session.take());
        let title = clean(d.title.take());
        let text = d.text.trim().to_string();
        let detail = clean(d.detail.take());
        let mut ents: BTreeSet<String> = d
            .entities
            .iter()
            .map(|e| entities::normalize(e))
            .filter(|e| !e.is_empty())
            .collect();
        let source_text = match &title {
            Some(t) => format!("{t}. {text}"),
            None => text.clone(),
        };
        ents.extend(entities::extract(&source_text));
        let ents: Vec<String> = ents.into_iter().take(entities::MAX_ENTITIES).collect();
        let tags: Vec<String> = d
            .tags
            .iter()
            .map(|t| t.trim().to_lowercase())
            .filter(|t| !t.is_empty())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let mut anchors: Vec<Anchor> = Vec::new();
        for a in d.anchors {
            let path = a.path.trim().trim_start_matches("./").to_string();
            if path.is_empty() {
                return Ok(rejected(vec!["anchor.path".into()]));
            }
            let unit = clean(a.unit);
            let hash = clean(a.hash).or_else(|| {
                code.and_then(|c| match &unit {
                    Some(u) => c.unit_hash(u),
                    None => c.file_hash(&path),
                })
            });
            anchors.push(Anchor { path, unit, hash });
        }
        anchors.sort();
        anchors.dedup();

        if status == Status::Active
            && d.provenance.source == Source::Agent
            && d.kind == Kind::Note
            && self.config.review_agent_notes
        {
            status = Status::Proposed;
            reasons.push("review:agent-note".into());
        }

        let norm_text = text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase();
        let content_hash = hk_core::short_hash(
            format!(
                "{}\u{1f}{scope}\u{1f}{}\u{1f}{}\u{1f}{}\u{1f}{norm_text}",
                d.kind.as_str(),
                key.as_deref().unwrap_or(""),
                session.as_deref().unwrap_or(""),
                valid_from.map(|v| v.to_string()).unwrap_or_default()
            )
            .as_bytes(),
            16,
        );

        // Exact duplicate: merge provenance; a proposed item confirmed by another run is promoted.
        let existing = self.state.content.get(&content_hash).copied();
        let near = if existing.is_none() && status != Status::Quarantined {
            self.near_duplicate(d.kind, &scope, key.as_deref(), &text)
        } else {
            None
        };
        if let Some(i) = existing.or(near) {
            let it = &self.state.items[i as usize];
            let id = it.id.clone();
            let promote = it.status() == Status::Proposed
                && status != Status::Quarantined
                && (d.provenance.source == Source::Human
                    || it
                        .provenance
                        .iter()
                        .any(|p| p.run_id != d.provenance.run_id));
            if it.status() == Status::Quarantined || status != Status::Quarantined {
                self.stage(
                    Op::Merge {
                        id: id.clone(),
                        provenance: d.provenance.clone(),
                    },
                    now,
                    staged,
                )?;
            }
            let mut why = vec![if existing.is_some() {
                "duplicate".to_string()
            } else {
                "near-duplicate".to_string()
            }];
            if promote {
                self.stage(
                    Op::Status {
                        id: id.clone(),
                        status: Status::Active,
                        reason: "confirmed by an independent run".into(),
                    },
                    now,
                    staged,
                )?;
                why.push("promoted".into());
            }
            return Ok(WriteResult {
                status: WriteStatus::Merged,
                id: Some(id),
                supersedes: vec![],
                superseded_by: None,
                reasons: why,
            });
        }

        let seq = self.state.seq + 1;
        let mut id = format!("m{}", &content_hash[..15]);
        if self.state.by_id.contains_key(&id) {
            id = format!(
                "m{}",
                &hk_core::short_hash(format!("{content_hash}{seq}").as_bytes(), 8)[..15]
            );
        }
        let item = Item {
            id: id.clone(),
            seq,
            kind: d.kind,
            scope: scope.clone(),
            key: key.clone(),
            title,
            text,
            detail,
            entities: ents,
            tags,
            session,
            valid_from,
            valid_to,
            recorded_at: now,
            expires_at,
            anchors,
            provenance: vec![d.provenance],
            status_log: vec![(seq, status, reasons.join(","))],
            superseded: None,
            feedback: vec![],
            content_hash,
            flags,
        };
        let when = item.when();
        self.stage(Op::Put(Box::new(item)), now, staged)?;

        let mut supersedes = Vec::new();
        let mut superseded_by = None;
        if let (Some(k), Status::Active) = (&key, status) {
            let current: Vec<u32> = self
                .state
                .slots
                .get(&(scope.clone(), k.clone()))
                .map(|v| {
                    v.iter()
                        .copied()
                        .filter(|&j| {
                            let o = &self.state.items[j as usize];
                            o.id != id && o.status() == Status::Active && o.superseded.is_none()
                        })
                        .collect()
                })
                .unwrap_or_default();
            for j in current {
                let other = &self.state.items[j as usize];
                let other_id = other.id.clone();
                if when >= other.when() {
                    self.stage(
                        Op::Supersede {
                            old: other_id.clone(),
                            by: id.clone(),
                        },
                        now,
                        staged,
                    )?;
                    supersedes.push(other_id);
                } else if superseded_by.is_none() {
                    self.stage(
                        Op::Supersede {
                            old: id.clone(),
                            by: other_id.clone(),
                        },
                        now,
                        staged,
                    )?;
                    superseded_by = Some(other_id);
                }
            }
        }
        Ok(WriteResult {
            status: match status {
                Status::Proposed => WriteStatus::Proposed,
                Status::Quarantined => WriteStatus::Quarantined,
                _ => WriteStatus::Added,
            },
            id: Some(id),
            supersedes,
            superseded_by,
            reasons,
        })
    }

    /// A live item of the same kind, scope and slot whose words nearly match `text` (Jaccard at
    /// least 0.85). Statements only: messages, events and episodes are records, kept as written.
    fn near_duplicate(
        &self,
        kind: Kind,
        scope: &str,
        key: Option<&str>,
        text: &str,
    ) -> Option<u32> {
        if !matches!(
            kind,
            Kind::Fact | Kind::Preference | Kind::Procedure | Kind::Note
        ) {
            return None;
        }
        let part = self.state.scopes.get(scope)?;
        let q = self.state.query_terms(text);
        if q.is_empty() {
            return None;
        }
        let words = word_set(text);
        let hits = self.state.bm25.search(&[part], &q, 5, |i| {
            let it = &self.state.items[i as usize];
            it.kind == kind
                && it.key.as_deref() == key
                && it.superseded.is_none()
                && matches!(it.status(), Status::Active | Status::Proposed)
        });
        hits.into_iter()
            .map(|(_, i)| i)
            .find(|&i| jaccard(&words, &word_set(&self.state.items[i as usize].text)) >= 0.85)
    }

    fn require(&self, id: &str) -> Result<u32> {
        self.state
            .get(id)
            .ok_or_else(|| Error::UnknownItem(id.to_string()))
    }

    /// Record whether an item helped the run that used it.
    pub fn feedback(
        &mut self,
        id: &str,
        helpful: bool,
        run_id: &str,
        now: i64,
    ) -> Result<SnapshotRef> {
        let _lock = self.begin_write()?;
        let i = self.require(id)?;
        if self.state.items[i as usize].status() == Status::Forgotten {
            return Err(Error::invalid(format!("item {id} was forgotten")));
        }
        if run_id.trim().is_empty() {
            return Err(Error::invalid("run_id must not be empty"));
        }
        let mut staged = Vec::new();
        self.stage(
            Op::Feedback {
                id: id.to_string(),
                helpful,
                run_id: run_id.to_string(),
            },
            now,
            &mut staged,
        )?;
        self.flush(staged, false)?;
        Ok(self.snapshot())
    }

    /// Accept or reject a proposed or quarantined item (a person's decision).
    pub fn review(
        &mut self,
        id: &str,
        accept: bool,
        reason: &str,
        now: i64,
    ) -> Result<SnapshotRef> {
        let _lock = self.begin_write()?;
        let i = self.require(id)?;
        let st = self.state.items[i as usize].status();
        if !matches!(
            st,
            Status::Proposed | Status::Quarantined | Status::Retired | Status::Active
        ) {
            return Err(Error::invalid(format!("item {id} is {}", st.as_str())));
        }
        let status = if accept {
            Status::Active
        } else {
            Status::Retired
        };
        if status == st {
            return Ok(self.snapshot());
        }
        let mut staged = Vec::new();
        let why = if reason.trim().is_empty() {
            if accept {
                "accepted in review"
            } else {
                "rejected in review"
            }
            .to_string()
        } else {
            reason.trim().to_string()
        };
        self.stage(
            Op::Status {
                id: id.to_string(),
                status,
                reason: why,
            },
            now,
            &mut staged,
        )?;
        self.flush(staged, false)?;
        Ok(self.snapshot())
    }

    /// Forget matching items: their content leaves memory and, because the store compacts at
    /// once, the disk. The deletion itself stays in the log.
    pub fn forget(&mut self, sel: &ForgetSelector, reason: &str, now: i64) -> Result<ForgetReport> {
        let _lock = self.begin_write()?;
        if sel.ids.is_empty() && sel.scope.is_none() && sel.key.is_none() && sel.session.is_none() {
            return Err(Error::invalid("give ids, scope, key or session"));
        }
        let ids: HashSet<&str> = sel.ids.iter().map(String::as_str).collect();
        for id in &ids {
            self.require(id)?;
        }
        let targets: Vec<String> = self
            .state
            .items
            .iter()
            .filter(|it| it.status() != Status::Forgotten)
            .filter(|it| ids.is_empty() || ids.contains(it.id.as_str()))
            .filter(|it| sel.scope.as_ref().is_none_or(|s| &it.scope == s))
            .filter(|it| sel.key.as_ref().is_none_or(|k| it.key.as_ref() == Some(k)))
            .filter(|it| {
                sel.session
                    .as_ref()
                    .is_none_or(|s| it.session.as_ref() == Some(s))
            })
            .map(|it| it.id.clone())
            .collect();
        let mut staged = Vec::new();
        let why = if reason.trim().is_empty() {
            "forgotten on request"
        } else {
            reason.trim()
        };
        for id in &targets {
            self.stage(
                Op::Forget {
                    id: id.clone(),
                    reason: why.to_string(),
                },
                now,
                &mut staged,
            )?;
        }
        let any = !staged.is_empty();
        self.flush(staged, any)?;
        Ok(ForgetReport {
            forgotten: targets,
            snapshot: self.snapshot(),
        })
    }

    /// Expire, promote, retire and re-anchor, deterministically from the state, `now` and the
    /// code index.
    pub fn consolidate(
        &mut self,
        now: i64,
        code: Option<&dyn CodeIndex>,
    ) -> Result<ConsolidationReport> {
        let _lock = self.begin_write()?;
        let mut rep = ConsolidationReport::default();
        let mut ops: Vec<Op> = Vec::new();
        let ttl = self.config.proposal_ttl_days * hk_core::time::DAY_MS;
        for it in &self.state.items {
            let st = it.status();
            match st {
                Status::Active if it.expires_at.is_some_and(|e| e <= now) => {
                    rep.expired.push(it.id.clone());
                    ops.push(Op::Status {
                        id: it.id.clone(),
                        status: Status::Retired,
                        reason: "expired".into(),
                    });
                }
                Status::Proposed => {
                    let runs: BTreeSet<&str> =
                        it.provenance.iter().map(|p| p.run_id.as_str()).collect();
                    let human = it.provenance.iter().any(|p| p.source == Source::Human);
                    if runs.len() >= 2 || human {
                        rep.promoted.push(it.id.clone());
                        ops.push(Op::Status {
                            id: it.id.clone(),
                            status: Status::Active,
                            reason: "confirmed".into(),
                        });
                    } else if it.recorded_at + ttl <= now {
                        rep.unreviewed.push(it.id.clone());
                        ops.push(Op::Status {
                            id: it.id.clone(),
                            status: Status::Retired,
                            reason: "not confirmed in time".into(),
                        });
                    }
                }
                Status::Active if it.kind == Kind::Procedure => {
                    let (h, x) = it.feedback_at(u64::MAX);
                    if x >= h + self.config.harmful_margin {
                        rep.harmful.push(it.id.clone());
                        ops.push(Op::Status {
                            id: it.id.clone(),
                            status: Status::Retired,
                            reason: format!("harmful {x} vs helpful {h}"),
                        });
                    }
                }
                _ => {}
            }
            if let (Some(c), Status::Active | Status::Proposed) = (code, st) {
                let (stale, moved) = crate::search::anchor_state(it, c);
                if !moved.is_empty() {
                    let anchors = it
                        .anchors
                        .iter()
                        .map(|a| {
                            match moved
                                .iter()
                                .find(|(from, _)| a.unit.as_deref() == Some(from.as_str()))
                            {
                                Some((_, to)) => Anchor {
                                    path: to.split("::").next().unwrap_or(&a.path).to_string(),
                                    unit: Some(to.clone()),
                                    hash: a.hash.clone(),
                                },
                                None => a.clone(),
                            }
                        })
                        .collect();
                    rep.reanchored.push(it.id.clone());
                    ops.push(Op::Reanchor {
                        id: it.id.clone(),
                        anchors,
                    });
                } else if !stale.is_empty() {
                    rep.stale.push(it.id.clone());
                }
            }
        }
        let mut staged = Vec::new();
        for op in ops {
            self.stage(op, now, &mut staged)?;
        }
        self.flush(staged, false)?;
        rep.snapshot = Some(self.snapshot());
        Ok(rep)
    }

    /// Write a new base snapshot and truncate the log.
    pub fn compact(&mut self) -> Result<()> {
        let _lock = self.begin_write()?;
        self.flush(Vec::new(), true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jaccard_is_intersection_over_union() {
        let a = word_set("refund the order twice");
        let b = word_set("refund the order twice now");
        let j = jaccard(&a, &b);
        assert!((j - 4.0 / 5.0).abs() < 1e-9, "{j}");
        assert!(
            jaccard(
                &word_set("Service 1 owns the queue"),
                &word_set("Service 2 owns the queue")
            ) < 0.85
        );
        assert_eq!(jaccard(&a, &a), 1.0);
    }
}
