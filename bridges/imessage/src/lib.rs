//! One iMessage account, one connection to Apple, one local socket for AppPort. Protocol: README.md.
//!
//! Everything runs in one loop, so nothing that is sent can get between an incoming message and the disk:
//! read a notification, write it down, acknowledge it, and only then find out what it says. The one thing that takes
//! long, moving the content of attachments, happens on threads beside it.

mod conversations;
mod inbox;
mod messages;
mod seal;
mod transfer;

use conversations::{others, strings, uri, Conversations, Said};
use imsg::apns::{topic_hash, Courier, PushIdentity, RsaPrivateKey, CMD_KEEPALIVE, CMD_KEEPALIVE_ACK};
use imsg::error::{IMessageError, Result};
use imsg::message_ops::{
    parse_balloon, parse_edit_or_unsend, parse_group_op, parse_reaction, parse_typing, parse_url_preview, render_attachment_xml, AttachmentXml, EditOrUnsend,
    GroupOp, ParticipantChange, Reaction, ReactionPayload, TypingPayload,
};
use imsg::messages::*;
use imsg::ngm::NgmIdentity;
use imsg::store::LocalStore;
use inbox::{private_dir, write_private, Inbox};
use messages::{id_in, part_of, redact, refusal, taken_back, Messages};
use plist::{Dictionary, Value as P};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::Shutdown;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use transfer::{Fault, Outgoing, Store};

pub const PROTOCOL: &str = "appport.imessage-bridge/1";
const LOOKUP_WAIT: Duration = Duration::from_secs(15);
const CONFIRM_WAIT: Duration = Duration::from_secs(20);
/// How long Apple's answer is waited for when the account types, or stops. After that nobody would care.
const TYPING_WAIT: Duration = Duration::from_secs(5);
const LINGER: Duration = Duration::from_secs(10);
const MAX_LINE: u64 = 1_000_000;
/// A connection that lasted this long was a good one: the next failure starts again with a short wait.
const SETTLED: Duration = Duration::from_secs(60);
/// A sender that cannot be looked up is tried again after these many seconds, and then reported as unreadable.
const LOOKUP_AGAIN: [u64; 3] = [2, 10, 60];
/// How many attachments, or messages with attachments, are moved at once. The others wait.
const TRANSFERS: usize = 3;
/// After this a message whose attachments are still not with Apple is given up. Nothing of it was sent.
const UPLOAD_WAIT: Duration = Duration::from_secs(1800);
/// How long the bridge waits for what is on its way when it is told to stop.
const STOP_WAIT: Duration = Duration::from_secs(10);
/// How long it knows what it sent and received, and how long a file that nobody took stays.
const KEEP: Duration = Duration::from_secs(30 * 86_400);
/// A conversation of which nothing was heard for so long is forgotten, and discovered again if it goes on.
const KEEP_CONVERSATIONS: Duration = Duration::from_secs(365 * 86_400);
const KEEP_FILES: Duration = Duration::from_secs(2 * 86_400);
const MAX_ATTACHMENTS: usize = 50;
/// The kinds of event that a client is told of only if it asks: later than the first version of the protocol.
const ASKED_FOR: [&str; 2] = ["attachment", "conversation"];
/// These were `other` before. A client that does not ask for them still gets that.
const INTERACTIONS: [&str; 3] = ["reaction", "edit", "unsend"];
/// What this bridge can do besides sending and receiving, for `hello`.
const ACTS: [&str; 9] = ["react", "reply", "edit", "unsend", "delivery", "read.receipts", "read.mark", "typing", "typing.send"];
/// Apple's reactions, in its own order. A sticker comes, and is not sent from here.
const REACTIONS: [&str; 8] = ["love", "like", "dislike", "laugh", "emphasize", "question", "emoji", "sticker"];

static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_: libc::c_int) {
    STOP.store(true, Ordering::Relaxed);
}

#[allow(clippy::large_enum_variant)] // One at a time, never stored.
enum In {
    Client(UnixStream),
    Line(String),
    Gone,
    Connected(Result<Courier>),
    /// A transfer needs Apple's permission.
    Ask(Dictionary, Sender<Answer>),
    Uploaded(String, std::result::Result<Vec<AttachmentXml>, Fault>),
    Downloaded(String, std::result::Result<(u64, String), Fault>),
}

type Answer = std::result::Result<Dictionary, Fault>;
/// Runs on a thread of its own. What it returns goes to the loop.
type Job = Box<dyn FnOnce(&Store, transfer::Ask) -> In + Send>;

/// What to do with the answer to a lookup.
enum Then {
    Resolve(Value),
    Send(String),
    Sender(String),
    Hint(Value, Hint),
}

/// What passes: said once, because someone asked for it, and never again.
enum Hint {
    /// The message with this GUID was read.
    Read(String),
    /// The account types in a conversation, or stops. The later of two requests is the one that counts.
    Typing(TypingPayload, String, u64),
}

/// It went out, and Apple may still answer.
struct Typed {
    guid: String,
    call: Value,
    people: Vec<String>,
    until: Instant,
}

struct Lookup {
    uris: Vec<String>,
    until: Instant,
    then: Then,
}

struct Sending {
    call: Value,
    /// Who has to be reachable.
    to: Vec<String>,
    /// Whose devices get it.
    people: Vec<String>,
    msg: IMMessage,
    /// The group it was asked for by name: it goes to whoever is in it when it goes out.
    group: Option<String>,
    /// Not a message, but a change of who is in `group`.
    change: Option<ParticipantChange>,
    /// Not a message, but something done to one.
    act: Option<Act>,
    /// What Apple does not have yet.
    files: Vec<Outgoing>,
    until: Instant,
    /// It went out a second time, because a recipient's keys had changed.
    again: bool,
    /// The caller has its answer; kept a little longer in case Apple reports changed keys for one of the devices.
    answered: bool,
}

/// Something done to a message that there is already.
#[derive(Clone)]
struct Act {
    what: String,
    message: String,
    reaction: Option<(Reaction, bool)>,
    text: String,
}

#[derive(Default)]
struct Asked {
    times: usize,
    next: Option<Instant>,
    running: bool,
}

struct Bridge {
    state: PathBuf,
    own: PathBuf,
    me: String,
    push: PushIdentity,
    ids_key: RsaPrivateKey,
    ids_cert: Vec<u8>,
    legacy: IdsMessageIdentity,
    ngm: NgmIdentity,
    store: LocalStore,
    inbox: Inbox,
    m: Option<Messenger>,
    connected: bool,
    peers: HashMap<Vec<u8>, DeviceTarget>,
    asked: HashMap<String, Asked>,
    lookups: HashMap<Vec<u8>, Lookup>,
    sending: HashMap<String, Sending>,
    out: Option<UnixStream>,
    /// Where files change hands with the client, beside the socket.
    files: PathBuf,
    /// The kinds of event that the client is told of because it asked for them.
    takes: Vec<&'static str>,
    conversations: Conversations,
    messages: Messages,
    /// What was read of a conversation, until the event that tells of it is safe.
    heard: Option<Value>,
    /// What people's devices have said of each message: `{ guid, by: { <address>: { delivered, read, failed } } }`, each
    /// with Apple's time of it, if it gave one, and when it was heard. For 30 days.
    receipts: Messages,
    /// A receipt, until the event that tells of it is safe.
    noted: Option<Value>,
    typed: Vec<Typed>,
    /// The last request about typing in each conversation.
    typing: HashMap<String, u64>,
    /// Told after the message they came with.
    fresh: Vec<u64>,
    transfers: Arc<Store>,
    tx: Sender<In>,
    jobs: VecDeque<Job>,
    running: usize,
    asks: HashMap<i64, (Instant, Sender<Answer>)>,
    /// Who waits for which attachment.
    fetching: HashMap<String, Vec<Value>>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

fn get<'a>(d: &'a Dictionary, key: &str) -> Option<&'a str> {
    d.get(key).and_then(P::as_string)
}

fn data<'a>(d: &'a Dictionary, key: &str) -> Option<&'a [u8]> {
    d.get(key).and_then(P::as_data)
}

/// A notification about messages. Anything else is Apple's instructions to the device, which are JSON.
fn outer(raw: &[u8]) -> Option<Dictionary> {
    if raw.get(..20)? != topic_hash(TOPIC_MADRID) {
        return None;
    }
    plist::from_bytes::<P>(raw.get(20..)?).ok()?.into_dictionary()
}

fn uuid(d: &Dictionary) -> String {
    data(d, "U").map(uuid_string).or_else(|| get(d, "U").map(str::to_owned)).unwrap_or_default().to_uppercase()
}

/// Names a notification, whichever connection it came on.
fn key(d: &Dictionary) -> String {
    let device: String = data(d, "t").unwrap_or_default().iter().map(|b| format!("{b:02x}")).collect();
    format!("{}:{}:{device}", d.get("c").and_then(P::as_signed_integer).unwrap_or(-1), uuid(d))
}

fn sent_at(d: &Dictionary) -> Option<u64> {
    d.get("e").and_then(P::as_unsigned_integer).map(|ns| ns / 1_000_000).filter(|ms| (1_262_304_000_000..4_102_444_800_000).contains(ms))
}

