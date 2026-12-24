//! A courier on this machine, for tests. It is NOT Apple's: it models what imsg documents of APNs and IDS, so what
//! passes here is evidence about the bridge and imsg, never about Apple's infrastructure.
//!
//!   local-courier init <state dir> <handle>             creates an account directory as `imsg setup` leaves it
//!   local-courier serve <socket> <state dir>...         serves those accounts; JSON-line commands on <socket>
//!
//! It delivers nothing until the client says that it is active and which topics it takes, keeps a notification until
//! it is acknowledged, and sends it again on the next connection.

#[path = "../mmcs.rs"]
mod mmcs;

use imsg::apns::*;
use imsg::messages::{gzip_compress, gzip_decompress, IdsMessageIdentity};
use imsg::ngm::NgmIdentity;
use plist::{Dictionary, Value};
use serde_json::{json, Value as Json};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::net::UnixListener;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

struct Device {
    handle: String,
    token: Vec<u8>,
    identity: Value,
    queue: Vec<Queued>,
    connected: usize,
    peak: usize,
    drop: bool,
    query_delay: Duration,
    hold: bool,
    mute_confirm: bool,
    confirm_status: Vec<i64>,
    acked: usize,
    keepalives: usize,
    unpublished: bool,
    timeless: bool,
    commands: Vec<i64>,
}

struct Queued {
    id: u32,
    topic: Vec<u8>,
    payload: Vec<u8>,
    sent_on: u64,
}

#[derive(Default)]
struct World {
    devices: Vec<Device>,
    store: mmcs::Shared,
    next: u32,
    connections: u64,
}

fn now_ns() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos() as u64
}

fn binary(d: Dictionary) -> Vec<u8> {
    let mut out = Vec::new();
    plist::to_writer_binary(&mut out, &Value::Dictionary(d)).unwrap();
    out
}

fn dict(entries: Vec<(&str, Value)>) -> Dictionary {
    entries.into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

fn init(dir: &Path, handle: &str) {
    std::fs::create_dir_all(dir).unwrap();
    let write = |name: &str, bytes: &[u8]| std::fs::write(dir.join(name), bytes).unwrap();
    let mut token = vec![0u8; 32];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut token);
    PushIdentity { key: RsaPrivateKey::generate(1024).unwrap(), cert_der: b"local".to_vec(), token }.save_json(&dir.join("push_identity.json")).unwrap();
    let mut params = rcgen::CertificateParams::new(vec!["local".into()]).unwrap();
    params.not_after = rcgen::date_time_ymd(2099, 1, 1);
    write("ids_cert.der", params.self_signed(&rcgen::KeyPair::generate().unwrap()).unwrap().der());
    write("ids_key.der", &RsaPrivateKey::generate(1024).unwrap().to_pkcs1_der());
    let id = IdsMessageIdentity::generate().unwrap();
    write("msg_ec.der", id.signing_pkcs8());
    write("msg_rsa.der", &id.encryption_pkcs1());
    NgmIdentity::generate().unwrap().save_json(&dir.join("ngm_identity.json")).unwrap();
    write("config.json", json!({ "default_handle": handle }).to_string().as_bytes());
    write(
        "device.json",
        json!({ "unique_device_id": "LOCAL", "server_friendly_description": "local", "local_user_uuid": "LOCAL", "adi_identifier": "00" })
            .to_string()
            .as_bytes(),
    );
}

fn device(dir: &Path) -> Device {
    let read = |name: &str| std::fs::read(dir.join(name)).unwrap();
    let config: Json = serde_json::from_slice(&read("config.json")).unwrap();
    let push = PushIdentity::load_json(&dir.join("push_identity.json")).unwrap().unwrap();
    let legacy = IdsMessageIdentity::from_der(&read("msg_ec.der"), &read("msg_rsa.der")).unwrap();
    let ngm = NgmIdentity::load_json(&dir.join("ngm_identity.json")).unwrap().unwrap();
    let client = dict(vec![
        ("public-message-identity-key", Value::Data(legacy.encode_public())),
        ("public-message-ngm-device-prekey-data-key", Value::Data(ngm.build_prekey_data().unwrap())),
        ("supports-emoji-tapbacks", Value::Boolean(true)),
    ]);
    Device {
        handle: config["default_handle"].as_str().unwrap().into(),
        identity: Value::Dictionary(dict(vec![
            ("push-token", Value::Data(push.token.clone())),
            ("session-token", Value::Data(b"session".to_vec())),
            ("kt-loggable-data", Value::Data(ngm.kt_loggable_data().unwrap())),
            ("client-data", Value::Dictionary(client)),
        ])),
        token: push.token,
        queue: vec![],
        connected: 0,
        peak: 0,
        drop: false,
        query_delay: Duration::ZERO,
        hold: false,
        mute_confirm: false,
        confirm_status: vec![],
        acked: 0,
        keepalives: 0,
        unpublished: false,
        timeless: false,
        commands: vec![],
    }
}

