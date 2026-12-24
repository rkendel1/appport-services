//! What this device has seen of the account's conversations: who is in them and what they are called. There is no
//! directory at Apple to ask (IMESSAGE.md), so a conversation is known from the first message or change that names it,
//! and not before. It is kept because Apple's protocol needs it: whoever writes to a group, or changes who is in it,
//! has to say who that is and count the changes.
//!
//!   conversations/<digest of its id>.json   one conversation, until nothing was heard of it for a year
//!   conversations.json                      since when, and whether a client was ever told of them

use crate::inbox::{private_dir, write_private};
use crate::seal::hex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};
use std::io::Result;
use std::path::PathBuf;

/// A change takes a moment to reach every device. So long after one, what a message says of the group does not count:
/// its sender may not have heard. After that it does, in case the change was missed here.
const SETTLING: u64 = 60_000;

pub struct Conversations {
    own: PathBuf,
    known: BTreeMap<String, Value>,
    pub since: u64,
    /// Events are made of what is new. Before any client asks for them, nobody would take them.
    pub told: bool,
}

/// What a message, a change or an accepted request says of a conversation.
pub struct Said {
    /// Apple's id of the group, as `group:<id>`, or the other person's handle.
    pub id: String,
    pub direct: bool,
    /// Apple's id as it is. Two people's conversation has one too, but not always the same.
    pub group: Option<String>,
    /// Everyone but the account.
    pub others: Vec<String>,
    /// Whether it says who is in it now. If not, `others` only counts for a conversation that is new here.
    pub members: bool,
    /// Whether the account is, if that is said.
    pub member: Option<bool>,
    pub name: Option<String>,
    pub photo: Option<bool>,
    /// The count of changes, as far as the one who said it knows; 0 if they did not say.
    pub version: u64,
    pub by: String,
    pub at: u64,
    pub message: bool,
}

pub fn strings(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
}

fn lists(c: &Value, field: &str, handle: &str) -> bool {
    c[field].as_array().is_some_and(|all| all.iter().any(|p| p == handle))
}

/// Changes of a group name people without `tel:` and `mailto:`. What is neither stays what it is.
pub fn uri(address: &str) -> String {
    let bare = imsg::message_ops::strip_uri_scheme(address);
    if bare.contains('@') {
        format!("mailto:{}", bare.to_lowercase())
    } else if bare.bytes().any(|b| b.is_ascii_digit()) && bare.strip_prefix('+').unwrap_or(bare).bytes().all(|b| b.is_ascii_digit()) {
        format!("tel:{bare}")
    } else {
        address.to_string()
    }
}

/// Everyone in `people` but the account, each once and in order.
pub fn others<'a>(people: impl IntoIterator<Item = &'a String>, me: &str) -> Vec<String> {
    let mut others: Vec<String> = people.into_iter().map(|p| uri(p)).filter(|p| p != me).collect();
    others.sort();
    others.dedup();
    others
}