/// The name of a file that changes hands. It comes from outside, so it is never a path.
fn file_name(v: &Value) -> Option<&str> {
    v.as_str().filter(|n| (1..=64).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}

fn fail(code: &str, message: &str) -> Value {
    json!({ "code": code, "message": message })
}

/// Without its disk the bridge can promise nothing: such an error ends it, and Apple keeps what was not acknowledged.
fn disk(e: std::io::Error) -> IMessageError {
    IMessageError::Storage(e.to_string())
}

impl Bridge {
    fn open(state: PathBuf, files: PathBuf, local: bool, tx: Sender<In>) -> Result<Self> {
        let read = |name: &str| fs::read(state.join(name)).map_err(|e| IMessageError::Storage(format!("{name}: {e} (has `imsg setup` finished?)")));
        let config: Value = serde_json::from_slice(&read("config.json")?).unwrap_or_default();
        let me = config["default_handle"].as_str().ok_or_else(|| IMessageError::Storage("config.json names no default_handle".into()))?.to_string();
        let missing = |name: &str| IMessageError::Storage(format!("{name} is missing (has `imsg setup` finished?)"));
        let own = state.join("appport");
        for dir in [&own.join("sent"), &own.join("attachments"), &files] {
            private_dir(dir).map_err(disk)?;
        }
        let device: Value = serde_json::from_slice(&read("device.json")?).unwrap_or_default();
        let info = device["server_friendly_description"].as_str().unwrap_or_default().to_string();
        Ok(Bridge {
            push: PushIdentity::load_json(&state.join("push_identity.json"))?.ok_or_else(|| missing("push_identity.json"))?,
            ids_key: RsaPrivateKey::from_pkcs1_der(&read("ids_key.der")?)?,
            ids_cert: read("ids_cert.der")?,
            legacy: IdsMessageIdentity::from_der(&read("msg_ec.der")?, &read("msg_rsa.der")?)?,
            ngm: NgmIdentity::load_json(&state.join("ngm_identity.json"))?.ok_or_else(|| missing("ngm_identity.json"))?,
            store: LocalStore::open(&state)?,
            inbox: Inbox::open(own.join("inbox")).map_err(disk)?,
            m: None,
            connected: false,
            peers: HashMap::new(),
            asked: HashMap::new(),
            lookups: HashMap::new(),
            sending: HashMap::new(),
            out: None,
            takes: vec![],
            conversations: Conversations::open(own.clone(), now_ms()).map_err(disk)?,
            messages: Messages::open(own.join("messages")).map_err(disk)?,
            heard: None,
            receipts: Messages::open(own.join("receipts")).map_err(disk)?,
            noted: None,
            typed: vec![],
            typing: HashMap::new(),
            fresh: vec![],
            transfers: Arc::new(Store::new(info, local, &STOP)),
            jobs: VecDeque::new(),
            running: 0,
            asks: HashMap::new(),
            fetching: HashMap::new(),
            files,
            tx,
            me,
            own,
            state,
        })
    }

    // ── AppPort's side ───────────────────────────────────────────────────────────────────────────

    fn tell(&mut self, line: Value) {
        if let Some(out) = &mut self.out {
            // A client that does not read may not hold up what arrives: it is let go, and gets everything again.
            if out.write_all(format!("{line}\n").as_bytes()).is_err() {
                let _ = out.shutdown(Shutdown::Both);
                self.out = None;
            }
        }
    }

    /// Offers an event. To a client that does not know the kind it is one that this version does not carry, as before.
    fn offer_event(&mut self, seq: u64, event: Value) {
        let kind = event["kind"].as_str().unwrap_or_default();
        let known = !INTERACTIONS.contains(&kind) || self.takes.contains(&kind);
        let event = if known {
            event
        } else {
            json!({ "kind": "other", "what": kind, "guid": event["guid"], "sender": event["sender"], "key": event["key"], "at": event["at"] })
        };
        self.tell(json!({ "type": "event", "seq": seq, "event": event }));
    }

    fn status(&self, kind: &str) -> Value {
        let expires = imsg::csr::cert_validity_unix(&self.ids_cert).map(|v| v.1 * 1000).ok();
        json!({ "type": kind, "protocol": PROTOCOL, "bridge": env!("CARGO_PKG_VERSION"), "account": self.me, "connected": self.connected,
            "registrationExpiresAt": expires, "registrationNeeded": self.registration_note().exists(), "files": self.files.file_name().and_then(|n| n.to_str()), "acts": ACTS })
    }

    fn answer(&mut self, call: &Value, result: std::result::Result<Value, Value>) {
        self.tell(match result {
            Ok(value) => json!({ "type": "result", "call": call, "ok": true, "value": value }),
            Err(error) => json!({ "type": "result", "call": call, "ok": false, "error": error }),
        });
    }

    fn line(&mut self, line: &str) -> Result<()> {
        let v: Value = serde_json::from_str(line).unwrap_or_default();
        let call = v["call"].clone();
        match v["type"].as_str().unwrap_or_default() {
            "ack" => self.inbox.taken(v["seq"].as_u64().unwrap_or_default()).map_err(disk)?,
            "resolve" => {
                let uris = strings(&v["handles"]);
                self.look_up(uris, Then::Resolve(call))?;
            }
            "send" => {
                let (guid, text) = (v["guid"].as_str().unwrap_or_default().to_uppercase(), v["text"].as_str().unwrap_or_default());
                let group = v["group"].as_str().map(str::to_owned);
                let found = group.as_ref().map(|g| self.conversations.get(g).filter(|c| c["direct"] == false).cloned().ok_or_else(unknown_conversation));
                let to = found.as_ref().map_or(strings(&v["to"]), |c| c.as_ref().map(|c| strings(&c["participants"])).unwrap_or_default());
                let files = self.outgoing(&v["attachments"]);
                if parse_uuid_bytes(&guid).is_err() || to.is_empty() && group.is_none() || files.as_ref().is_none_or(|f| f.is_empty() && text.is_empty()) {
                    self.answer(&call, Err(fail("invalid", "send needs guid, to or group, and text or attachments that are where it says")));
                } else if let Some(answer) = self.asked_before(&guid) {
                    self.answer(&call, answer);
                } else if let Some(Err(error)) = found {
                    self.answer(&call, Err(error));
                } else if found.as_ref().is_some_and(|c| c.as_ref().is_ok_and(|c| c["member"] == false)) {
                    self.answer(&call, Err(not_a_member()));
                } else if let Some(error) = v["replyTo"].as_str().and_then(|m| self.refused("reply", m, group.as_ref().or(to.first()).unwrap_or(&guid))) {
                    self.answer(&call, Err(error));
                } else {
                    let people = self.everyone(&to);
                    let mut msg = IMMessage::new_text(text, people.clone(), self.me.clone());
                    msg.id = guid.clone();
                    msg.reply_to_guid = v["replyTo"].as_str().map(str::to_uppercase);
                    match found {
                        Some(Ok(c)) => {
                            msg.group_id = c["group"].as_str().unwrap_or_default().into();
                            msg.group_name = c["name"].as_str().map(str::to_owned);
                        }
                        _ if v["new"] == true => {
                            // `new_text` has made an id. The next message to the same people belongs in this group.
                            self.store.set_group_id(&people, &msg.group_id);
                            msg.group_name = v["name"].as_str().map(str::to_owned);
                        }
                        _ => (msg.group_id, msg.group_name) = self.thread(&people),
                    }
                    let until = Instant::now() + LOOKUP_WAIT + CONFIRM_WAIT;
                    let sending = Sending {
                        call,
                        to,
                        people: people.clone(),
                        msg,
                        group,
                        change: None,
                        act: None,
                        files: files.unwrap_or_default(),
                        until,
                        again: false,
                        answered: false,
                    };
                    self.sending.insert(guid.clone(), sending);
                    self.look_up(people, Then::Send(guid))?;
                }
            }
            "outcome" => {
                let guid = v["guid"].as_str().unwrap_or_default().to_uppercase();
                let answer = match self.sent(&guid) {
                    Some(sent) => Ok(sent),
                    None if self.sending.contains_key(&guid) => Err(fail("in_progress", "this message is being sent")),
                    None => Err(fail("unknown_message", "the bridge has not sent a message with this guid")),
                };
                self.answer(&call, answer);
            }
            "receipts" => {
                let known = self.said_of(&v["guid"].as_str().unwrap_or_default().to_uppercase());
                self.answer(&call, known);
            }
            "read" | "typing" => self.hint(call, &v)?,
            "presence" => self.takes.push("typing"),
            "interactions" => {
                self.takes.extend(INTERACTIONS);
                self.tell_waiting(|k| INTERACTIONS.contains(&k));
            }
            asked @ ("attachments" | "conversations") => {
                let kind = if asked == "attachments" { "attachment" } else { "conversation" };
                if kind == "conversation" {
                    self.conversations.tell().map_err(disk)?;
                }
                self.takes.push(kind);
                self.tell_waiting(|k| k == kind);
            }
            "list" => {
                let limit = v["limit"].as_u64().unwrap_or(100).clamp(1, 200) as usize;
                let (items, next) = self.conversations.list(v["kind"].as_str(), v["participant"].as_str(), v["after"].as_str(), limit);
                self.answer(&call, Ok(json!({ "items": items, "next": next, "since": self.conversations.since })));
            }
            "conversation" => {
                let found = self.conversations.get(v["id"].as_str().unwrap_or_default()).cloned().ok_or_else(unknown_conversation);
                self.answer(&call, found);
            }
            "change" => self.change(call, &v)?,
            "act" => self.act(call, &v)?,
            "attachment" => {
                let found = self.attachment(&v["id"]).map(public).ok_or_else(unknown);
                self.answer(&call, found);
            }
            "fetch" => self.fetch(call, &v["id"], v["max"].as_u64().unwrap_or(u64::MAX)),
            "note" => {
                let noted = self.attachment(&v["id"]).map(|mut a| {
                    a["note"] = v["note"].clone();
                    a
                });
                if let Some(a) = &noted {
                    self.keep_attachment(a)?;
                    if v["release"] == true {
                        let _ = fs::remove_file(self.files.join(a["id"].as_str().unwrap_or_default()));
                    }
                }
                self.answer(&call, noted.map(public).ok_or_else(unknown));
            }
            "offer" => {
                let mut offered = self.attachment(&v["id"]);
                if let Some(a) = &mut offered {
                    let before =
                        self.inbox.ready.iter().filter(|(_, e)| e["kind"] == "attachment" && e["id"] == a["id"]).map(|(seq, _)| *seq).collect::<Vec<_>>();
                    a["offers"] = (a["offers"].as_u64().unwrap_or_default() + 1).into();
                    a["note"] = Value::Null;
                    self.keep_attachment(a)?;
                    self.offer(a)?;
                    for seq in before {
                        self.inbox.taken(seq).map_err(disk)?;
                    }
                }
                self.tell_fresh();
                self.answer(&call, offered.map(public).ok_or_else(unknown));
            }
            _ => self.answer(&call, Err(fail("invalid", "not a request of this protocol version"))),
        }
        Ok(())
    }

    /// What there is to answer without doing anything: it was asked for before, or cannot be done now.
    fn asked_before(&self, guid: &str) -> Option<std::result::Result<Value, Value>> {
        if self.sending.get(guid).is_some_and(|s| !s.answered) {
            return Some(Err(fail("in_progress", "this is being sent")));
        }
        // What happened then, never a second message.
        let now = self.connected && !STOP.load(Ordering::Relaxed);
        self.sent(guid).map(|sent| outcome(&sent)).or_else(|| (!now).then(|| Err(fail("not_connected", "the bridge is not connected to Apple"))))
    }

    // ── Conversations ────────────────────────────────────────────────────────────────────────────

    /// The account is the last of them, as imsg has it.
    fn everyone(&self, to: &[String]) -> Vec<String> {
        let mut people = to.to_vec();
        people.sort();
        people.dedup();
        people.retain(|p| *p != self.me);
        people.push(self.me.clone());
        people
    }

    /// The thread these people already have, with its name, or a new one.
    fn thread(&mut self, people: &[String]) -> (String, Option<String>) {
        let id = self.store.get_or_create_group_id(people);
        let known = self.conversations.get(&format!("group:{id}")).filter(|_| people.len() > 2);
        if known.is_some_and(|c| c["member"] == false || strings(&c["participants"]) != others(people, &uri(&self.me))) {
            // Others are in that group by now, so this is not a message to it.
            let id = random_uuid().1;
            self.store.set_group_id(people, &id);
            return (id, None);
        }
        (id, known.and_then(|c| c["name"].as_str()).map(str::to_owned))
    }

    /// Asks everyone, those who go and those who come, to change who is in a group.
    fn change(&mut self, call: Value, v: &Value) -> Result<()> {
        let (guid, id) = (v["guid"].as_str().unwrap_or_default().to_uppercase(), v["group"].as_str().unwrap_or_default().to_string());
        let (from, to) = (strings(&v["from"]), strings(&v["to"]));
        if parse_uuid_bytes(&guid).is_err() || to.is_empty() || from == to {
            self.answer(&call, Err(fail("invalid", "change needs guid, group, from and to")));
            return Ok(());
        }
        if let Some(answer) = self.asked_before(&guid) {
            self.answer(&call, answer);
            return Ok(());
        }
        let known = self.conversations.get(&id).filter(|c| c["direct"] == false).cloned();
        let refused = match &known {
            None => Some(unknown_conversation()),
            Some(c) if c["member"] == false => Some(not_a_member()),
            // Whoever gets both would keep only the one that comes last.
            Some(_) if self.sending.values().any(|s| s.change.is_some() && !s.answered && s.group.as_ref() == Some(&id)) => {
                Some(fail("busy", "another change of this group is on its way"))
            }
            Some(c) if strings(&c["participants"]) != from => Some(changed()),
            Some(_) => None,
        };
        let (Some(c), None) = (known, &refused) else {
            self.answer(&call, Err(refused.unwrap()));
            return Ok(());
        };
        let change = ParticipantChange {
            source_participants: self.everyone(&from),
            new_participants: self.everyone(&to),
            group_version: c["version"].as_u64().max(c["used"].as_u64()).unwrap_or_default() + 1,
            group_name: c["name"].as_str().map(str::to_owned),
            sender_guid: c["group"].as_str().map(str::to_owned),
        };
        let people = self.everyone(&[from, to.clone()].concat());
        let until = Instant::now() + LOOKUP_WAIT + CONFIRM_WAIT;
        let sending = Sending {
            call,
            to,
            people: people.clone(),
            msg: IMMessage::default(),
            group: Some(id),
            change: Some(change),
            act: None,
            files: vec![],
            until,
            again: false,
            answered: false,
        };
        self.sending.insert(guid.clone(), sending);
        self.look_up(people, Then::Send(guid))
    }

    // ── What is done to a message ────────────────────────────────────────────────────────────────

    /// Why this cannot be done to a message now, if so.
    fn refused(&self, what: &str, message: &str, conversation: &str) -> Option<Value> {
        refusal(self.messages.get(message).as_ref(), conversation, what, now_ms())
    }

    /// A reaction, an edit, or taking a message back: it goes to everyone in the conversation, and imsg gives it an id.
    fn act(&mut self, call: Value, v: &Value) -> Result<()> {
        let text = |field: &str| v[field].as_str().unwrap_or_default().to_string();
        let (guid, id, message) = (text("guid").to_uppercase(), text("conversation"), text("message").to_uppercase());
        let act = Act { what: text("do"), message, text: text("text"), reaction: reaction(v) };
        let whole = match act.what.as_str() {
            "react" => act.reaction.is_some(),
            "edit" => !act.text.is_empty(),
            what => what == "unsend",
        };
        if parse_uuid_bytes(&guid).is_err() || !whole {
            self.answer(&call, Err(fail("invalid", "act needs guid, conversation, message, and do with what that takes")));
            return Ok(());
        }
        if let Some(answer) = self.asked_before(&guid) {
            self.answer(&call, answer);
            return Ok(());
        }
        let known = self.conversations.get(&id).cloned();
        let refused = match &known {
            None => Some(unknown_conversation()),
            Some(c) if c["member"] == false => Some(not_a_member()),
            // Nothing says which of two would come last.
            Some(_) if self.sending.values().any(|s| !s.answered && s.act.as_ref().is_some_and(|a| a.message == act.message)) => {
                Some(fail("busy", "something else is being done to this message"))
            }
            Some(_) => self.refused(&act.what, &act.message, &id),
        };
        let (Some(c), None) = (known, &refused) else {
            self.answer(&call, Err(refused.unwrap()));
            return Ok(());
        };
        let to = strings(&c["participants"]);
        let people = self.everyone(&to);
        let group = (c["direct"] == false).then_some(id);
        let msg = IMMessage {
            participants: people.clone(),
            group_id: c["group"].as_str().unwrap_or_default().into(),
            group_name: c["name"].as_str().map(str::to_owned),
            ..Default::default()
        };
        let until = Instant::now() + LOOKUP_WAIT + CONFIRM_WAIT;
        let sending =
            Sending { call, to, people: people.clone(), msg, group, change: None, act: Some(act), files: vec![], until, again: false, answered: false };
        self.sending.insert(guid.clone(), sending);
        self.look_up(people, Then::Send(guid))
    }

    // ── What passes: that a message was read, and that someone types ─────────────────────────────

    /// Tells the sender of one message that it was read, or everyone in a conversation that the account types or stops.
    /// Both only ever because a client asked for it. Nothing is kept to be said later, or again.
    fn hint(&mut self, call: Value, v: &Value) -> Result<()> {
        let (id, message) = (v["conversation"].as_str().unwrap_or_default().to_string(), v["message"].as_str().unwrap_or_default().to_uppercase());
        let read = v["type"] == "read";
        let known = self.conversations.get(&id).cloned();
        let sender = self.messages.get(&message).and_then(|m| m["sender"].as_str().map(str::to_owned)).unwrap_or_default();
        let refused = match &known {
            None => Some(unknown_conversation()),
            Some(c) if c["member"] == false => Some(not_a_member()),
            Some(_) if !read => (!v["typing"].is_boolean()).then(|| fail("invalid", "typing needs conversation and whether the account types")),
            Some(_) => self
                .refused("read", &message, &id)
                .or_else(|| (uri(&sender) == uri(&self.me)).then(|| fail("own_message", "the account sent this message itself"))),
        };
        let (Some(c), None) = (known, &refused) else {
            self.answer(&call, Err(refused.unwrap()));
            return Ok(());
        };
        if read {
            // Its sender and the account's other devices, as imsg's own command does it.
            return self.look_up(vec![sender, self.me.clone()], Then::Hint(call, Hint::Read(message)));
        }
        let to = strings(&c["participants"]);
        let payload = TypingPayload {
            is_typing: v["typing"] == true,
            participants: self.everyone(&to),
            group_id: c["group"].as_str().filter(|_| c["direct"] == false).map(str::to_owned),
            guid: None,
        };
        let n = self.typing.entry(id.clone()).or_default();
        *n += 1;
        let hint = Hint::Typing(payload, id, *n);
        self.look_up(to, Then::Hint(call, hint))
    }

    fn send_hint(&mut self, call: Value, hint: Hint, people: Vec<String>, targets: Vec<DeviceTarget>) -> Result<()> {
        let me = uri(&self.me);
        let without: Vec<&String> = people.iter().filter(|who| uri(who) != me && !targets.iter().any(|t| t.participant == **who)).collect();
        let late = matches!(&hint, Hint::Typing(_, id, n) if self.typing[id] > *n);
        let (Some(m), true, false, false) = (&mut self.m, self.connected, late, targets.is_empty() || !without.is_empty()) else {
            let error = match (self.connected, late) {
                (false, _) => fail("not_connected", "the connection to Apple was lost"),
                (_, true) => fail("superseded", "the account was said to type, or to stop, once more meanwhile"),
                _ => json!({ "code": "not_reachable", "message": "not everyone can receive iMessage", "handles": without }),
            };
            self.answer(&call, Err(error));
            return Ok(());
        };
        let written = match &hint {
            Hint::Read(guid) => m.send_receipt_with_self_sync(102, guid, &targets).map(|()| None),
            Hint::Typing(payload, ..) => m.send_typing(payload, &targets).map(Some),
        };
        self.save_sessions()?;
        match written {
            Ok(Some(guid)) => self.typed.push(Typed { guid, call, people, until: Instant::now() + TYPING_WAIT }),
            Ok(None) => {
                // An answer of Apple would name the message, as one to "delivered" does: nobody could tell which it is to.
                let Hint::Read(guid) = &hint else { unreachable!() };
                self.note_receipt(guid, &me, "read", json!({ "at": null, "heard": now_ms(), "here": true }));
                self.remember()?;
                self.answer(&call, Ok(json!({ "state": "dispatched", "at": now_ms() })));
            }
            Err(e @ (IMessageError::Io(_) | IMessageError::Network(_))) => {
                self.answer(&call, Err(fail("unconfirmed", "the connection to Apple broke while this was written to it")));
                return Err(e);
            }
            Err(e) => self.answer(&call, Err(fail("not_sent", &e.to_string()))),
        }
        Ok(())
    }

    /// Apple has taken it, or refused it, or not said.
    fn told_typing(&mut self, t: Typed, status: Option<i64>) -> Result<()> {
        let answer = match status {
            None => Ok(json!({ "state": "dispatched", "at": now_ms() })),
            Some(0) => Ok(json!({ "state": "accepted", "at": now_ms() })),
            Some(status) => {
                // Not again by itself. Whoever asks again gets the keys looked up again.
                let stale: Vec<Vec<u8>> = self.peers.values().filter(|p| t.people.contains(&p.participant)).map(|p| p.push_token.clone()).collect();
                self.forget(&stale)?;
                Err(json!({ "code": "rejected", "message": "Apple refused it", "status": status }))
            }
        };
        self.answer(&t.call, answer);
        Ok(())
    }

    /// Notes what `by` says of a message, to be written down by `remember`. Whether it is new: a person with several
    /// devices says the same from each.
    fn note_receipt(&mut self, guid: &str, by: &str, what: &str, how: Value) -> bool {
        let mut known = self.receipts.get(guid).unwrap_or_else(|| json!({ "guid": guid, "by": {} }));
        let new = known["by"][by][what].is_null();
        if new {
            known["by"][by][what] = how;
            self.noted = Some(known);
        }
        new
    }

    /// Where a message was said, or what was done to one.
    fn conversation_of(&self, guid: &str) -> Option<&Value> {
        let about = self.sent(guid).and_then(|s| s["act"]["message"].as_str().map(str::to_owned));
        let m = self.messages.get(about.as_deref().unwrap_or(guid))?;
        self.conversations.get(m["conversation"].as_str()?)
    }

    /// All that is known of what became of a message: whom it went to, whether Apple took it, and what people's devices
    /// have said of it. What nothing was heard of is not in here.
    fn said_of(&self, guid: &str) -> std::result::Result<Value, Value> {
        let guid = &self.asked_as(guid.into());
        let sending = |s: &Sending| json!({ "to": s.to, "group": s.msg.group_id, "name": s.msg.group_name, "direct": s.to.len() < 2 && s.group.is_none(), "state": "sending" });
        let sent = self.sent(guid).or_else(|| self.sending.get(guid).map(sending));
        let message = self.messages.get(guid);
        if sent.is_none() && message.is_none() {
            return Err(fail("unknown_message", "nothing is known of this message here"));
        }
        let by = self.receipts.get(guid).map(|r| r["by"].clone()).unwrap_or(json!({}));
        Ok(json!({ "sent": sent, "sender": message.map(|m| m["sender"].clone()), "conversation": self.conversation_of(guid), "by": by }))
    }

    /// Someone types, or has stopped. Told to a client that asked for it, if one is there now, and to nobody later.
    fn someone_types(&mut self, outer: &Dictionary, plain: &[u8], guid: &str, sender: &str) {
        let Ok(t) = parse_typing(plain) else { return };
        let (me, by, from) = (uri(&self.me), uri(sender), sender.to_string());
        let others = others(t.participants.iter().chain([&from]), &me);
        let group = t.group_id.filter(|g| !g.is_empty()).map(|g| format!("group:{g}"));
        let known = group.as_ref().and_then(|g| self.conversations.get(g)).or_else(|| self.conversations.get(others.first().filter(|_| others.len() == 1)?));
        let conversation = match (known, group) {
            // As with a reaction: only who is in a conversation can be typing in it.
            (Some(c), _) if c["member"] == false || !strings(&c["participants"]).contains(&by) => return,
            (Some(c), _) => c.clone(),
            // Nothing was said in it yet. That someone types does not make it one that is known.
            (None, _) if others.len() == 1 => json!({ "id": others[0], "direct": true, "participants": others }),
            (None, Some(group)) => json!({ "id": group, "direct": false, "participants": others }),
            (None, None) => return,
        };
        if by != me && self.takes.contains(&"typing") {
            self.tell(json!({ "type": "typing", "guid": guid, "conversation": conversation, "sender": sender, "typing": t.is_typing, "at": sent_at(outer) }));
        }
    }

    /// Whoever takes a message back takes it out of what waits here too, with its attachments and their keys.
    fn withdraw(&mut self, m: &Value) -> Result<()> {
        let taken = taken_back(m);
        for (seq, mut event) in self.inbox.ready.clone() {
            let its = match event["kind"].as_str() {
                Some("message") => event["guid"] == m["guid"],
                Some("edit") => event["message"] == m["guid"],
                _ => false,
            };
            if its && redact(&mut event, m) {
                self.inbox.decoded(seq, event.clone()).map_err(disk)?;
                // Whoever has it already, and has not said so, gets it again without.
                if self.takes.contains(&"unsend") {
                    self.tell(json!({ "type": "event", "seq": seq, "event": event }));
                }
            }
        }
        for id in strings(&m["parts"]).iter().filter(|id| taken.as_ref().is_none_or(|t| t.contains(&id.as_str()))) {
            if self.attachment(&json!(id)).is_some() {
                let offers: Vec<u64> = self.inbox.ready.iter().filter(|(_, e)| e["kind"] == "attachment" && e["id"] == *id).map(|(seq, _)| *seq).collect();
                for seq in offers {
                    self.inbox.taken(seq).map_err(disk)?;
                }
                fs::remove_file(self.own.join("attachments").join(format!("{id}.json"))).map_err(disk)?;
                let _ = fs::remove_file(self.files.join(id));
            }
        }
        Ok(())
    }

    /// Follows what was said of a conversation. The first event is returned if it is the notification's own; the others
    /// go into the inbox here, under a key made of `key`, so that a restart in between makes them once. The conversation
    /// is written down after that, by `remember`.
    fn follow(&mut self, key: &str, source: &str, said: Said, own: bool) -> Result<Option<Value>> {
        let (now, news) = self.conversations.after(&said, &uri(&self.me));
        let mut first = None;
        for mut event in news.into_iter().filter(|_| self.conversations.told) {
            event["kind"] = "conversation".into();
            event["conversation"] = now.clone();
            (event["source"], event["by"], event["at"]) = (source.into(), said.by.clone().into(), said.at.into());
            if own && first.is_none() {
                first = Some(event);
                continue;
            }
            event["key"] = format!("{key}:{}:{}", event["what"].as_str().unwrap_or_default(), event["handle"].as_str().unwrap_or_default()).into();
            self.fresh.extend(self.inbox.add(event).map_err(disk)?);
        }
        self.heard = Some(now);
        Ok(first)
    }

    fn remember(&mut self) -> Result<()> {
        self.noted.take().map_or(Ok(()), |r| self.receipts.put(&r)).map_err(disk)?;
        self.heard.take().map_or(Ok(()), |c| self.conversations.put(c).map_err(disk))
    }

    // ── Attachments ──────────────────────────────────────────────────────────────────────────────

    /// The files a client has put down to be sent, if all of them are what it says.
    fn outgoing(&self, described: &Value) -> Option<Vec<Outgoing>> {
        let Some(described) = described.as_array() else { return described.is_null().then(Vec::new) };
        let one = |d: &Value| {
            let path = self.files.join(file_name(&d["file"])?);
            let (size, found) = (d["size"].as_u64()?, fs::symlink_metadata(&path).ok()?);
            let name = d["name"].as_str().filter(|n| !n.is_empty() && !n.contains(char::is_control))?.to_string();
            (found.is_file() && found.len() == size && size > 0).then_some(Outgoing {
                path,
                name,
                size,
                mime: d["mimeType"].as_str().map(str::to_owned),
                sha256: d["sha256"].as_str()?.to_string(),
            })
        };
        described.iter().map(one).collect()
    }

    fn attachment(&self, id: &Value) -> Option<Value> {
        serde_json::from_slice(&fs::read(self.own.join("attachments").join(format!("{}.json", file_name(id)?))).ok()?).ok()
    }

    fn keep_attachment(&self, a: &Value) -> Result<()> {
        write_private(&self.own.join("attachments").join(format!("{}.json", a["id"].as_str().unwrap_or_default())), a.to_string().as_bytes()).map_err(disk)
    }

    /// Puts it into the inbox, where it stays, like a message, until the client has taken it.
    fn offer(&mut self, a: &Value) -> Result<()> {
        let mut event = public(a.clone());
        // That changes; `attachment` answers with what it is now.
        event.as_object_mut().map(|e| e.remove("note"));
        event["kind"] = "attachment".into();
        event["key"] = format!("attachment:{}:{}", a["id"].as_str().unwrap_or_default(), a["offers"]).into();
        self.fresh.extend(self.inbox.add(event).map_err(disk)?);
        Ok(())
    }

    /// What waits in the inbox, for a client that has just come or asked.
    fn tell_waiting(&mut self, wanted: impl Fn(&str) -> bool) {
        for (seq, event) in self.inbox.ready.clone() {
            if wanted(event["kind"].as_str().unwrap_or_default()) {
                self.offer_event(seq, event);
            }
        }
    }

    fn tell_fresh(&mut self) {
        for seq in std::mem::take(&mut self.fresh) {
            if let Some(event) = self.inbox.ready.get(&seq).filter(|e| self.takes.iter().any(|kind| e["kind"] == *kind)).cloned() {
                self.tell(json!({ "type": "event", "seq": seq, "event": event }));
            }
        }
    }

    /// Writes down where the attachments of a message are and how to open them, before the message itself is let go of.
    /// Named after the notification, so that no later message can take the place of this one's.
    fn arrived(&mut self, d: &Dictionary, m: &IMMessage, direct: bool) -> Result<Vec<Value>> {
        let mut told = vec![];
        for (i, a) in m.attachments.iter().take(MAX_ATTACHMENTS).enumerate() {
            let id = seal::hex(&Sha256::digest(format!("{}:{i}", key(d)))[..16]);
            let kept = match self.attachment(&json!(id)) {
                Some(kept) => kept,
                None => {
                    let kept = json!({
                        "id": id, "guid": m.id, "sender": m.sender, "participants": m.participants, "group": (!m.group_id.is_empty()).then_some(&m.group_id), "groupName": m.group_name,
                        "direct": direct, "at": sent_at(d), "name": a.name, "mimeType": a.mime_type, "size": (a.file_size > 0).then_some(a.file_size), "uti": a.uti_type, "width": a.width, "height": a.height,
                        "voice": m.is_audio_message, "sticker": a.sticker.is_some(), "note": null, "offers": 1, "sealed": transfer::sealed(a),
                    });
                    self.keep_attachment(&kept)?;
                    kept
                }
            };
            self.offer(&kept)?;
            told.push(json!({ "id": id, "name": a.name, "mimeType": a.mime_type, "size": (a.file_size > 0).then_some(a.file_size) }));
        }
        Ok(told)
    }

    /// Brings the content of an attachment into the shared directory, and answers when it is there.
    fn fetch(&mut self, call: Value, id: &Value, max: u64) {
        let Some(a) = self.attachment(id) else { return self.answer(&call, Err(unknown())) };
        let id = a["id"].as_str().unwrap_or_default().to_string();
        let file = self.files.join(&id);
        if let (Some(_), Some(size)) = (a["sha256"].as_str(), fs::metadata(&file).ok().map(|m| m.len())) {
            return self.answer(&call, Ok(json!({ "file": id, "size": size, "sha256": a["sha256"] })));
        }
        if let Some(waiting) = self.fetching.get_mut(&id) {
            return waiting.push(call);
        }
        if !self.connected || STOP.load(Ordering::Relaxed) {
            return self.answer(&call, Err(fail("not_connected", "the bridge is not connected to Apple")));
        }
        self.fetching.insert(id.clone(), vec![call]);
        self.jobs.push_back(Box::new(move |store, ask| In::Downloaded(id, store.download(&a["sealed"], max, &file, ask))));
        self.start_jobs();
    }

    fn start_jobs(&mut self) {
        while self.running < TRANSFERS {
            let Some(job) = self.jobs.pop_front() else { return };
            self.running += 1;
            let (store, tx) = (self.transfers.clone(), self.tx.clone());
            std::thread::spawn(move || {
                let ask = |request: Dictionary| {
                    let (answer, answered) = channel();
                    let lost = || Fault("not_connected", "the connection to Apple was lost".into());
                    tx.send(In::Ask(request, answer)).map_err(|_| lost())?;
                    answered.recv().map_err(|_| lost())?
                };
                let _ = tx.send(job(&store, &ask));
            });
        }
    }

    /// Asks Apple on behalf of a transfer. The answer names the question, and arrives like any other notification.
    fn ask(&mut self, mut request: Dictionary, answer: Sender<Answer>) -> Result<()> {
        // Without a connection the sender of the answer is dropped, which says so.
        let Some(m) = self.m.as_mut().filter(|_| self.connected) else { return Ok(()) };
        let id = i64::from(u32::from_be_bytes(random_uuid().0[..4].try_into().unwrap()) >> 1);
        request.insert("i".into(), P::Integer(id.into()));
        let mut body = Vec::new();
        plist::to_writer_binary(&mut body, &P::Dictionary(request)).map_err(|e| IMessageError::Plist(e.to_string()))?;
        self.asks.insert(id, (Instant::now() + LOOKUP_WAIT, answer));
        let n = m.courier.next_msg_id();
        m.courier.send_message(TOPIC_MADRID, &body, n)
    }

    fn uploaded(&mut self, guid: String, result: std::result::Result<Vec<AttachmentXml>, Fault>) -> Result<()> {
        let Some(s) = self.sending.get_mut(&guid) else { return Ok(()) };
        match result {
            Ok(attachments) => {
                s.msg.xml = Some(render_attachment_xml(&attachments, Some(&s.msg.text)));
                s.msg.attachments = attachments;
                s.until = Instant::now() + LOOKUP_WAIT + CONFIRM_WAIT;
                // That took a while: who has which device is asked again.
                let people = s.people.clone();
                self.look_up(people, Then::Send(guid))
            }
            Err(Fault(code, why)) => {
                eprintln!("an upload failed ({code}): {why}");
                let code = if code == "stopping" { "not_connected" } else { "upload_failed" };
                self.give_up(&guid, fail(code, &why));
                Ok(())
            }
        }
    }

    fn downloaded(&mut self, id: String, result: std::result::Result<(u64, String), Fault>) -> Result<()> {
        let answer = match result {
            Ok((size, sha256)) => match self.attachment(&json!(id)) {
                Some(mut a) => {
                    a["sha256"] = sha256.clone().into();
                    self.keep_attachment(&a)?;
                    Ok(json!({ "file": id, "size": size, "sha256": sha256 }))
                }
                None => {
                    // Taken back while it was on its way.
                    let _ = fs::remove_file(self.files.join(&id));
                    Err(unknown())
                }
            },
            Err(Fault(code, why)) => {
                eprintln!("a download failed ({code}): {why}");
                Err(fail(code, &why))
            }
        };
        for call in self.fetching.remove(&id).into_iter().flatten() {
            self.answer(&call, answer.clone());
        }
        Ok(())
    }

    // ── Sending ──────────────────────────────────────────────────────────────────────────────────

    fn sent_file(&self, guid: &str) -> Option<PathBuf> {
        parse_uuid_bytes(guid).ok().map(|b| self.own.join("sent").join(format!("{}.json", uuid_string(&b).to_uppercase())))
    }

    fn sent(&self, guid: &str) -> Option<Value> {
        serde_json::from_slice(&fs::read(self.sent_file(guid)?).ok()?).ok()
    }

    /// Records what became of a message, and tells whoever asked for it. Once accepted, it stays accepted.
    fn settle(&mut self, guid: &str, state: &str, status: Option<i64>) -> Result<()> {
        let was = self.sent(guid);
        if let (Some(mut was), Some(file)) = (was, self.sent_file(guid)) {
            if was["state"] != "accepted" && was["state"] != state {
                if state == "accepted" {
                    self.agreed(guid, &was)?;
                }
                was["state"] = state.into();
                was["status"] = status.into();
                write_private(&file, was.to_string().as_bytes()).map_err(disk)?;
            }
            if let Some(s) = self.sending.get_mut(guid).filter(|s| !s.answered) {
                (s.answered, s.until) = (true, Instant::now() + LINGER);
                let call = s.call.clone();
                self.answer(&call, outcome(&was));
            }
            self.tell_fresh();
        }
        Ok(())
    }

    /// Apple took it: from now on the conversation is as it says.
    fn agreed(&mut self, guid: &str, sent: &Value) -> Result<()> {
        if let Some(message) = sent["act"]["message"].as_str() {
            let Some(mut m) = self.messages.get(message) else { return Ok(()) };
            match sent["act"]["do"].as_str() {
                Some("edit") => note_edit(&mut m, guid),
                Some("unsend") => (m["unsent"], m["unsentAt"]) = (json!([0]), sent["at"].clone()),
                _ => {}
            }
            return self.messages.put(&m).map_err(disk);
        }
        let to = others(&strings(&sent["to"]), &uri(&self.me));
        let direct = sent["direct"].as_bool().unwrap_or(to.len() < 2);
        let group = sent["group"].as_str().map(str::to_owned);
        let id = if direct { to.first().unwrap_or(&self.me).clone() } else { format!("group:{}", group.as_deref().unwrap_or_default()) };
        let said = Said {
            // Only a change says who is in a group that is known. A message went to whoever was in it then.
            name: sent["name"].as_str().filter(|_| self.conversations.get(&id).is_none()).map(str::to_owned),
            members: sent["version"].is_u64(),
            member: None,
            photo: None,
            version: sent["version"].as_u64().unwrap_or_default(),
            by: uri(&self.me),
            at: sent["at"].as_u64().unwrap_or_default(),
            message: sent["version"].is_null(),
            others: to,
            id,
            direct,
            group,
        };
        if said.message && self.messages.get(guid).is_none_or(|m| m["own"] != true) {
            // Only what this bridge has sent itself is ever its own to change.
            let m = json!({ "guid": guid, "own": true, "sender": self.me, "conversation": said.id, "at": sent["at"], "parts": sent["parts"] });
            self.messages.put(&m).map_err(disk)?;
        }
        self.follow(&format!("request:{guid}"), "request", said, false)?;
        self.remember()
    }

    fn give_up(&mut self, guid: &str, error: Value) {
        if let Some(s) = self.sending.remove(guid) {
            self.answer(&s.call, Err(error));
        }
    }

    fn dispatch(&mut self, guid: &str, targets: Vec<DeviceTarget>) -> Result<()> {
        let own = self.push.token.clone();
        let Some(s) = self.sending.get(guid) else { return Ok(()) };
        if let Some(c) = s.group.as_ref().filter(|_| !s.again).and_then(|g| self.conversations.get(g)) {
            // Whoever left or came since it was asked for: a lookup takes a moment, and an upload many.
            let (now, member) = (strings(&c["participants"]), c["member"] != false);
            let before = s.change.as_ref().map_or(others(&s.people, &uri(&self.me)), |c| others(&c.source_participants, &uri(&self.me)));
            if !member || now != before && s.change.is_some() {
                self.give_up(guid, if member { changed() } else { not_a_member() });
                return Ok(());
            }
            if now != before {
                let people = self.everyone(&now);
                let s = self.sending.get_mut(guid).unwrap();
                (s.to, s.people, s.msg.participants) = (now, people.clone(), people.clone());
                return self.look_up(people, Then::Send(guid.into()));
            }
        }
        if let Some(error) = self.sending.get(guid).filter(|s| !s.again).and_then(|s| {
            // Asked again: a lookup takes a moment, and an upload many.
            let (what, message) = s.act.as_ref().map(|a| (a.what.as_str(), &a.message)).or(s.msg.reply_to_guid.as_ref().map(|m| ("reply", m)))?;
            self.refused(what, message, s.group.as_ref().or(s.to.first())?)
        }) {
            self.give_up(guid, error);
            return Ok(());
        }
        let Some(s) = self.sending.get_mut(guid) else { return Ok(()) };
        let without: Vec<&String> = s.to.iter().filter(|to| !targets.iter().any(|t| t.participant == **to && t.push_token != own)).collect();
        if !without.is_empty() && !s.again {
            let error = json!({ "code": "not_reachable", "message": "not every recipient can receive iMessage", "handles": without });
            self.give_up(guid, error);
            return Ok(());
        }
        if let (Some((Reaction::Emoji(_), _)), false) = (s.act.as_ref().and_then(|a| a.reaction.as_ref()), s.again) {
            // Other devices would get a sentence about it, or nothing.
            let shows = |who: &String| targets.iter().any(|t| t.participant == *who && t.push_token != own && t.capabilities.supports_emoji_tapbacks);
            let without: Vec<&String> = s.to.iter().filter(|to| !shows(to)).collect();
            if !without.is_empty() {
                let error =
                    json!({ "code": "unsupported_reaction", "message": "not everyone has a device that shows any emoji as a reaction", "handles": without });
                self.give_up(guid, error);
                return Ok(());
            }
        }
        if !s.files.is_empty() {
            // Everyone can be reached: now the content, and then the message.
            s.until = Instant::now() + UPLOAD_WAIT;
            let (guid, files) = (guid.to_string(), std::mem::take(&mut s.files));
            self.jobs.push_back(Box::new(move |store, ask| {
                let uploaded = files.iter().map(|f| store.upload(f, ask)).collect();
                // The client may no longer wait for an answer, so it is not left to it.
                files.iter().for_each(|f| drop(fs::remove_file(&f.path)));
                In::Uploaded(guid, uploaded)
            }));
            self.start_jobs();
            return Ok(());
        }
        let (Some(m), true) = (&mut self.m, self.connected) else {
            return self.looked_up(Then::Send(guid.into()), Err(fail("not_connected", "the connection to Apple was lost before the message was sent")));
        };
        s.until = Instant::now() + CONFIRM_WAIT;
        let (msg, change, act, again) = (s.msg.clone(), s.change.clone(), s.act.clone(), s.again);
        let note = match &change {
            None => {
                let mut note = json!({ "guid": guid, "to": s.to, "group": msg.group_id, "direct": s.to.len() < 2 && s.group.is_none(), "name": msg.group_name, "at": now_ms(), "state": "unconfirmed" });
                match &act {
                    None => note["parts"] = json!(messages::parts(msg.xml.as_deref(), &[])),
                    Some(a) => note["act"] = json!({ "do": a.what, "message": a.message }),
                }
                note
            }
            Some(c) => {
                json!({ "guid": guid, "to": s.to, "group": c.sender_guid, "direct": false, "name": c.group_name, "version": c.group_version, "at": now_ms(), "state": "unconfirmed" })
            }
        };
        if let Some(mut c) = change.as_ref().and(s.group.as_ref()).and_then(|g| self.conversations.get(g)).cloned() {
            // Counted before it goes out: whatever becomes of it, the next one counts further.
            c["used"] = note["version"].clone();
            self.conversations.put(c).map_err(disk)?;
        }
        let file = self.own.join("sent").join(format!("{guid}.json"));
        // Recorded before it goes out, so that no restart can send it twice.
        if !again {
            write_private(&file, note.to_string().as_bytes()).map_err(disk)?;
        }
        let written = match (&change, &act) {
            (Some(c), _) => m.change_group(c, &targets).map(Some),
            (_, Some(a)) => a.send(m, &msg, &targets).map(Some),
            _ => m.send_message_to_devices(&msg, &targets).map(|_| None),
        };
        self.save_sessions()?;
        match written {
            // Sealing failed, and that comes before anything is written to the connection.
            Err(e) if !again && !matches!(e, IMessageError::Io(_) | IMessageError::Network(_)) => {
                fs::remove_file(file).map_err(disk)?;
                self.give_up(guid, fail("not_sent", &e.to_string()));
                Ok(())
            }
            // imsg gives these an id of its own, and Apple's answer names that one.
            Ok(Some(its)) => write_private(&self.own.join("sent").join(format!("{its}.json")), json!({ "of": guid }).to_string().as_bytes()).map_err(disk),
            other => other.map(drop),
        }
    }

    // ── Lookups ──────────────────────────────────────────────────────────────────────────────────

    /// Asks Apple for the devices of `uris`. The answer arrives like any other notification.
    fn look_up(&mut self, uris: Vec<String>, then: Then) -> Result<()> {
        let Some(m) = self.m.as_mut().filter(|_| self.connected) else {
            self.looked_up(then, Err(fail("not_connected", "the bridge is not connected to Apple")))?;
            return Ok(());
        };
        let mut xml = Vec::new();
        let asked = P::Dictionary([("uris".to_string(), P::Array(uris.iter().cloned().map(P::String).collect()))].into_iter().collect());
        plist::to_writer_xml(&mut xml, &asked).map_err(|e| IMessageError::Plist(e.to_string()))?;
        let body = gzip_compress(&xml)?;

        // Chapter 9 of imsg's documentation: length-prefixed parts, signed with the registered key.
        let (id, _) = random_uuid();
        let mut nonce = vec![1u8];
        nonce.extend(now_ms().to_be_bytes());
        nonce.extend(&random_uuid().0[..8]);
        let token = m.courier.token().to_vec();
        let mut signed = nonce.clone();
        for part in [b"id-query".as_slice(), b"", &body, &token] {
            signed.extend((part.len() as u32).to_be_bytes());
            signed.extend(part);
        }
        let mut signature = vec![1, 1];
        signature.extend(self.ids_key.sign_pkcs1_sha1(&signed));
        let agent = imsg::ids::device_ua();
        let headers = [
            ("x-id-sig", b64(&signature)),
            ("x-id-nonce", b64(&nonce)),
            ("x-id-cert", b64(&self.ids_cert)),
            ("x-id-self-uri", self.me.clone()),
            ("x-push-token", b64(&token)),
            ("x-protocol-version", "1640".into()),
            ("user-agent", format!("com.apple.madrid-lookup {agent}")),
            ("x-required-for-message", "true".into()),
            ("x-result-expected", "true".into()),
            ("Content-Encoding", "gzip".into()),
        ];
        let request = write_bplist(&BValue::Dict(vec![
            ("U".into(), BValue::data(&id)),
            ("b".into(), BValue::data(&body)),
            ("c".into(), BValue::UInt(96)),
            ("cT".into(), BValue::str("application/x-apple-plist")),
            ("h".into(), BValue::Dict(headers.iter().map(|(k, v)| (k.to_string(), BValue::str(v))).collect())),
            ("u".into(), BValue::str(DEFAULT_ID_QUERY_URL)),
            ("v".into(), BValue::UInt(2)),
        ]));
        let n = m.courier.next_msg_id();
        self.lookups.insert(id.to_vec(), Lookup { uris, until: Instant::now() + LOOKUP_WAIT, then });
        m.courier.send_message(TOPIC_MADRID, &request, n)
    }

    fn looked_up(&mut self, then: Then, found: std::result::Result<(Vec<String>, Vec<DeviceTarget>), Value>) -> Result<()> {
        for t in found.iter().flat_map(|f| &f.1) {
            self.peers.insert(t.push_token.clone(), t.clone());
        }
        match (then, found) {
            (Then::Resolve(call), Ok((uris, targets))) => {
                let own = &self.push.token;
                let devices = |u: &str| targets.iter().filter(|t| t.participant == u && t.push_token != *own).count();
                let value = uris.iter().map(|u| json!({ "handle": u, "devices": devices(u) })).collect();
                self.answer(&call, Ok(value));
            }
            (Then::Resolve(call) | Then::Hint(call, _), Err(error)) => self.answer(&call, Err(error)),
            (Then::Hint(call, hint), Ok((uris, targets))) => self.send_hint(call, hint, uris, targets)?,
            (Then::Send(guid), Ok((_, targets))) => self.dispatch(&guid, targets)?,
            (Then::Send(guid), Err(error)) => match self.sent(&guid) {
                Some(_) => self.settle(&guid, "unconfirmed", None)?,
                None => self.give_up(&guid, error),
            },
            (Then::Sender(uri), _) => {
                let asked = self.asked.entry(uri).or_default();
                asked.running = false;
                asked.next = LOOKUP_AGAIN.get(asked.times).map(|s| Instant::now() + Duration::from_secs(*s));
                asked.times += 1;
            }
        }
        Ok(())
    }

    // ── Apple's side ─────────────────────────────────────────────────────────────────────────────

    /// One packet from Apple. An error here means the connection is of no more use.
    fn receive(&mut self, wait: Duration) -> Result<bool> {
        let courier = &mut self.m.as_mut().unwrap().courier;
        let Some(packet) = courier.read_packet_timeout(wait)? else { return Ok(false) };
        if packet.command == CMD_KEEPALIVE {
            courier.send_packet(CMD_KEEPALIVE_ACK, &[])?;
        }
        if let Some((_, status)) = packet.as_ack().filter(|a| a.1 != 0) {
            return Err(IMessageError::Apns(format!("Apple refused a packet with status {status}")));
        }
        let Some(n) = packet.as_notification() else { return Ok(true) };
        let mut raw = n.topic_hash.clone();
        raw.extend(&n.payload);
        if raw.len() < 20 {
            courier.send_ack(&n.message_id, 0)?;
            return Ok(true);
        }
        let d = outer(&raw);
        let command = d.as_ref().and_then(|d| d.get("c")).and_then(P::as_signed_integer);
        let mut answered = None;
        let asked = d.as_ref().and_then(|d| d.get("i")).and_then(P::as_signed_integer).filter(|_| matches!(command, Some(150 | 151 | 255)));
        if let Some((_, answer)) = asked.and_then(|i| self.asks.remove(&i)) {
            let d = d.clone().unwrap_or_default();
            let status = d.get("s").and_then(P::as_signed_integer).unwrap_or(0);
            let refused = command == Some(255) || status != 0;
            let _ = answer.send(if refused { Err(Fault("refused", format!("Apple refused the transfer with status {status}"))) } else { Ok(d) });
        } else if let (Some(97), Some(d)) = (command, &d) {
            answered = data(d, "U").and_then(|u| self.lookups.remove(u)).map(|l| (l, d.clone()));
        } else if !matches!(command, Some(96 | 150 | 151)) && (command == Some(255) || !d.as_ref().is_some_and(|d| self.has(&key(d)))) {
            // Written down first. If that fails, Apple keeps it.
            self.inbox.put(raw).map_err(disk)?;
        }
        self.m.as_mut().unwrap().courier.send_ack(&n.message_id, 0)?;
        if let Some((lookup, d)) = answered {
            let body = data(&d, "b").unwrap_or_default();
            let targets = if body.starts_with(&[0x1f, 0x8b]) { gzip_decompress(body) } else { Ok(body.to_vec()) }.and_then(|b| parse_id_query_response(&b));
            let found = targets.map(|t| (lookup.uris, t)).map_err(|e| fail("lookup_failed", &e.to_string()));
            self.looked_up(lookup.then, found)?;
        }
        Ok(true)
    }

    /// Whether this is a repeat of what is here or was taken. (Apple repeats what it has no acknowledgment for.)
    fn has(&self, k: &str) -> bool {
        self.inbox.has(k) || self.inbox.raw.values().any(|r| outer(r).is_some_and(|d| key(&d) == k))
    }

    /// Finds out what the notifications in the inbox say.
    fn read_inbox(&mut self) -> Result<()> {
        if self.m.is_none() {
            return Ok(());
        }
        // Whose earlier notifications could not be read yet, and from which of their devices the later ones wait for it.
        let (mut waiting, mut behind) = (Vec::<String>::new(), Vec::<Vec<u8>>::new());
        for (seq, raw) in self.inbox.raw.clone() {
            let Some(d) = outer(&raw) else {
                self.control(&raw)?;
                self.inbox.drop_raw(seq).map_err(disk)?;
                continue;
            };
            let sender = get(&d, "sP").unwrap_or_default().to_string();
            let device = data(&d, "t").unwrap_or_default().to_vec();
            if waiting.contains(&sender) && (behind.contains(&device) || d.get("c").and_then(P::as_signed_integer) == Some(118)) {
                // Perhaps it changes one of those, sent from another device.
                behind.push(device);
                continue;
            }
            if data(&d, "P").is_some() && !self.peers.contains_key(&device) {
                let asked = self.asked.entry(sender.clone()).or_default();
                let due = asked.times == 0 || asked.next.is_some_and(|n| n <= Instant::now());
                if !asked.running && due && self.connected {
                    asked.running = true;
                    waiting.push(sender.clone());
                    self.look_up(vec![sender.clone()], Then::Sender(sender))?;
                    continue;
                }
                if asked.running || asked.times == 0 || asked.next.is_some() {
                    waiting.push(sender);
                    continue;
                }
            }
            // Decoded before the bridge stopped, and perhaps taken since: reading it again only brings the session up to date.
            let decoded = self.inbox.ready.contains_key(&seq) || self.inbox.has(&key(&d));
            let looked = self.asked.remove(&sender).is_some();
            let event = self.read(&d, &sender)?.filter(|_| !decoded);
            if event.as_ref().is_some_and(|e| e["kind"] == "unreadable") && !looked {
                // Perhaps the sender's keys have changed since we looked. Look again before giving up on it.
                self.peers.remove(&device);
                waiting.push(sender);
                continue;
            }
            let Some(mut event) = event else {
                self.remember()?;
                // Forgotten before the session is saved: a message is never read twice with the same session.
                if decoded {
                    self.save_sessions()?;
                }
                self.inbox.drop_raw(seq).map_err(disk)?;
                self.save_sessions()?;
                continue;
            };
            event["key"] = key(&d).into();
            event["at"] = sent_at(&d).into();
            self.inbox.decoded(seq, event.clone()).map_err(disk)?;
            self.remember()?;
            self.save_sessions()?;
            self.inbox.drop_raw(seq).map_err(disk)?;
            // "Delivered", now that it cannot get lost here.
            let wanted = event["kind"] != "unreadable" && sender != self.me && d.get("D").and_then(P::as_boolean) == Some(true);
            if let (true, true, Some(from)) = (wanted, self.connected, self.peers.get(&device).cloned()) {
                self.m.as_mut().unwrap().send_receipt_with_self_sync(101, &uuid(&d), &[from])?;
            }
            if event["kind"] == "conversation" {
                self.fresh.insert(0, seq);
            } else {
                self.offer_event(seq, event);
            }
            self.tell_fresh();
        }
        Ok(())
    }

    /// Apple's own instructions to the device.
    fn control(&mut self, raw: &[u8]) -> Result<()> {
        let v: Value = serde_json::from_slice(&raw[20..]).unwrap_or_default();
        if matches!(v["c"].as_u64().or(v["command"].as_u64()), Some(32 | 34 | 66)) {
            self.registration_needed()?;
        }
        Ok(())
    }

    fn read(&mut self, d: &Dictionary, sender: &str) -> Result<Option<Value>> {
        let command = d.get("c").and_then(P::as_signed_integer).unwrap_or(-1);
        let guid = uuid(d);
        let token = data(d, "t").unwrap_or_default().to_vec();
        match command {
            255 => {
                self.confirmed(&guid, d.get("s").and_then(P::as_signed_integer).unwrap_or(0))?;
                Ok(None)
            }
            101 | 102 => {
                let (guid, what, by) = (self.asked_as(guid), if command == 101 { "delivered" } else { "read" }, uri(sender));
                let own = by == uri(&self.me);
                // A receipt for our message proves that it went out, even if its confirmation was lost.
                if !own {
                    self.settle(&guid, "accepted", None)?;
                }
                // That another device of the account has it says nothing of whoever it was sent to.
                let new = !(own && command == 101) && self.note_receipt(&guid, &by, what, json!({ "at": sent_at(d), "heard": now_ms() }));
                Ok(new.then(|| json!({ "kind": what, "guid": guid, "by": sender, "conversation": self.conversation_of(&guid) })))
            }
            120 | 130 => {
                // It names a message that could not be taken. Whose device it was is known only if it says so.
                let about = data(d, "fU").map(uuid_string).or_else(|| get(d, "fU").map(str::to_owned)).filter(|_| command == 120 && !sender.is_empty());
                if let Some(about) = about.filter(|_| uri(sender) != uri(&self.me)) {
                    let how = json!({ "at": sent_at(d), "heard": now_ms(), "status": d.get("fR").and_then(P::as_signed_integer) });
                    let about = self.asked_as(about.to_uppercase());
                    self.note_receipt(&about, &uri(sender), "failed", how);
                }
                // That device cannot open what we seal for it: start again with it next time.
                self.forget(&[token])?;
                Ok(None)
            }
            100 | 118 | 190 => {
                let opened = match (self.peers.get(&token).cloned(), data(d, "P")) {
                    (Some(from), Some(sealed)) => {
                        seal::open(self.m.as_mut().unwrap(), &self.me, &self.legacy, &self.ngm, get(d, "E").unwrap_or("pair"), sealed, sender, &from)
                    }
                    _ => Err(IMessageError::Crypto("the sender's device could not be looked up".into())),
                };
                Ok(match opened.and_then(|plain| self.contents(d, command, &plain, &guid, sender)) {
                    Ok(event) => event,
                    Err(e @ IMessageError::Storage(_)) => return Err(e),
                    Err(e) => {
                        eprintln!("a message could not be read: {e}");
                        Some(json!({ "kind": "unreadable", "guid": guid, "sender": sender }))
                    }
                })
            }
            _ => Ok(None),
        }
    }

    /// What a message says. Kinds this version does not carry are named, not dropped.
    fn contents(&mut self, outer: &Dictionary, command: i64, plain: &[u8], guid: &str, sender: &str) -> Result<Option<Value>> {
        let plain = if plain.starts_with(&[0x1f, 0x8b]) { gzip_decompress(plain)? } else { plain.to_vec() };
        let d = plist::from_bytes::<P>(&plain).ok().and_then(P::into_dictionary).ok_or_else(|| IMessageError::Plist("not a property list".into()))?;
        let other = |what: &str| -> Result<Option<Value>> { Ok(Some(json!({ "kind": "other", "what": what, "guid": guid, "sender": sender }))) };
        match command {
            118 => {
                let what = if d.get("et").and_then(P::as_unsigned_integer) == Some(2) { "unsend" } else { "edit" };
                return Ok(self.revised(outer, &plain, guid, sender)?.or(other(what)?));
            }
            190 => return Ok(self.regrouped(outer, &plain, sender)?.or(other("group")?)),
            _ if d.contains_key("typing") => {
                self.someone_types(outer, &plain, guid, sender);
                return Ok(None);
            }
            _ if d.contains_key("amt") => return Ok(self.reacted(&plain, guid, sender).or(other("reaction")?)),
            _ => {}
        }
        let mut m = IMMessage::from_inner_dict(&d, guid, sender)?;
        // The notification's own id is what everyone refers to the message by.
        m.id = guid.to_string();
        let (me, by, from) = (uri(&self.me), uri(sender), sender.to_string());
        let others = others(m.participants.iter().chain([&from]), &me);
        if others.len() > 1 && m.group_id.is_empty() {
            // Apple's devices name a group's id. Without one it is the thread an answer to these people would be in.
            m.group_id = self.store.get_or_create_group_id(&m.participants);
        }
        let group = format!("group:{}", m.group_id);
        // A group of which one other person is left is still one.
        let inside = self.conversations.get(&group).is_some_and(|c| by == me || strings(&c["participants"]).contains(&by));
        let direct = others.len() < 2 && !inside;
        let named = |who: &String| m.participants.iter().any(|p| uri(p) == *who);
        let said = Said {
            id: if direct { others.first().unwrap_or(&me).clone() } else { group },
            direct,
            members: !direct && named(&by),
            member: named(&me).then_some(true),
            name: m.group_name.clone().filter(|_| !direct),
            photo: None,
            version: m.group_version,
            at: sent_at(outer).unwrap_or_else(now_ms),
            message: true,
            group: (!m.group_id.is_empty()).then(|| m.group_id.clone()),
            others,
            by,
        };
        let conversation = said.id.clone();
        self.follow(&key(outer), "message", said, false)?;
        if !m.group_id.is_empty() {
            // An answer to the same people belongs in the same thread.
            self.store.set_group_id(&m.participants, &m.group_id);
        }
        let attachments = self.arrived(outer, &m, direct)?;
        let ids: Vec<String> = attachments.iter().filter_map(|a| a["id"].as_str().map(str::to_owned)).collect();
        let mut record =
            json!({ "guid": guid, "sender": sender, "conversation": conversation, "at": sent_at(outer), "parts": messages::parts(m.xml.as_deref(), &ids) });
        // An id belongs to whoever used it first. Its sender may have taken the message back before it came.
        let before = self.messages.get(guid);
        if before.as_ref().is_none_or(|b| b["sender"] == sender && b["parts"].is_null()) {
            for field in ["unsent", "unsentAt"].into_iter().filter(|_| before.is_some()) {
                record[field] = before.as_ref().unwrap()[field].clone();
            }
            self.messages.put(&record).map_err(disk)?;
        } else if before.as_ref().is_some_and(|b| b["sender"] == sender) {
            record = before.unwrap();
        }
        let link = d.contains_key("bid").then(|| parse_balloon(&plain).and_then(|b| parse_url_preview(&b)).ok()).flatten();
        let mut event = json!({
            "kind": "message", "guid": guid, "sender": sender, "participants": m.participants, "group": (!m.group_id.is_empty()).then_some(m.group_id), "groupName": m.group_name, "direct": direct,
            "text": m.text, "subject": m.subject, "replyTo": m.reply_to_guid.as_deref().map(id_in), "app": get(&d, "bid"), "link": link.map(|l| json!({ "url": l.url, "title": l.title, "summary": l.summary, "siteName": l.site_name })),
            "effect": m.effect, "attachments": attachments,
        });
        if redact(&mut event, &record) {
            self.withdraw(&record)?;
        }
        Ok(Some(event))
    }

    /// Someone edited a message or took it back. Nothing, if it was not theirs, or there is nothing left of it.
    fn revised(&mut self, outer: &Dictionary, plain: &[u8], guid: &str, sender: &str) -> Result<Option<Value>> {
        let (edit, target, part, text) = match parse_edit_or_unsend(plain) {
            // The text may have come in another form only. Then it is known that there is one, not what it is.
            Ok(EditOrUnsend::Edit(e)) => (true, e.target_guid, e.part_index, Some(e.new_text).filter(|t| !t.is_empty())),
            Ok(EditOrUnsend::Unsend(u)) => (false, u.target_guid, u.part_index, None),
            _ => return Ok(None),
        };
        let known = self.messages.get(&id_in(&target));
        if known.as_ref().is_some_and(|m| uri(m["sender"].as_str().unwrap_or_default()) != uri(sender) || edit && taken_back(m).is_none()) {
            return Ok(None);
        }
        let mut m = known.clone().unwrap_or(json!({ "guid": id_in(&target), "sender": sender }));
        let mut event = json!({ "kind": "edit", "guid": guid, "sender": sender, "message": m["guid"], "text": text, "part": part_of(&m, part),
            "conversation": self.conversations.get(m["conversation"].as_str().unwrap_or_default()), "sentAt": m["at"] });
        if edit {
            if known.is_some() {
                note_edit(&mut m, guid);
                self.messages.put(&m).map_err(disk)?;
            }
            return Ok(Some(event));
        }
        let before = m["unsent"].as_array().cloned().unwrap_or_default();
        m["unsent"] = before.into_iter().filter(|p| *p != part).chain([part.into()]).collect();
        m["unsentAt"] = sent_at(outer).unwrap_or_else(now_ms).into();
        self.messages.put(&m).map_err(disk)?;
        self.withdraw(&m)?;
        event["kind"] = "unsend".into();
        // Only for a message that is known here can be said whether anything is left of it.
        event["whole"] = known.map(|_| taken_back(&m).is_none()).into();
        Ok(Some(event))
    }

    /// Someone reacted to a message. Nothing, if they are not in its conversation, or it is a kind that imsg does not know.
    fn reacted(&mut self, plain: &[u8], guid: &str, sender: &str) -> Option<Value> {
        let r = parse_reaction(plain).ok()?;
        let (me, by, from) = (uri(&self.me), uri(sender), sender.to_string());
        let known = self.messages.get(&id_in(&r.target_guid));
        let conversation = known.as_ref().and_then(|m| self.conversations.get(m["conversation"].as_str()?)).or_else(|| {
            let group = self.conversations.get(&format!("group:{}", r.sender_guid.as_deref().unwrap_or_default()));
            let others = others(r.participants.iter().chain([&from]), &me);
            group.or(others.first().filter(|_| others.len() == 1).and_then(|other| self.conversations.get(other)))
        });
        let conversation = conversation.filter(|c| by == me || strings(&c["participants"]).contains(&by));
        if known.is_some() && conversation.is_none() {
            return None;
        }
        Some(json!({ "kind": "reaction", "guid": guid, "sender": sender, "message": id_in(&r.target_guid), "reaction": REACTIONS[r.reaction.index() as usize],
            "emoji": r.reaction.emoji(), "added": r.enable, "part": known.as_ref().map(|m| part_of(m, r.target_part.unwrap_or(0))), "conversation": conversation,
            "sentAt": known.map(|m| m["at"].clone()) }))
    }

    /// A change of a group: its name, its picture, or who is in it. Nothing, if it does not say which group, or comes
    /// from someone who is not in it, or later than what is known.
    fn regrouped(&mut self, outer: &Dictionary, plain: &[u8], sender: &str) -> Result<Option<Value>> {
        let me = uri(&self.me);
        let is_in = |people: &[String]| people.iter().any(|p| uri(p) == me);
        let Ok(op) = parse_group_op(plain) else { return Ok(None) };
        let (group, people, member, name, photo, version) = match op {
            GroupOp::Rename(r) => (r.sender_guid, r.participants, None, Some(r.new_name), None, 0),
            GroupOp::Photo(p) => (p.group_id, p.participants, None, None, Some(p.photo.is_some()), p.group_version),
            GroupOp::Participants(c) => {
                // The account may be in a group under another of its addresses. It is out only if it was in.
                let member = if is_in(&c.new_participants) { Some(true) } else { is_in(&c.source_participants).then_some(false) };
                (c.sender_guid, c.new_participants, Some(member), c.group_name, None, c.group_version)
            }
        };
        let Some(group) = group.filter(|g| !g.is_empty()) else { return Ok(None) };
        let said = Said {
            id: format!("group:{group}"),
            direct: false,
            others: others(&people, &me),
            members: member.is_some(),
            member: member.flatten(),
            name,
            photo,
            version,
            by: uri(sender),
            at: sent_at(outer).unwrap_or_else(now_ms),
            message: false,
            group: Some(group),
        };
        self.follow(&key(outer), "change", said, true)
    }

    /// The id the client gave to what imsg sent under one of its own.
    fn asked_as(&self, guid: String) -> String {
        self.sent(&guid).and_then(|s| s["of"].as_str().map(str::to_owned)).unwrap_or(guid)
    }

    fn confirmed(&mut self, guid: &str, status: i64) -> Result<()> {
        if let Some(i) = self.typed.iter().position(|t| t.guid == guid) {
            let typed = self.typed.remove(i);
            return self.told_typing(typed, Some(status));
        }
        let guid = &self.asked_as(guid.into());
        let Some(s) = self.sending.get_mut(guid) else {
            // Answered as unconfirmed, or sent before a restart: now it is known.
            return self.settle(guid, if status == 0 { "accepted" } else { "rejected" }, Some(status));
        };
        match status {
            0 => self.settle(guid, "accepted", Some(0))?,
            // A recipient's keys changed: look again, once, and send the same message.
            5032 if !s.again => {
                s.again = true;
                let people = s.people.clone();
                let stale: Vec<Vec<u8>> = self.peers.values().filter(|p| people.contains(&p.participant)).map(|p| p.push_token.clone()).collect();
                self.forget(&stale)?;
                self.look_up(people, Then::Send(guid.into()))?;
            }
            _ => self.settle(guid, "rejected", Some(status))?,
        }
        Ok(())
    }

    // ── Sessions, registration, connection ───────────────────────────────────────────────────────

    fn save_sessions(&mut self) -> Result<()> {
        self.store.snapshot_messenger(self.m.as_ref().unwrap())?;
        self.store.save().map_err(|e| IMessageError::Storage(e.to_string()))
    }

    fn forget(&mut self, tokens: &[Vec<u8>]) -> Result<()> {
        tokens.iter().for_each(|t| drop(self.peers.remove(t)));
        let m = self.m.take().unwrap();
        let (sessions, sent, received) = (seal::sessions_without(&m, tokens)?, m.dump_ec_counters(), m.dump_ec_recv_windows());
        let mut m = self.messenger(m.courier)?;
        m.load_tetra_sessions(&sessions)?;
        m.load_ec_counters(&sent);
        m.load_ec_recv_windows(&received)?;
        self.m = Some(m);
        self.save_sessions()
    }

    fn messenger(&self, courier: Courier) -> Result<Messenger> {
        let mut m = Messenger::new(courier, self.legacy.clone(), self.me.clone())?;
        m.set_ngm(self.ngm.clone());
        Ok(m)
    }

    fn registration_note(&self) -> PathBuf {
        self.own.join("registration-needed")
    }

    fn registration_needed(&mut self) -> Result<()> {
        write_private(&self.registration_note(), b"Apple asked this device to register again: run `imsg register`.\n").map_err(disk)?;
        let status = self.status("status");
        self.tell(status);
        Ok(())
    }

    fn connect(&mut self, courier: Courier) -> Result<()> {
        if courier.token() != self.push.token {
            // Registered under the old token, so nothing would arrive until the device registers again.
            self.push.token = courier.token().to_vec();
            self.push.save_json(&self.state.join("push_identity.json"))?;
            self.registration_needed()?;
        }
        if self.m.is_some() {
            self.save_sessions()?;
        }
        let mut m = self.messenger(courier)?;
        self.store.restore_messenger(&mut m)?;
        self.m = Some(m);
        self.set_connected(true);
        Ok(())
    }

    fn set_connected(&mut self, connected: bool) {
        // An answer to a question asked before does not come on another connection.
        self.asks.clear();
        if self.connected != connected {
            self.connected = connected;
            let status = self.status("status");
            self.tell(status);
        }
    }

    /// Forgets what is old, and with it the attachments that nobody took.
    fn tidy(&mut self) -> Result<()> {
        prune(&self.own.join("sent"), KEEP);
        prune(&self.own.join("messages"), KEEP);
        prune(&self.own.join("receipts"), KEEP);
        prune(&self.own.join("attachments"), KEEP);
        prune(&self.files, KEEP_FILES);
        prune(&self.own.join("conversations"), KEEP_CONVERSATIONS);
        self.conversations = Conversations::open(self.own.clone(), now_ms()).map_err(disk)?;
        for (seq, event) in self.inbox.ready.clone() {
            if event["kind"] == "attachment" && self.attachment(&event["id"]).is_none() {
                self.inbox.taken(seq).map_err(disk)?;
            }
        }
        Ok(())
    }

    fn overdue(&mut self) -> Result<()> {
        let now = Instant::now();
        let late: Vec<Vec<u8>> = self.lookups.iter().filter(|(_, l)| l.until <= now || !self.connected).map(|(k, _)| k.clone()).collect();
        for id in late {
            let lookup = self.lookups.remove(&id).unwrap();
            self.looked_up(lookup.then, Err(fail("lookup_failed", "Apple did not answer the lookup")))?;
        }
        for id in self.asks.iter().filter(|(_, a)| a.0 <= now).map(|(i, _)| *i).collect::<Vec<_>>() {
            let _ = self.asks.remove(&id).unwrap().1.send(Err(Fault("unavailable", "Apple did not answer".into())));
        }
        while let Some(i) = self.typed.iter().position(|t| t.until <= now || !self.connected) {
            let typed = self.typed.remove(i);
            self.told_typing(typed, None)?;
        }
        let late: Vec<(String, bool)> = self.sending.iter().filter(|(_, s)| s.until <= now).map(|(g, s)| (g.clone(), s.answered)).collect();
        for (guid, answered) in late {
            if !answered {
                self.settle(&guid, "unconfirmed", None)?;
            }
            if self.sent(&guid).is_none() {
                self.give_up(&guid, fail("upload_failed", "the attachments took too long"));
            }
            self.sending.remove(&guid);
        }
        Ok(())
    }
}

impl Act {
    /// Through imsg's own functions. Each returns the id that imsg has given to it.
    fn send(&self, m: &mut Messenger, to: &IMMessage, targets: &[DeviceTarget]) -> Result<String> {
        match &self.reaction {
            Some((reaction, enable)) => {
                let payload = ReactionPayload {
                    target_guid: self.message.clone(),
                    // As imsg's own command does it. The text is not known here, so nobody's notification quotes it.
                    target_part: Some(0),
                    target_text: String::new(),
                    reaction: reaction.clone(),
                    enable: *enable,
                    participants: to.participants.clone(),
                    after_guid: None,
                    sender_guid: Some(to.group_id.clone()).filter(|g| !g.is_empty()),
                    group_name: to.group_name.clone(),
                    sticker_attachment: None,
                };
                m.send_reaction(&payload, targets)
            }
            None if self.what == "edit" => m.send_edit_plain(&self.message, 0, &self.text, targets),
            None => m.retract(&self.message, targets),
        }
    }
}

/// The reaction that a request names, and whether it is added.
fn reaction(v: &Value) -> Option<(Reaction, bool)> {
    let index = REACTIONS[..7].iter().position(|r| v["reaction"] == *r)?;
    Some((Reaction::from_index(index as u64, v["emoji"].as_str().map(str::to_owned)).ok()?, v["remove"] != true))
}

/// Counted by the edit's id, so once.
fn note_edit(m: &mut Value, guid: &str) {
    let mut edits = strings(&m["edits"]);
    edits.retain(|e| e != guid);
    edits.push(guid.into());
    m["edits"] = json!(edits);
}

/// What a client may know of an attachment: everything but where it is and how to open it.
fn public(mut a: Value) -> Value {
    a.as_object_mut().map(|a| a.remove("sealed"));
    a
}

fn unknown_conversation() -> Value {
    fail("unknown_conversation", "nothing has been seen of this group here")
}

fn not_a_member() -> Value {
    fail("not_a_member", "the account is no longer in this group")
}

fn changed() -> Value {
    fail("changed", "somebody else has changed the group")
}

fn unknown() -> Value {
    fail("unknown_attachment", "the bridge knows no such attachment, or no longer")
}

fn outcome(sent: &Value) -> std::result::Result<Value, Value> {
    match sent["state"].as_str() {
        Some("accepted") => Ok(sent.clone()),
        Some("rejected") => Err(json!({ "code": "rejected", "message": "Apple refused the message", "status": sent["status"] })),
        _ => Err(fail("unconfirmed", "the message was handed to Apple, which has not confirmed it")),
    }
}

fn b64(bytes: &[u8]) -> String {
    const SET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for c in bytes.chunks(3) {
        let n = c.iter().fold(0u32, |n, b| n << 8 | u32::from(*b)) << (8 * (3 - c.len()));
        (0..4).for_each(|i| out.push(if i <= c.len() { SET[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' }));
    }
    out
}

/// One client at a time: two would each take part of the messages.
fn serve(listener: UnixListener, tx: Sender<In>) {
    for conn in listener.incoming().flatten() {
        let Ok(out) = conn.try_clone().and_then(|out| out.set_write_timeout(Some(Duration::from_secs(2))).map(|()| out)) else { continue };
        if tx.send(In::Client(out)).is_err() {
            return;
        }
        let mut lines = BufReader::new(conn);
        loop {
            let mut line = Vec::new();
            match std::io::Read::take(&mut lines, MAX_LINE).read_until(b'\n', &mut line) {
                Ok(n) if n > 0 && line.ends_with(b"\n") => drop(tx.send(In::Line(String::from_utf8_lossy(&line).into_owned()))),
                _ => break,
            }
        }
        let _ = tx.send(In::Gone);
    }
}

fn prune(dir: &Path, old: Duration) {
    for file in fs::read_dir(dir).into_iter().flatten().flatten() {
        if file.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|age| age > old)) {
            let _ = fs::remove_file(file.path());
        }
    }
}

pub fn run(args: impl Iterator<Item = String>) -> Result<()> {
    let args: Vec<String> = args.collect();
    let usage = || {
        IMessageError::Protocol(
            "usage: appport-imessage-bridge --state <imsg state directory> [--socket <path>] [--courier <host:port>] [--keepalive <seconds>]".into(),
        )
    };
    let option = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let state = PathBuf::from(option("--state").ok_or_else(usage)?);
    let keepalive = Duration::from_secs(option("--keepalive").map_or(Ok(60), |s| s.parse()).map_err(|_| usage())?);
    let courier = match option("--courier").map(|c| c.rsplit_once(':').map(|(h, p)| (h.to_string(), p.parse::<u16>()))) {
        None => None,
        Some(Some((host, Ok(port)))) => Some((host, port)),
        Some(_) => return Err(usage()),
    };

    let own = state.join("appport");
    private_dir(&own)?;
    // Two processes on one push identity would split the messages between them.
    let lock = fs::OpenOptions::new().create(true).truncate(false).write(true).open(own.join("lock"))?;
    lock.try_lock().map_err(|_| IMessageError::Storage("another bridge is using this account".into()))?;
    let socket = option("--socket").map_or(own.join("bridge.sock"), PathBuf::from);
    let (tx, rx) = channel();
    let local = courier.as_ref().is_some_and(|c| c.0 == "127.0.0.1");
    let mut b = Bridge::open(state, socket.with_extension("files"), local, tx.clone())?;
    let registered = |p: &Path| fs::metadata(p).and_then(|m| m.modified()).ok();
    if registered(&b.registration_note()) < registered(&b.state.join("ids_cert.der")) {
        let _ = fs::remove_file(b.registration_note());
    }

    for signal in [libc::SIGTERM, libc::SIGINT] {
        // Safe: the handler only sets a flag, which the loop looks at.
        unsafe { libc::signal(signal, on_signal as *const () as libc::sighandler_t) };
    }
    let _ = fs::remove_file(&socket);
    let listener = UnixListener::bind(&socket)?;
    fs::set_permissions(&socket, fs::Permissions::from_mode(0o600))?;
    {
        let tx = tx.clone();
        std::thread::spawn(move || serve(listener, tx));
    }
    eprintln!("appport-imessage-bridge {} for {} on {}", env!("CARGO_PKG_VERSION"), b.me, socket.display());
    let connect = |b: &Bridge, after: Duration| {
        let (tx, push, courier) = (tx.clone(), b.push.clone(), courier.clone());
        std::thread::spawn(move || {
            std::thread::sleep(after);
            let token = Some(push.token.as_slice()).filter(|t| !t.is_empty());
            let connected = match &courier {
                Some((host, port)) => Courier::connect_to(host, *port, &push.cert_der, &push.key, token),
                None => Courier::connect(&push.cert_der, &push.key, token),
            };
            let _ = tx.send(In::Connected(connected));
        });
    };
    connect(&b, Duration::ZERO);
    let ended = work(&mut b, &rx, keepalive, connect);
    let _ = fs::remove_file(&socket);
    ended
}

fn work(b: &mut Bridge, rx: &Receiver<In>, keepalive: Duration, connect: impl Fn(&Bridge, Duration)) -> Result<()> {
    let (mut failures, mut connecting) = (0u32, true);
    let (mut since, mut heard, mut asked) = (Instant::now(), Instant::now(), None::<Instant>);
    let (mut tidied, mut stopping) = (None::<Instant>, None::<Instant>);
    loop {
        if tidied.is_none_or(|t| t.elapsed() > Duration::from_secs(86_400)) {
            tidied = Some(Instant::now());
            b.tidy()?;
        }
        if STOP.load(Ordering::Relaxed) {
            // Nothing new is begun. What was handed to Apple may still be confirmed; a transfer ends by itself.
            b.jobs.clear();
            let busy = b.running > 0 || !b.typed.is_empty() || b.sending.values().any(|s| !s.answered);
            if !busy || stopping.get_or_insert_with(Instant::now).elapsed() > STOP_WAIT {
                eprintln!("told to stop");
                return if b.m.is_some() { b.save_sessions() } else { Ok(()) };
            }
        }
        let wait = if b.connected { Duration::ZERO } else { Duration::from_millis(100) };
        // What went wrong with the connection, if anything did. Nothing else ends the loop but a failing disk.
        let mut trouble = None;
        let mut next = if wait.is_zero() { rx.try_recv().ok() } else { rx.recv_timeout(wait).ok() };
        while let Some(input) = next {
            let done = match input {
                In::Client(out) => {
                    b.out = Some(out);
                    b.takes.clear();
                    let hello = b.status("hello");
                    b.tell(hello);
                    b.tell_waiting(|kind| !ASKED_FOR.contains(&kind));
                    Ok(())
                }
                In::Line(line) => b.line(&line),
                In::Gone => {
                    b.out = None;
                    Ok(())
                }
                In::Ask(request, answer) => b.ask(request, answer),
                In::Uploaded(guid, result) => {
                    b.running -= 1;
                    b.start_jobs();
                    b.uploaded(guid, result)
                }
                In::Downloaded(id, result) => {
                    b.running -= 1;
                    b.start_jobs();
                    b.downloaded(id, result)
                }
                In::Connected(result) => {
                    (connecting, since, heard, asked) = (false, Instant::now(), Instant::now(), None);
                    result.and_then(|courier| b.connect(courier))
                }
            };
            if let Err(e) = done {
                trouble = Some(e);
                break;
            }
            next = rx.try_recv().ok();
        }
        if trouble.is_none() {
            trouble = (|| {
                b.overdue()?;
                b.read_inbox()?;
                if b.connected {
                    if b.receive(Duration::from_millis(50))? {
                        (heard, asked) = (Instant::now(), None);
                    } else if asked.is_some_and(|a| a.elapsed() > keepalive / 2) {
                        return Err(IMessageError::Network("Apple stopped answering".into()));
                    } else if asked.is_none() && heard.elapsed() > keepalive {
                        b.m.as_mut().unwrap().courier.keepalive()?;
                        asked = Some(Instant::now());
                    }
                }
                Ok(())
            })()
            .err();
        }
        if let Some(e) = trouble {
            if matches!(e, IMessageError::Storage(_)) {
                return Err(e);
            }
            if connecting {
                continue;
            }
            failures = if since.elapsed() > SETTLED { 0 } else { failures };
            let after = imsg::CourierLifecycle::backoff_delay(failures);
            eprintln!("disconnected ({e}); connecting again in {}s", after.as_secs());
            b.set_connected(false);
            (failures, connecting) = (failures + 1, true);
            connect(b, after);
        }
    }
}
