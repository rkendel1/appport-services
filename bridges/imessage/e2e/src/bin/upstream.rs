//! An unmodified imsg, called exactly as its own `imsg` command calls it, against the local courier.
//!
//!   upstream probe <courier host:port> <command socket> <alice dir> <bob dir>
//!       Shows what it does with messages that arrive at an awkward moment, as one JSON object. Kept so that the
//!       reasons for the bridge can be checked on every new release of imsg: if a finding changes, the bridge can shrink.
//!   upstream send <courier host:port> <dir> <to> <text|typing|reaction|link>
//!       Another person's device, for what the bridge itself does not send.
//!   upstream file <courier host:port> <dir> <to> <path> <mime type> <caption>
//!   upstream take <courier host:port> <dir> <directory> <seconds>
//!       The same device sends an attachment, or puts the ones it receives into a directory and prints what they were.

use imsg::apns::{Courier, PushIdentity, RsaPrivateKey};
use imsg::message_ops::*;
use imsg::messages::*;
use imsg::mmcs_upload::MmcsConfig;
use imsg::ngm::NgmIdentity;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::time::Duration;

struct Party {
    m: Messenger,
    handle: String,
    key: RsaPrivateKey,
    cert: Vec<u8>,
}

impl Party {
    fn open(courier: &str, dir: &str) -> Party {
        let dir = Path::new(dir);
        let read = |n: &str| std::fs::read(dir.join(n)).unwrap();
        let push = PushIdentity::load_json(&dir.join("push_identity.json")).unwrap().unwrap();
        let (host, port) = courier.split_once(':').unwrap();
        let mut c = Courier::connect_to(host, port.parse().unwrap(), &push.cert_der, &push.key, Some(&push.token)).unwrap();
        c.set_state(1).unwrap();
        c.filter_topics(&[TOPIC_MADRID.into(), TOPIC_PRIVATE_IDS.into()]).unwrap();
        let config: Value = serde_json::from_slice(&read("config.json")).unwrap();
        let handle = config["default_handle"].as_str().unwrap().to_string();
        let mut m = Messenger::new(c, IdsMessageIdentity::from_der(&read("msg_ec.der"), &read("msg_rsa.der")).unwrap(), handle.clone()).unwrap();
        m.set_ngm(NgmIdentity::load_json(&dir.join("ngm_identity.json")).unwrap().unwrap());
        Party { m, handle, key: RsaPrivateKey::from_pkcs1_der(&read("ids_key.der")).unwrap(), cert: read("ids_cert.der") }
    }

    fn query(&mut self, uris: &[String]) -> Vec<DeviceTarget> {
        let signer = IdSigningKey::Rsa { key: &self.key, cert_der: &self.cert };
        self.m.query_devices(uris, &signer).unwrap()
    }

    fn send(&mut self, to: &str, text: &str) -> String {
        let targets = self.query(&[to.to_string()]);
        let msg = IMMessage::new_text(text, vec![to.into(), self.handle.clone()], self.handle.clone());
        self.m.send_message_to_devices(&msg, &targets).unwrap()
    }

    /// The texts `imsg listen` would have shown, and the errors it would have logged.
    fn listen(&mut self, secs: u64) -> (Vec<String>, Vec<String>) {
        let signer = IdSigningKey::Rsa { key: &self.key, cert_der: &self.cert };
        let (mut texts, mut errors) = (vec![], vec![]);
        let until = std::time::Instant::now() + Duration::from_secs(secs);
        while std::time::Instant::now() < until {
            match self.m.poll_messages_with_signer(Duration::from_secs(1), &HashMap::new(), Some(&signer)) {
                Ok(events) => texts.extend(events.into_iter().filter_map(|e| match e {
                    ReceivedEvent::Message { msg, .. } => Some(msg.text),
                    _ => None,
                })),
                Err(e) => errors.push(e.to_string()),
            }
        }
        (texts, errors)
    }
}

