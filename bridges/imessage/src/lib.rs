//! One iMessage account, one connection to Apple, one local socket for AppPort. Protocol: README.md.
//!
//! Everything runs in one loop, so nothing that is sent can get between an incoming message and the disk:
//! read a notification, write it down, acknowledge it, and only then find out what it says.

mod inbox;
mod seal;

use imsg::apns::{topic_hash, Courier, PushIdentity, RsaPrivateKey, CMD_KEEPALIVE, CMD_KEEPALIVE_ACK};
use imsg::error::{IMessageError, Result};
use imsg::message_ops::{parse_balloon, parse_url_preview};
use imsg::messages::*;
use imsg::ngm::NgmIdentity;
use imsg::store::LocalStore;
use inbox::{private_dir, write_private, Inbox};
use plist::{Dictionary, Value as P};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::Shutdown;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const PROTOCOL: &str = "appport.imessage-bridge/1";
const LOOKUP_WAIT: Duration = Duration::from_secs(15);
const CONFIRM_WAIT: Duration = Duration::from_secs(20);
const LINGER: Duration = Duration::from_secs(10);
const MAX_LINE: u64 = 1_000_000;
/// A connection that lasted this long was a good one: the next failure starts again with a short wait.
const SETTLED: Duration = Duration::from_secs(60);
/// A sender that cannot be looked up is tried again after these many seconds, and then reported as unreadable.
const LOOKUP_AGAIN: [u64; 3] = [2, 10, 60];

#[allow(clippy::large_enum_variant)] // One at a time, never stored.
enum In {
    Client(UnixStream),
    Line(String),
    Gone,
    Connected(Result<Courier>),
}

/// What to do with the answer to a lookup.
enum Then {
    Resolve(Value),
    Send(String),
    Sender(String),
}

struct Lookup {
    uris: Vec<String>,
    until: Instant,
    then: Then,
}