impl World {
    fn enqueue(&mut self, token: &[u8], topic: Vec<u8>, payload: Vec<u8>) -> bool {
        self.next += 1;
        let id = self.next;
        let Some(d) = self.devices.iter_mut().find(|d| d.token == token) else { return false };
        d.queue.push(Queued { id, topic, payload, sent_on: 0 });
        true
    }

    /// A client's message on the Madrid topic: a lookup, or something for other devices.
    fn receive(&mut self, from: usize, topic: Vec<u8>, payload: &[u8]) -> Option<(Duration, Vec<u8>)> {
        let d = plist::from_bytes::<Value>(payload).unwrap().into_dictionary().unwrap();
        let command = d["c"].as_signed_integer().unwrap();
        let sender = self.devices[from].token.clone();
        self.devices[from].commands.push(command);
        if command == 96 {
            let body = gzip_decompress(d["b"].as_data().unwrap()).unwrap();
            let asked: Value = plist::from_bytes(&body).unwrap();
            let mut results = Dictionary::new();
            for uri in asked.as_dictionary().unwrap()["uris"].as_array().unwrap() {
                let uri = uri.as_string().unwrap();
                let ids = self.devices.iter().filter(|x| x.handle == uri && !x.unpublished).map(|x| x.identity.clone()).collect();
                results.insert(uri.into(), Value::Dictionary(dict(vec![("identities", Value::Array(ids))])));
            }
            let body = gzip_compress(&binary(dict(vec![("status", Value::Integer(0.into())), ("results", Value::Dictionary(results))]))).unwrap();
            let reply = binary(dict(vec![("c", Value::Integer(97.into())), ("U", d["U"].clone()), ("b", Value::Data(body))]));
            return Some((self.devices[from].query_delay, reply));
        }
        if let 150 | 151 = command {
            let mut reply = self.store.lock().unwrap().authorize(command, &d);
            reply.insert("i".into(), d["i"].clone());
            return Some((self.devices[from].query_delay, binary(reply)));
        }
        for target in d.get("dtl").and_then(Value::as_array).into_iter().flatten() {
            let target = target.as_dictionary().unwrap();
            let mut out = dict(vec![
                ("c", d["c"].clone()),
                ("U", d["U"].clone()),
                ("sP", d["sP"].clone()),
                ("t", Value::Data(sender.clone())),
                ("e", Value::Integer(now_ns().into())),
            ]);
            for key in ["E", "P", "D"] {
                if let Some(v) = target.get(key) {
                    out.insert(key.into(), v.clone());
                }
            }
            let to = target["t"].as_data().unwrap();
            if self.devices.iter().any(|x| x.token == to && x.timeless) {
                out.remove("e");
            }
            self.enqueue(to, topic.clone(), binary(out));
        }
        let me = &mut self.devices[from];
        if !me.mute_confirm {
            let status = if me.confirm_status.is_empty() { 0 } else { me.confirm_status.remove(0) };
            let confirm = binary(dict(vec![("c", Value::Integer(255.into())), ("U", d["U"].clone()), ("s", Value::Integer(status.into()))]));
            self.enqueue(&sender, topic, confirm);
        }
        None
    }
}

#[derive(Debug)]
struct AnyClient;

