//! Which messages there were, so that what refers to one later can be told apart from what only says so: a reaction, a
//! reply, an edit, or taking it back. Without what they say.
//!
//!   messages/<GUID>.json   whose it is, when it was sent, in which conversation, of what parts, for 30 days

use crate::fail;
use crate::inbox::{private_dir, write_private};
use imsg::messages::{parse_uuid_bytes, uuid_string};
use serde_json::{json, Value};
use std::io::Result;
use std::path::PathBuf;

/// Apple's own limits (support.apple.com/guide/iphone/iphe67195653). Nothing says that anyone enforces them later on.
const EDIT_FOR: u64 = 15 * 60_000;
const EDITS: usize = 5;
const UNSEND_FOR: u64 = 2 * 60_000;

pub struct Messages(PathBuf);

impl Messages {
    pub fn open(dir: PathBuf) -> Result<Self> {
        private_dir(&dir).map(|()| Messages(dir))
    }

    /// The name comes from outside, so it is a GUID or no file.
    fn file(&self, guid: &str) -> Option<PathBuf> {
        parse_uuid_bytes(guid).ok().map(|b| self.0.join(format!("{}.json", uuid_string(&b).to_uppercase())))
    }

    pub fn get(&self, guid: &str) -> Option<Value> {
        serde_json::from_slice(&std::fs::read(self.file(guid)?).ok()?).ok()
    }

    pub fn put(&self, m: &Value) -> Result<()> {
        self.file(m["guid"].as_str().unwrap_or_default()).map_or(Ok(()), |file| write_private(&file, m.to_string().as_bytes()))
    }
}

/// The GUID in a reference to a message, whatever stands before it: which part of it is meant, and what kind of thing.
pub fn id_in(reference: &str) -> String {
    let id = reference.get(reference.len().saturating_sub(36)..).filter(|id| parse_uuid_bytes(id).is_ok());
    id.map_or_else(|| reference.to_string(), str::to_uppercase)
}

/// The parts of a message in Apple's order: `text`, or an attachment by its id here.
pub fn parts(xml: Option<&str>, ids: &[String]) -> Vec<String> {
    let mut ids = ids.iter();
    let mut parts = vec![];
    for (i, piece) in xml.unwrap_or_default().split("<FILE").enumerate() {
        let mut tag = i > 0;
        if tag {
            parts.push(ids.next().cloned().unwrap_or_else(|| "file".into()));
        }
        let text = piece.chars().filter(|c| {
            let was = tag;
            tag = *c == '<' || tag && *c != '>';
            !was && !tag
        });
        if text.collect::<String>().trim() != "" {
            parts.push("text".into());
        }
    }
    if parts.is_empty() {
        vec!["text".into()]
    } else {
        parts
    }
}

/// Which part is meant, for a message that has several.
pub fn part_of(m: &Value, part: u64) -> Value {
    m["parts"].as_array().filter(|p| p.len() > 1).and_then(|p| p.get(part as usize)).cloned().unwrap_or_default()
}