struct Sending {
    call: Value,
    to: Vec<String>,
    msg: IMMessage,
    until: Instant,
    /// It went out a second time, because a recipient's keys had changed.
    again: bool,
    /// The caller has its answer; kept a little longer in case Apple reports changed keys for one of the devices.
    answered: bool,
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

fn fail(code: &str, message: &str) -> Value {
    json!({ "code": code, "message": message })
}

/// Without its disk the bridge can promise nothing: such an error ends it, and Apple keeps what was not acknowledged.
fn disk(e: std::io::Error) -> IMessageError {
    IMessageError::Storage(e.to_string())
}

impl Bridge {
    fn open(state: PathBuf) -> Result<Self> {
        let read = |name: &str| fs::read(state.join(name)).map_err(|e| IMessageError::Storage(format!("{name}: {e} (has `imsg setup` finished?)")));
        let config: Value = serde_json::from_slice(&read("config.json")?).unwrap_or_default();
        let me = config["default_handle"].as_str().ok_or_else(|| IMessageError::Storage("config.json names no default_handle".into()))?.to_string();
        let missing = |name: &str| IMessageError::Storage(format!("{name} is missing (has `imsg setup` finished?)"));
        let own = state.join("appport");
        private_dir(&own.join("sent")).map_err(disk)?;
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

    fn status(&self, kind: &str) -> Value {
        let expires = imsg::csr::cert_validity_unix(&self.ids_cert).map(|v| v.1 * 1000).ok();
        json!({ "type": kind, "protocol": PROTOCOL, "bridge": env!("CARGO_PKG_VERSION"), "account": self.me, "connected": self.connected,
            "registrationExpiresAt": expires, "registrationNeeded": self.registration_note().exists() })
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
        let strings = |k: &str| -> Vec<String> { v[k].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect() };
        match v["type"].as_str().unwrap_or_default() {
            "ack" => self.inbox.taken(v["seq"].as_u64().unwrap_or_default()).map_err(disk)?,
            "resolve" => {
                let uris = strings("handles");
                self.look_up(uris, Then::Resolve(call))?;
            }
            "send" => {
                let (guid, to, text) = (v["guid"].as_str().unwrap_or_default().to_uppercase(), strings("to"), v["text"].as_str().unwrap_or_default());
                if parse_uuid_bytes(&guid).is_err() || to.is_empty() || text.is_empty() {
                    self.answer(&call, Err(fail("invalid", "send needs guid, to and text")));
                } else if self.sending.get(&guid).is_some_and(|s| !s.answered) {
                    self.answer(&call, Err(fail("in_progress", "this message is being sent")));
                } else if let Some(sent) = self.sent(&guid) {
                    // Asked before: what happened then, never a second message.
                    self.answer(&call, outcome(&sent));
                } else if !self.connected {
                    self.answer(&call, Err(fail("not_connected", "the bridge is not connected to Apple")));
                } else {
                    let mut people = to.clone();
                    people.sort();
                    people.dedup();
                    people.retain(|p| *p != self.me);
                    people.push(self.me.clone());
                    let mut msg = IMMessage::new_text(text, people.clone(), self.me.clone());
                    msg.id = guid.clone();
                    msg.group_id = self.store.get_or_create_group_id(&people);
                    self.sending
                        .insert(guid.clone(), Sending { call, to, msg, until: Instant::now() + LOOKUP_WAIT + CONFIRM_WAIT, again: false, answered: false });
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
            _ => self.answer(&call, Err(fail("invalid", "not a request of this protocol version"))),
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
                was["state"] = state.into();
                was["status"] = status.into();
                write_private(&file, was.to_string().as_bytes()).map_err(disk)?;
            }
            if let Some(s) = self.sending.get_mut(guid).filter(|s| !s.answered) {
                (s.answered, s.until) = (true, Instant::now() + LINGER);
                let call = s.call.clone();
                self.answer(&call, outcome(&was));
            }
        }
        Ok(())
    }

    fn give_up(&mut self, guid: &str, error: Value) {
        if let Some(s) = self.sending.remove(guid) {
            self.answer(&s.call, Err(error));
        }
    }

    fn dispatch(&mut self, guid: &str, targets: Vec<DeviceTarget>) -> Result<()> {
        let own = self.push.token.clone();
        let Some(s) = self.sending.get_mut(guid) else { return Ok(()) };
        let without: Vec<&String> = s.to.iter().filter(|to| !targets.iter().any(|t| t.participant == **to && t.push_token != own)).collect();
        if !without.is_empty() && !s.again {
            let error = json!({ "code": "not_reachable", "message": "not every recipient can receive iMessage", "handles": without });
            self.give_up(guid, error);
            return Ok(());
        }
        let (Some(m), true) = (&mut self.m, self.connected) else {
            return self.looked_up(Then::Send(guid.into()), Err(fail("not_connected", "the connection to Apple was lost before the message was sent")));
        };
        s.until = Instant::now() + CONFIRM_WAIT;
        let (msg, again, note) = (s.msg.clone(), s.again, json!({ "guid": guid, "to": s.to, "group": s.msg.group_id, "at": now_ms(), "state": "unconfirmed" }));
        let file = self.own.join("sent").join(format!("{guid}.json"));
        // Recorded before it goes out, so that no restart can send it twice.
        if !again {
            write_private(&file, note.to_string().as_bytes()).map_err(disk)?;
        }
        let written = m.send_message_to_devices(&msg, &targets);
        self.save_sessions()?;
        match written {
            // Sealing failed, and that comes before anything is written to the connection.
            Err(e) if !again && !matches!(e, IMessageError::Io(_) | IMessageError::Network(_)) => {
                fs::remove_file(file).map_err(disk)?;
                self.give_up(guid, fail("not_sent", &e.to_string()));
                Ok(())
            }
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
            (Then::Resolve(call), Err(error)) => self.answer(&call, Err(error)),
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
        if let (Some(97), Some(d)) = (command, &d) {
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
        for (seq, raw) in self.inbox.raw.clone() {
            let Some(d) = outer(&raw) else {
                self.control(&raw)?;
                self.inbox.drop_raw(seq).map_err(disk)?;
                continue;
            };
            let sender = get(&d, "sP").unwrap_or_default().to_string();
            let device = data(&d, "t").unwrap_or_default().to_vec();
            if data(&d, "P").is_some() && !self.peers.contains_key(&device) {
                let asked = self.asked.entry(sender.clone()).or_default();
                let due = asked.times == 0 || asked.next.is_some_and(|n| n <= Instant::now());
                if !asked.running && due && self.connected {
                    asked.running = true;
                    self.look_up(vec![sender.clone()], Then::Sender(sender))?;
                    continue;
                }
                if asked.running || asked.times == 0 || asked.next.is_some() {
                    continue;
                }
            }
            // Decoded before the bridge stopped: reading it again only brings the session up to date.
            let decoded = self.inbox.ready.contains_key(&seq);
            let looked = self.asked.remove(&sender).is_some();
            let event = self.read(&d, &sender)?.filter(|_| !decoded);
            if event.as_ref().is_some_and(|e| e["kind"] == "unreadable") && !looked {
                // Perhaps the sender's keys have changed since we looked. Look again before giving up on it.
                self.peers.remove(&device);
                continue;
            }
            let Some(mut event) = event else {
                // Forgotten before the session is saved: a message is never read twice with the same session.
                if decoded {
                    self.save_sessions()?;
                }
                self.inbox.drop_raw(seq).map_err(disk)?;
                self.save_sessions()?;
                continue;
            };
            event["key"] = key(&d).into();
            event["at"] =
                d.get("e").and_then(P::as_unsigned_integer).map(|ns| ns / 1_000_000).filter(|ms| (1_262_304_000_000..4_102_444_800_000).contains(ms)).into();
            self.inbox.decoded(seq, event.clone()).map_err(disk)?;
            self.save_sessions()?;
            self.inbox.drop_raw(seq).map_err(disk)?;
            // "Delivered", now that it cannot get lost here.
            let wanted = event["kind"] != "unreadable" && sender != self.me && d.get("D").and_then(P::as_boolean) == Some(true);
            if let (true, true, Some(from)) = (wanted, self.connected, self.peers.get(&device).cloned()) {
                self.m.as_mut().unwrap().send_receipt_with_self_sync(101, &uuid(&d), &[from])?;
            }
            self.tell(json!({ "type": "event", "seq": seq, "event": event }));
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
                // A receipt for our message proves that it went out, even if its confirmation was lost.
                if sender != self.me {
                    self.settle(&guid, "accepted", None)?;
                }
                Ok(Some(json!({ "kind": if command == 101 { "delivered" } else { "read" }, "guid": guid, "by": sender })))
            }
            120 | 130 => {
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
                Ok(match opened.and_then(|plain| self.contents(command, &plain, &guid, sender)) {
                    Ok(event) => event,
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
    fn contents(&mut self, command: i64, plain: &[u8], guid: &str, sender: &str) -> Result<Option<Value>> {
        let plain = if plain.starts_with(&[0x1f, 0x8b]) { gzip_decompress(plain)? } else { plain.to_vec() };
        let d = plist::from_bytes::<P>(&plain).ok().and_then(P::into_dictionary).ok_or_else(|| IMessageError::Plist("not a property list".into()))?;
        let other = |what: &str| Ok(Some(json!({ "kind": "other", "what": what, "guid": guid, "sender": sender })));
        match command {
            118 => return other(if d.get("et").and_then(P::as_unsigned_integer) == Some(2) { "unsend" } else { "edit" }),
            190 => return other("group"),
            _ if d.contains_key("typing") => return Ok(None),
            _ if d.contains_key("amt") => return other("reaction"),
            _ => {}
        }
        let m = IMMessage::from_inner_dict(&d, guid, sender)?;
        if !m.group_id.is_empty() {
            // An answer to the same people belongs in the same thread.
            self.store.set_group_id(&m.participants, &m.group_id);
        }
        let link = d.contains_key("bid").then(|| parse_balloon(&plain).and_then(|b| parse_url_preview(&b)).ok()).flatten();
        Ok(Some(json!({
            "kind": "message", "guid": guid, "sender": sender, "participants": m.participants, "group": (!m.group_id.is_empty()).then_some(m.group_id), "groupName": m.group_name,
            "text": m.text, "subject": m.subject, "replyTo": m.reply_to_guid, "app": get(&d, "bid"), "link": link.map(|l| json!({ "url": l.url, "title": l.title })),
            "attachments": m.attachments.iter().map(|a| json!({ "name": a.name, "mimeType": a.mime_type, "size": a.file_size })).collect::<Vec<_>>(),
        })))
    }

    fn confirmed(&mut self, guid: &str, status: i64) -> Result<()> {
        let Some(s) = self.sending.get_mut(guid) else {
            // Answered as unconfirmed, or sent before a restart: now it is known.
            return self.settle(guid, if status == 0 { "accepted" } else { "rejected" }, Some(status));
        };
        match status {
            0 => self.settle(guid, "accepted", Some(0))?,
            // A recipient's keys changed: look again, once, and send the same message.
            5032 if !s.again => {
                s.again = true;
                let people = s.msg.participants.clone();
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
        if self.connected != connected {
            self.connected = connected;
            let status = self.status("status");
            self.tell(status);
        }
    }

    fn overdue(&mut self) -> Result<()> {
        let now = Instant::now();
        let late: Vec<Vec<u8>> = self.lookups.iter().filter(|(_, l)| l.until <= now || !self.connected).map(|(k, _)| k.clone()).collect();
        for id in late {
            let lookup = self.lookups.remove(&id).unwrap();
            self.looked_up(lookup.then, Err(fail("lookup_failed", "Apple did not answer the lookup")))?;
        }
        let late: Vec<(String, bool)> = self.sending.iter().filter(|(_, s)| s.until <= now).map(|(g, s)| (g.clone(), s.answered)).collect();
        for (guid, answered) in late {
            if !answered {
                self.settle(&guid, "unconfirmed", None)?;
            }
            self.sending.remove(&guid);
        }
        Ok(())
    }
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

fn prune(dir: &Path) {
    let old = Duration::from_secs(30 * 86_400);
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
    let mut b = Bridge::open(state)?;
    prune(&own.join("sent"));
    let registered = |p: &Path| fs::metadata(p).and_then(|m| m.modified()).ok();
    if registered(&b.registration_note()) < registered(&b.state.join("ids_cert.der")) {
        let _ = fs::remove_file(b.registration_note());
    }

    let socket = option("--socket").map_or(own.join("bridge.sock"), PathBuf::from);
    let _ = fs::remove_file(&socket);
    let listener = UnixListener::bind(&socket)?;
    fs::set_permissions(&socket, fs::Permissions::from_mode(0o600))?;
    let (tx, rx) = channel();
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
    work(&mut b, &rx, keepalive, connect)
}

fn work(b: &mut Bridge, rx: &Receiver<In>, keepalive: Duration, connect: impl Fn(&Bridge, Duration)) -> Result<()> {
    let (mut failures, mut connecting) = (0u32, true);
    let (mut since, mut heard, mut asked) = (Instant::now(), Instant::now(), None::<Instant>);
    loop {
        let wait = if b.connected { Duration::ZERO } else { Duration::from_millis(100) };
        // What went wrong with the connection, if anything did. Nothing else ends the loop but a failing disk.
        let mut trouble = None;
        let mut next = if wait.is_zero() { rx.try_recv().ok() } else { rx.recv_timeout(wait).ok() };
        while let Some(input) = next {
            let done = match input {
                In::Client(out) => {
                    b.out = Some(out);
                    let hello = b.status("hello");
                    b.tell(hello);
                    for (seq, event) in b.inbox.ready.clone() {
                        b.tell(json!({ "type": "event", "seq": seq, "event": event }));
                    }
                    Ok(())
                }
                In::Line(line) => b.line(&line),
                In::Gone => {
                    b.out = None;
                    Ok(())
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