impl Conversations {
    pub fn open(own: PathBuf, now: u64) -> Result<Self> {
        let dir = own.join("conversations");
        private_dir(&dir)?;
        let read = |p: PathBuf| std::fs::read(p).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok());
        let about = read(own.join("conversations.json"));
        let mut known = BTreeMap::new();
        for entry in std::fs::read_dir(&dir)? {
            let path = entry?.path();
            if let Some(c) = read(path.clone()).filter(|_| path.extension().is_some_and(|e| e == "json")) {
                known.insert(c["id"].as_str().unwrap_or_default().to_string(), c);
            }
        }
        let field = |k: &str| about.as_ref().map(|a| a[k].clone()).unwrap_or_default();
        let c = Conversations { own, known, since: field("since").as_u64().unwrap_or(now), told: field("told") == true };
        if about.is_none() {
            c.write_about()?;
        }
        Ok(c)
    }

    fn write_about(&self) -> Result<()> {
        write_private(&self.own.join("conversations.json"), json!({ "since": self.since, "told": self.told }).to_string().as_bytes())
    }

    /// From now on there are events, also while no client is there.
    pub fn tell(&mut self) -> Result<()> {
        if !std::mem::replace(&mut self.told, true) {
            self.write_about()?;
        }
        Ok(())
    }

    pub fn get(&self, id: &str) -> Option<&Value> {
        self.known.get(id)
    }

    pub fn put(&mut self, c: Value) -> Result<()> {
        let id = c["id"].as_str().unwrap_or_default().to_string();
        let file = self.own.join("conversations").join(format!("{}.json", hex(&Sha256::digest(&id)[..16])));
        write_private(&file, c.to_string().as_bytes())?;
        self.known.insert(id, c);
        Ok(())
    }

    /// The ones last heard of first, from the one after `after`, and where the next page begins.
    pub fn list(&self, kind: Option<&str>, participant: Option<&str>, after: Option<&str>, limit: usize) -> (Vec<Value>, Option<String>) {
        let heard = |c: &Value| c["last"].as_u64().max(c["changed"].as_u64()).unwrap_or_default();
        let from = after.and_then(|a| a.split_once(' ')).map(|(at, id)| (Reverse(at.parse().unwrap_or_default()), id));
        let mut found: Vec<(Reverse<u64>, &str, &Value)> = self.known.iter().map(|(id, c)| (Reverse(heard(c)), id.as_str(), c)).collect();
        found.retain(|(at, id, c)| {
            kind.is_none_or(|k| (k == "direct") == (c["direct"] == true))
                && participant.is_none_or(|p| lists(c, "participants", p))
                && from.is_none_or(|f| (*at, *id) > f)
        });
        found.sort_by_key(|(at, id, _)| (*at, *id));
        let next = (found.len() > limit).then(|| found.get(limit.saturating_sub(1)).map(|(at, id, _)| format!("{} {id}", at.0))).flatten();
        (found.into_iter().take(limit).map(|f| f.2.clone()).collect(), next)
    }

    /// The conversation after this, and what is new about it: nothing if whoever says it is not in it, or it is old news.
    pub fn after(&self, said: &Said, me: &str) -> (Value, Vec<Value>) {
        let known = self.known.get(&said.id);
        let mut now = known.cloned().unwrap_or_else(|| {
            json!({ "id": said.id, "direct": said.direct, "group": said.group, "participants": said.others, "member": said.member.unwrap_or(true), "name": said.name.as_ref().filter(|n| !n.is_empty()),
                "photo": said.photo.unwrap_or(false), "version": said.version, "first": said.at, "changed": said.at, "settled": said.at, "last": null })
        });
        let mut news = vec![];
        let was = strings(&now["participants"]);
        let version = now["version"].as_u64().unwrap_or_default();
        let inside = said.by == me || was.contains(&said.by);
        let since = now[if said.message { "settled" } else { "changed" }].as_u64().unwrap_or_default();
        let newer = said.version > version || (said.version == 0 || said.version == version) && said.at >= since;
        let mut met = vec![];
        if known.is_none() {
            news.push(json!({ "what": "discovered" }));
            met = was;
        } else if inside && newer && !said.direct {
            let (added, mut removed): (Vec<String>, Vec<String>) = if said.members {
                (said.others.iter().filter(|p| !was.contains(p)).cloned().collect(), was.into_iter().filter(|p| !said.others.contains(p)).collect())
            } else {
                Default::default()
            };
            let mut joined = added.clone();
            if let Some(member) = said.member.filter(|m| now["member"] != *m) {
                now["member"] = member.into();
                if member { &mut joined } else { &mut removed }.push(me.to_string());
            }
            if !joined.is_empty() || !removed.is_empty() {
                news.push(json!({ "what": "members", "added": joined, "removed": removed }));
                now["participants"] = json!(said.others);
                met = added;
            }
            let named = said.name.as_ref().map(|n| if n.is_empty() { Value::Null } else { json!(n) }).filter(|n| now["name"] != *n);
            let pictured = said.photo.is_some_and(|p| p || now["photo"] == true);
            if named.is_some() || pictured {
                let changed: Vec<&str> = [("name", named.is_some()), ("photo", pictured)].into_iter().filter(|c| c.1).map(|c| c.0).collect();
                news.push(json!({ "what": "updated", "changed": changed, "previousName": now["name"] }));
                now["name"] = named.unwrap_or(now["name"].take());
                now["photo"] = said.photo.map_or(now["photo"].take(), Value::from);
            }
            now["version"] = version.max(said.version).into();
            if !news.is_empty() {
                now["changed"] = said.at.into();
                now["settled"] = (said.at + if said.message { 0 } else { SETTLING }).into();
            }
        }
        if said.direct && said.group.is_some() {
            now["group"] = json!(said.group);
        }
        if said.message {
            now["last"] = now["last"].as_u64().unwrap_or_default().max(said.at).into();
        }
        // Everyone who was ever in it: whoever comes back is no discovery.
        now["met"] = json!([strings(&now["met"]), met.clone()].concat().into_iter().collect::<BTreeSet<_>>());
        met.retain(|p| !self.known.values().any(|c| lists(c, "met", p)));
        news.extend(met.into_iter().map(|p| json!({ "what": "participant", "handle": p })));
        (now, news)
    }
}