/// Which of its parts the sender has taken back: `None` for all of it, also where it is not known what else there was.
pub fn taken_back(m: &Value) -> Option<Vec<&str>> {
    let gone = |i: usize| m["unsent"].as_array().is_some_and(|all| all.iter().any(|p| p == i));
    let parts: Vec<&str> = m["parts"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    let taken: Vec<&str> = parts.iter().enumerate().filter(|(i, _)| gone(*i)).map(|(_, p)| *p).collect();
    (taken.len() < parts.len() || m["unsent"].is_null()).then_some(taken)
}

/// Takes out of an event what the sender has taken back. Whether that changed anything.
pub fn redact(event: &mut Value, m: &Value) -> bool {
    let taken = taken_back(m);
    let text = taken.as_ref().is_none_or(|t| t.contains(&"text"));
    // An edit is only ever one of the text.
    if !text && (event["kind"] == "edit" || taken.as_ref().is_some_and(Vec::is_empty)) {
        return false;
    }
    if text {
        event["text"] = "".into();
        for field in ["subject", "link", "app"].into_iter().filter(|f| event.get(f).is_some()).collect::<Vec<_>>() {
            event[field] = Value::Null;
        }
    }
    if let Some(attachments) = event.get_mut("attachments").and_then(Value::as_array_mut) {
        attachments.retain(|a| taken.as_ref().is_some_and(|t| !t.iter().any(|id| a["id"] == *id)));
    }
    event["unsent"] = m["unsentAt"].clone();
    true
}

/// Why this cannot be done to a message now, if so.
pub fn refusal(m: Option<&Value>, conversation: &str, what: &str, now: u64) -> Option<Value> {
    let Some(m) = m.filter(|m| m["conversation"] == conversation) else {
        return Some(fail("unknown_message", "nothing is known of this message in this conversation"));
    };
    let parts = m["parts"].as_array().map_or(0, Vec::len);
    let since = now.saturating_sub(m["at"].as_u64().unwrap_or_default());
    let (code, why) = match what {
        _ if taken_back(m).is_none() => ("message_unsent", "it was taken back"),
        "react" | "reply" | "read" => return None,
        _ if m["own"] != true => ("not_own_message", "it was not sent from here"),
        // imsg takes back the first part, and an edit is one of a text.
        "unsend" if parts != 1 => ("unsupported_message", "it has several parts, and only the first could be taken back"),
        "edit" if m["parts"] != json!(["text"]) => ("unsupported_message", "it is not a text alone"),
        "edit" if m["edits"].as_array().is_some_and(|e| e.len() >= EDITS) => ("edited_too_often", "it was edited five times"),
        "edit" if since > EDIT_FOR => ("too_late", "a message can be edited for 15 minutes"),
        "unsend" if since > UNSEND_FOR => ("too_late", "a message can be taken back for 2 minutes"),
        _ => return None,
    };
    Some(fail(code, why))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_parts_of_a_message_are_in_apples_order() {
        let ids = ["a".to_string(), "b".to_string()];
        let of = |xml: &str| parts(Some(xml), &ids);
        assert_eq!(parts(None, &[]), ["text"]);
        assert_eq!(of("<html><body><b>bold</b> text</body></html>"), ["text"]);
        assert_eq!(of("<html><body><FILE name=\"x\"/></body></html>"), ["a"]);
        assert_eq!(of("<html><body>before<FILE name=\"x\"/><FILE name=\"y\"></FILE> after</body></html>"), ["text", "a", "b", "text"]);
        assert_eq!(of("<html><body><FILE/><FILE/><FILE/></body></html>"), ["a", "b", "file"]);
    }

    #[test]
    fn a_reference_names_one_message_whatever_stands_before_it() {
        let id = "11111111-AAAA-4AAA-8AAA-111111111111";
        for said in [id.to_string(), id.to_lowercase(), format!("p:0/{id}"), format!("bp:{id}")] {
            assert_eq!(id_in(&said), id);
        }
        assert_eq!([id_in(""), id_in("p:0/é"), id_in(&format!("{id}é"))], [String::new(), "p:0/é".into(), format!("{id}é")]);
    }

    #[test]
    fn apples_limits() {
        let m = |own: bool, more: Value| {
            let mut m = json!({ "conversation": "c", "own": own, "at": 1_000_000, "parts": ["text"] });
            m.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            m
        };
        let code = |m: &Value, what: &str, after: u64| refusal(Some(m), "c", what, 1_000_000 + after).map(|e| e["code"].as_str().unwrap().to_string());
        let mine = m(true, json!({}));
        assert_eq!([code(&mine, "edit", EDIT_FOR), code(&mine, "unsend", UNSEND_FOR), code(&mine, "react", u64::MAX / 2)], [None, None, None]);
        assert_eq!([code(&mine, "edit", EDIT_FOR + 1), code(&mine, "unsend", UNSEND_FOR + 1)], [Some("too_late".into()), Some("too_late".into())]);
        assert_eq!(code(&m(true, json!({ "edits": [1, 2, 3, 4] })), "edit", 0), None);
        assert_eq!(code(&m(true, json!({ "edits": [1, 2, 3, 4, 5] })), "edit", 0), Some("edited_too_often".into()));
        assert_eq!(code(&m(false, json!({})), "edit", 0), Some("not_own_message".into()));
        assert_eq!(code(&m(true, json!({ "parts": ["file", "text"] })), "unsend", 0), Some("unsupported_message".into()));
        assert_eq!(code(&m(true, json!({ "parts": ["file"] })), "unsend", 0), None);
        assert_eq!(code(&m(false, json!({ "unsent": [0] })), "react", 0), Some("message_unsent".into()));
        assert_eq!(refusal(Some(&mine), "another", "react", 0).unwrap()["code"], "unknown_message");
    }
}