impl rustls::server::danger::ClientCertVerifier for AnyClient {
    fn root_hint_subjects(&self) -> &[rustls::DistinguishedName] {
        &[]
    }
    fn verify_client_cert(
        &self,
        _: &rustls::pki_types::CertificateDer<'_>,
        _: &[rustls::pki_types::CertificateDer<'_>],
        _: rustls::pki_types::UnixTime,
    ) -> Result<rustls::server::danger::ClientCertVerified, rustls::Error> {
        Ok(rustls::server::danger::ClientCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        _: &[u8],
        _: &rustls::pki_types::CertificateDer<'_>,
        _: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }
    fn verify_tls13_signature(
        &self,
        _: &[u8],
        _: &rustls::pki_types::CertificateDer<'_>,
        _: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }
    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        vec![rustls::SignatureScheme::RSA_PSS_SHA256, rustls::SignatureScheme::RSA_PKCS1_SHA256]
    }
}

type Tls = rustls::StreamOwned<rustls::ServerConnection, TcpStream>;

struct Client {
    tls: Tls,
    recv: RecvCache,
    send: SendCache,
}

impl Client {
    fn write(&mut self, command: u8, attrs: &[(PackedKey, PackedValue)]) -> std::io::Result<()> {
        let wire = pack_encode_with_cache(command, attrs, &mut self.send);
        self.tls.write_all(&wire)?;
        self.tls.flush()
    }