fn mmcs() -> MmcsConfig {
    let ua = imsg::ids::device_ua();
    MmcsConfig { mme_client_info: "local".into(), user_agent: format!("IMTransferAgent/1000 {ua}"), mini_ua: ua, allow_insecure_http: true }
}

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    match a.first().map(String::as_str) {
        Some("probe") => probe(&a[1..]),
        Some("send") => {
            let mut from = Party::open(&a[1], &a[2]);
            let targets = from.query(&[a[3].clone()]);
            let people = vec![a[3].clone(), from.handle.clone()];
            match a[4].as_str() {
                "typing" => drop(from.m.send_typing(&TypingPayload { is_typing: true, participants: people, group_id: None, guid: None }, &targets).unwrap()),
                "reaction" => {
                    let reaction = ReactionPayload {
                        target_guid: "11111111-1111-4111-8111-111111111111".into(),
                        target_part: None,
                        target_text: "hi".into(),
                        reaction: Reaction::Heart,
                        enable: true,
                        participants: people,
                        after_guid: None,
                        sender_guid: None,
                        group_name: None,
                        sticker_attachment: None,
                    };
                    drop(from.m.send_reaction(&reaction, &targets).unwrap());
                }
                "link" => {
                    let link = UrlPreviewPayload {
                        url: "https://example.com/".into(),
                        original_url: None,
                        title: Some("Example".into()),
                        summary: None,
                        site_name: None,
                        participants: people,
                        group_id: None,
                        group_name: None,
                    };
                    drop(from.m.send_url_preview(&link, &targets).unwrap());
                }
                text => drop(from.send(&a[3], text)),
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        Some("file") => {
            let mut from = Party::open(&a[1], &a[2]);
            let targets = from.query(&[a[3].clone()]);
            let (data, name) = (std::fs::read(&a[4]).unwrap(), a[4].rsplit('/').next().unwrap());
            let (guid, _) = from.m.send_attachment_with_meta("", name, &data, None, Some(&a[5]), Some(&a[6]).map(String::as_str), &targets, &mmcs()).unwrap();
            println!("{guid}");
            std::thread::sleep(Duration::from_millis(200));
        }
        Some("take") => {
            let mut to = Party::open(&a[1], &a[2]);
            println!("ready");
            let until = std::time::Instant::now() + Duration::from_secs(a[4].parse().unwrap());
            while std::time::Instant::now() < until {
                let (key, cert_der) = (&to.key, &to.cert);
                let events = to.m.poll_messages_with_signer(Duration::from_millis(500), &HashMap::new(), Some(&IdSigningKey::Rsa { key, cert_der })).unwrap();
                for e in events {
                    let ReceivedEvent::Message { msg, .. } = e else { continue };
                    for (i, att) in msg.attachments.iter().enumerate() {
                        let data = to.m.download_attachment(att, &mmcs()).unwrap();
                        std::fs::write(Path::new(&a[3]).join(format!("{}-{i}", msg.id)), data).unwrap();
                    }
                    let files: Vec<Value> = msg.attachments.iter().map(|a| json!({ "name": a.name, "mimeType": a.mime_type, "uti": a.uti_type, "size": a.file_size, "width": a.width, "height": a.height })).collect();
                    println!("{}", json!({ "guid": msg.id, "text": msg.text, "attachments": files }));
                }
            }
        }
        _ => eprintln!("upstream probe | send | file | take"),
    }
}

fn probe(a: &[String]) {
    let commands = std::os::unix::net::UnixStream::connect(&a[1]).unwrap();
    let mut replies = BufReader::new(commands.try_clone().unwrap());
    let mut command = |v: Value| -> Value {
        writeln!(&commands, "{v}").unwrap();
        let mut line = String::new();
        replies.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    };
    let mut alice = Party::open(&a[0], &a[2]);
    let mut bob = Party::open(&a[0], &a[3]);
    let (alice_h, bob_h) = (alice.handle.clone(), bob.handle.clone());

    // Control: with nothing else going on, a message arrives.
    bob.send(&alice_h, "control");
    let (control, _) = alice.listen(2);

    // 1. Bob's message arrives while Alice's own lookup is waiting for its answer.
    command(json!({ "op": "query_delay", "handle": alice_h, "ms": 1000 }));
    let sender = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(300));
        bob.send(&alice_h, "during lookup");
        bob
    });
    alice.query(&[bob_h.clone()]);
    let mut bob = sender.join().unwrap();
    let alice_h = alice.handle.clone();
    let after = command(json!({ "op": "query_delay", "handle": alice_h, "ms": 0 }));
    let (during, _) = alice.listen(2);

    // 2. The same, while an upload waits for its permission.
    command(json!({ "op": "query_delay", "handle": alice_h, "ms": 1000 }));
    let targets = bob.query(&[alice_h.clone()]);
    let to = alice_h.clone();
    let sender = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(300));
        let text = IMMessage::new_text("during upload", vec![to, bob.handle.clone()], bob.handle.clone());
        bob.m.send_message_to_devices(&text, &targets).unwrap();
        bob
    });
    alice.m.send_attachment_with_meta("", "a.txt", b"content", None, None, None, &[], &mmcs()).unwrap();
    let mut bob = sender.join().unwrap();
    let uploading = command(json!({ "op": "query_delay", "handle": alice_h, "ms": 0 }));
    let (while_uploading, _) = alice.listen(2);

    // 3. A message whose sender's lookup answers nothing, just before one that can be read.
    command(json!({ "op": "unpublish", "handle": bob_h, "on": true }));
    let mut fresh = Party::open(&a[0], &a[2]);
    drop(alice);
    bob.send(&alice_h, "sender not found yet");
    let (undecodable, errors) = fresh.listen(2);
    command(json!({ "op": "unpublish", "handle": bob_h, "on": false }));
    let left = command(json!({ "op": "stats", "handle": alice_h }));
    let (later, _) = fresh.listen(2);

    println!(
        "{:#}",
        json!({
            "control": { "received": control },
            "message_during_lookup": { "received": during, "left_on_courier": after["unacked"].as_array().unwrap().len() },
            "message_during_upload": { "received": while_uploading, "left_on_courier": uploading["unacked"].as_array().unwrap().len() },
            "sender_lookup_failed": { "received": undecodable, "errors": errors, "left_on_courier": left["unacked"].as_array().unwrap().len(), "received_after_lookup_works": later },
        })
    );
}
