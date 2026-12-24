//! What Apple has handed over and AppPort has not taken yet. A notification is on disk here before it is
//! acknowledged to Apple, and leaves only when AppPort says it has it.
//!
//!   <seq>.raw    the notification as it arrived: 20 bytes of topic hash, then its payload
//!   <seq>.json   the same, decoded
//!   seen         the keys of what AppPort has taken, so that Apple's repeats are recognised

use serde_json::Value;
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{Result, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const REMEMBERED: usize = 10_000;

pub struct Inbox {
    dir: PathBuf,
    next: u64,
    pub raw: BTreeMap<u64, Vec<u8>>,
    pub ready: BTreeMap<u64, Value>,
    seen: HashSet<String>,
    order: VecDeque<String>,
}

pub fn private_dir(dir: &Path) -> Result<()> {
    fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)
}

/// Files that only this user can read.
pub fn private() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.mode(0o600);
    options
}

/// Written completely, or not at all.
pub fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let part = path.with_extension("part");
    let mut f = private().write(true).create(true).truncate(true).open(&part)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    fs::rename(&part, path)?;
    File::open(path.parent().unwrap())?.sync_all()
}

impl Inbox {
    pub fn open(dir: PathBuf) -> Result<Self> {
        private_dir(&dir)?;
        let mut inbox = Inbox { next: 1, raw: BTreeMap::new(), ready: BTreeMap::new(), seen: HashSet::new(), order: VecDeque::new(), dir };
        for key in fs::read_to_string(inbox.dir.join("seen")).unwrap_or_default().lines() {
            inbox.remember(key);
        }
        let kept: String = inbox.order.iter().map(|k| format!("{k}\n")).collect();
        write_private(&inbox.dir.join("seen"), kept.as_bytes())?;
        for entry in fs::read_dir(&inbox.dir)? {
            let path = entry?.path();
            let Some(seq) = path.file_stem().and_then(|s| s.to_str()).and_then(|s| s.parse::<u64>().ok()) else { continue };
            match path.extension().and_then(|e| e.to_str()) {
                Some("raw") => drop(inbox.raw.insert(seq, fs::read(&path)?)),
                Some("json") => drop(inbox.ready.insert(seq, serde_json::from_slice(&fs::read(&path)?)?)),
                _ => continue,
            }
            inbox.next = inbox.next.max(seq + 1);
        }
        Ok(inbox)
    }

    fn path(&self, seq: u64, kind: &str) -> PathBuf {
        self.dir.join(format!("{seq:020}.{kind}"))
    }

    fn remember(&mut self, key: &str) {
        if self.seen.insert(key.into()) {
            self.order.push_back(key.into());
        }
        if self.order.len() > REMEMBERED {
            self.seen.remove(&self.order.pop_front().unwrap());
        }
    }

    /// Whether this was decoded or taken already.
    pub fn has(&self, key: &str) -> bool {
        self.seen.contains(key) || self.ready.values().any(|e| e["key"] == key && e["kind"] != "unreadable")
    }

    pub fn put(&mut self, raw: Vec<u8>) -> Result<()> {
        write_private(&self.path(self.next, "raw"), &raw)?;
        self.raw.insert(self.next, raw);
        self.next += 1;
        Ok(())
    }

    pub fn decoded(&mut self, seq: u64, event: Value) -> Result<()> {
        write_private(&self.path(seq, "json"), event.to_string().as_bytes())?;
        self.ready.insert(seq, event);
        Ok(())
    }

    /// Something the bridge itself has to say, once for each `key`.
    pub fn add(&mut self, event: Value) -> Result<Option<u64>> {
        if event["key"].as_str().is_none_or(|key| self.has(key)) {
            return Ok(None);
        }
        let seq = self.next;
        self.next += 1;
        self.decoded(seq, event)?;
        Ok(Some(seq))
    }

    /// The raw form is no longer needed: it was decoded (and the session it advanced is saved), or it says nothing.
    pub fn drop_raw(&mut self, seq: u64) -> Result<()> {
        self.raw.remove(&seq);
        fs::remove_file(self.path(seq, "raw"))
    }

    /// AppPort has it.
    pub fn taken(&mut self, seq: u64) -> Result<()> {
        let Some(event) = self.ready.get(&seq) else { return Ok(()) };
        // What could not be read is not remembered: its sender may send it again, sealed so that it can be.
        if let (Some(key), true) = (event["key"].as_str().map(str::to_owned), event["kind"] != "unreadable") {
            let mut f = private().append(true).create(true).open(self.dir.join("seen"))?;
            writeln!(f, "{key}")?;
            f.sync_all()?;
            self.remember(&key);
        }
        self.ready.remove(&seq);
        fs::remove_file(self.path(seq, "json"))
    }
}