    fn read(&mut self, wait: Duration) -> std::io::Result<Option<Packet>> {
        self.tls.sock.set_read_timeout(Some(wait))?;
        let mut head = [0u8; 1];
        match self.tls.read(&mut head) {
            Ok(0) => return Err(std::io::ErrorKind::UnexpectedEof.into()),
            Ok(_) => {}
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => return Ok(None),
            Err(e) => return Err(e),
        }
        self.tls.sock.set_read_timeout(Some(Duration::from_secs(10)))?;
        let mut wire = head.to_vec();
        let mut byte = |wire: &mut Vec<u8>| -> std::io::Result<u8> {
            let mut b = [0u8; 1];
            self.tls.read_exact(&mut b)?;
            wire.push(b[0]);
            Ok(b[0])
        };
        let mut len = byte(&mut wire)? as usize;
        if len == 255 {
            let mut shift = 0;
            loop {
                let b = byte(&mut wire)?;
                len += ((b & 0x7f) as usize) << shift;
                shift += 7;
                if b & 0x80 == 0 {
                    break;
                }
            }
        }
        let start = wire.len();
        wire.resize(start + len, 0);
        self.tls.read_exact(&mut wire[start..])?;
        Ok(Some(pack_decode_packet(&wire, &mut self.recv).unwrap()))
    }
}

fn f(id: u8, v: PackedValue) -> (PackedKey, PackedValue) {
    (PackedKey::from_field_id(id), v)
}

fn client(world: Arc<Mutex<World>>, config: Arc<rustls::ServerConfig>, tcp: TcpStream) -> std::io::Result<()> {
    let _ = tcp.set_nodelay(true);
    let conn = rustls::ServerConnection::new(config).unwrap();
    let mut c = Client { tls: rustls::StreamOwned::new(conn, tcp), recv: RecvCache::new(DEFAULT_CACHE_LIMIT), send: SendCache::new(0) };
    let hello = c.read(Duration::from_secs(10))?.ok_or(std::io::ErrorKind::TimedOut)?;
    assert_eq!(hello.command, CMD_CONNECT);
    let token = hello.get_bytes(1).unwrap_or_default().to_vec();
    let (me, connection) = {
        let mut w = world.lock().unwrap();
        w.connections += 1;
        let n = w.connections;
        let Some(me) = w.devices.iter().position(|d| d.token == token) else { return Ok(()) };
        w.devices[me].connected += 1;
        w.devices[me].peak = w.devices[me].peak.max(w.devices[me].connected);
        w.devices[me].drop = false;
        (me, n)
    };
    let result = (|| {
        c.write(CMD_CONNECT_ACK, &[f(1, PackedValue::Int(0)), f(3, PackedValue::Bytes(token.clone()))])?;
        let mut replies: Vec<(std::time::Instant, Vec<u8>, Vec<u8>)> = vec![];
        let (mut active, mut topics) = (false, Vec::<Vec<u8>>::new());
        loop {
            let mut send = vec![];
            {
                let mut w = world.lock().unwrap();
                let now = std::time::Instant::now();
                let (due, later): (Vec<_>, Vec<_>) = replies.drain(..).partition(|r| r.0 <= now && !w.devices[me].hold);
                replies = later;
                let next = &mut w.next;
                for (_, topic, payload) in due {
                    *next += 1;
                    send.push((*next, topic, payload));
                }
                let d = &mut w.devices[me];
                if d.drop {
                    return Ok(());
                }
                // Waiting messages first: a lookup's answer comes after them.
                let mut waiting: Vec<_> = d
                    .queue
                    .iter_mut()
                    .filter(|q| active && topics.contains(&q.topic) && q.sent_on != connection)
                    .map(|q| {
                        q.sent_on = connection;
                        (q.id, q.topic.clone(), q.payload.clone())
                    })
                    .collect();
                waiting.append(&mut send);
                send = waiting;
            }
            for (id, topic, payload) in send {
                c.write(
                    CMD_MESSAGE,
                    &[
                        f(1, PackedValue::Bytes(token.clone())),
                        f(2, PackedValue::Bytes(topic)),
                        f(3, PackedValue::Bytes(payload)),
                        f(4, PackedValue::Bytes(id.to_be_bytes().to_vec())),
                    ],
                )?;
            }
            let Some(p) = c.read(Duration::from_millis(10))? else { continue };
            match p.command {
                CMD_MESSAGE => {
                    let topic = p.get_bytes(1).unwrap().to_vec();
                    let payload = p.get_bytes(3).unwrap().to_vec();
                    c.write(CMD_ACK, &[f(4, PackedValue::Int(p.get_u32(4).unwrap().into())), f(8, PackedValue::Int(0))])?;
                    if let Some((delay, reply)) = world.lock().unwrap().receive(me, topic.clone(), &payload) {
                        replies.push((std::time::Instant::now() + delay, topic, reply));
                    }
                }
                CMD_ACK => {
                    let id = p.get_u32(4).unwrap();
                    let d = &mut world.lock().unwrap().devices[me];
                    let before = d.queue.len();
                    d.queue.retain(|q| q.id != id);
                    d.acked += before - d.queue.len();
                }
                CMD_SET_STATE => active = p.get_u32(1) == Some(1),
                CMD_FILTER_TOPICS => {
                    topics = p
                        .attrs
                        .iter()
                        .filter(|(k, _)| *k == PackedKey::from_field_id(2))
                        .filter_map(|(_, v)| if let PackedValue::Bytes(b) = v { Some(b.clone()) } else { None })
                        .collect();
                }
                CMD_KEEPALIVE => {
                    world.lock().unwrap().devices[me].keepalives += 1;
                    c.write(CMD_KEEPALIVE_ACK, &[])?;
                }
                _ => {}
            }
        }
    })();
    world.lock().unwrap().devices[me].connected -= 1;
    result
}

fn control(world: &Mutex<World>, command: &Json) -> Json {
    let mut w = world.lock().unwrap();
    if command["op"] == "store" {
        return w.store.lock().unwrap().control(command);
    }
    let handle = command["handle"].as_str().unwrap_or_default();
    let Some(i) = w.devices.iter().position(|d| d.handle == handle) else { return json!({ "error": "unknown handle" }) };
    let d = &mut w.devices[i];
    match command["op"].as_str().unwrap_or_default() {
        "query_delay" => d.query_delay = Duration::from_millis(command["ms"].as_u64().unwrap()),
        "hold" => d.hold = command["on"].as_bool().unwrap(),
        "drop" => d.drop = true,
        "mute_confirm" => d.mute_confirm = command["on"].as_bool().unwrap(),
        "confirm_with" => d.confirm_status.push(command["status"].as_i64().unwrap()),
        // Another iOS or macOS, which shows Apple's six reactions only.
        "older" => {
            if let Some(client) = d.identity.as_dictionary_mut().and_then(|i| i.get_mut("client-data")).and_then(Value::as_dictionary_mut) {
                client.remove("supports-emoji-tapbacks");
            }
        }
        "unpublish" => d.unpublished = command["on"].as_bool().unwrap(),
        "timeless" => d.timeless = command["on"].as_bool().unwrap(),
        // A failure, in the fields that imsg reads of one. Nothing in imsg makes them, so their meaning is not tested here.
        "undeliverable" => {
            let token = d.token.clone();
            let mut failure = dict(vec![
                ("c", Value::Integer(120.into())),
                ("fU", Value::Data(imsg::messages::parse_uuid_bytes(command["guid"].as_str().unwrap()).unwrap().to_vec())),
                ("fR", Value::Integer(command["status"].as_i64().unwrap().into())),
                ("fRM", Value::String("local".into())),
                ("e", Value::Integer(now_ns().into())),
            ]);
            if let Some(from) = command["from"].as_str() {
                let theirs = w.devices.iter().find(|x| x.handle == from).unwrap().token.clone();
                failure.insert("sP".into(), Value::String(from.into()));
                failure.insert("t".into(), Value::Data(theirs));
            }
            w.enqueue(&token, topic_hash("com.apple.madrid").to_vec(), binary(failure));
            return json!({ "ok": true });
        }
        // What Apple would do if an acknowledgment were lost: the same notification again.
        "replay" => {
            let payload = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, command["payload"].as_str().unwrap()).unwrap();
            let token = d.token.clone();
            let topic = command["topic"].as_str().unwrap_or("com.apple.madrid");
            w.enqueue(&token, topic_hash(topic).to_vec(), payload);
            return json!({ "ok": true });
        }
        // Apple's "taken" for something this account sent, which another device got as `payload`.
        "confirm_late" => {
            let payload = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, command["payload"].as_str().unwrap()).unwrap();
            let sent = plist::from_bytes::<Value>(&payload).unwrap().into_dictionary().unwrap();
            let confirm = binary(dict(vec![("c", Value::Integer(255.into())), ("U", sent["U"].clone()), ("s", Value::Integer(0.into()))]));
            let token = d.token.clone();
            w.enqueue(&token, topic_hash("com.apple.madrid").to_vec(), confirm);
            return json!({ "ok": true });
        }
        "stats" => {}
        other => return json!({ "error": format!("unknown op {other}") }),
    }
    let b64 = |b: &[u8]| base64::Engine::encode(&base64::engine::general_purpose::STANDARD, b);
    json!({ "connected": d.connected, "peak": d.peak, "acked": d.acked, "keepalives": d.keepalives, "commands": d.commands, "unacked": d.queue.iter().map(|q| b64(&q.payload)).collect::<Vec<_>>() })
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("init") => init(Path::new(&args[1]), &args[2]),
        Some("serve") => {
            let world =
                Arc::new(Mutex::new(World { devices: args[2..].iter().map(|p| device(Path::new(p))).collect(), store: mmcs::serve(), ..Default::default() }));
            let key = rustls::pki_types::PrivateKeyDer::Pkcs8(webpki_roots::COURIER_KEY.to_vec().into());
            #[allow(deprecated)] // imsg uses the same one.
            let mut tls = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_client_cert_verifier(Arc::new(AnyClient))
                .with_single_cert(vec![webpki_roots::COURIER_CERT.to_vec().into()], key)
                .unwrap();
            tls.alpn_protocols = vec![APNS_ALPN_PACK_V1.into()];
            let tls = Arc::new(tls);
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let commands = UnixListener::bind(&args[1]).unwrap();
            println!("{}", listener.local_addr().unwrap());
            {
                let world = world.clone();
                std::thread::spawn(move || {
                    for conn in commands.incoming() {
                        let (conn, world) = (conn.unwrap(), world.clone());
                        std::thread::spawn(move || {
                            let mut out = conn.try_clone().unwrap();
                            for line in BufReader::new(conn).lines().map_while(Result::ok) {
                                let answer = control(&world, &serde_json::from_str(&line).unwrap());
                                if writeln!(out, "{answer}").is_err() {
                                    return;
                                }
                            }
                        });
                    }
                });
            }
            for tcp in listener.incoming() {
                let (world, tls) = (world.clone(), tls.clone());
                std::thread::spawn(move || {
                    if let Err(e) = client(world, tls, tcp.unwrap()) {
                        if e.kind() != std::io::ErrorKind::UnexpectedEof {
                            eprintln!("local courier: {e}");
                        }
                    }
                });
            }
        }
        _ => eprintln!("local-courier init <state dir> <handle> | serve <socket> <state dir>..."),
    }
}
