//! A content store on this machine, for tests, in the place of Apple's MMCS. Like the local courier it is made from
//! what imsg documents and sends, so it is no evidence about Apple's. It checks what it is given (chunk signatures,
//! MD5, order) and fails when it is told to: `Faults`.

use imsg::mmcs_proto::*;
use imsg::mmcs_upload::{compute_v1_chunk_meta, MMCS_CHUNK_SIZE};
use md5::{Digest, Md5};
use plist::{Dictionary, Value};
use prost::Message;
use serde_json::{json, Value as Json};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Error, Read, Result, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const OWNER: &str = "M-LOCAL-OWNER";
/// So that a file of some size has several containers.
const CHUNKS_IN_A_CONTAINER: usize = 2;

#[derive(Default)]
struct Target {
    chunks: Vec<Vec<u8>>,
    edge: bool,
    /// Stored, but not confirmed: MD5 and content.
    staged: Option<(Vec<u8>, Vec<u8>)>,
}

#[derive(Default)]
pub struct Store {
    port: u16,
    /// By signature, in what order which chunks.
    objects: HashMap<Vec<u8>, Vec<Vec<u8>>>,
    chunks: HashMap<Vec<u8>, Vec<u8>>,
    targets: Vec<Target>,
    containers: Vec<Vec<Vec<u8>>>,
    faults: Json,
    requests: Vec<String>,
}
pub type Shared = Arc<Mutex<Store>>;

fn dict(entries: Vec<(&str, Value)>) -> Dictionary {
    entries.into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

fn int(n: i64) -> Value {
    Value::Integer(n.into())
}

impl Store {
    /// Takes one from a counted fault.
    fn due(&mut self, fault: &str) -> bool {
        let n = self.faults[fault].as_u64().unwrap_or(0);
        if n > 0 {
            self.faults[fault] = (n - 1).into();
        }
        n > 0
    }

    fn http(&self, method: &str, path: String, headers: Vec<(&str, &str)>) -> HttpRequest {
        let headers = headers.into_iter().map(|(n, v)| http_request::Header { name: n.into(), value: v.into() }).collect();
        HttpRequest { domain: "127.0.0.1".into(), port: self.port.into(), method: method.into(), path, scheme: "http".into(), headers, ..Default::default() }
    }

    /// The answer to a client's c=150 or c=151, but for the fields every answer has.
    pub fn authorize(&mut self, command: i64, asked: &Dictionary) -> Dictionary {
        let signature = asked["mS"].as_data().unwrap().to_vec();
        assert_eq!(asked["v"].as_signed_integer(), Some(3));
        if self.due(if command == 150 { "refuse_uploads" } else { "refuse_downloads" }) {
            return dict(vec![("c", int(255)), ("s", int(5000))]);
        }
        if command == 150 {
            let put = AuthorizePut::decode(asked["cB"].as_data().unwrap()).unwrap();
            let chunks: Vec<Vec<u8>> = put.data[0].chunks.iter().map(|c| c.sig.clone()).collect();
            let missing: Vec<Vec<u8>> = chunks.iter().filter(|c| !self.chunks.contains_key(*c)).cloned().collect();
            let edge = self.faults["edge"].as_bool().unwrap_or(true);
            let mut targets = vec![];
            for part in missing.chunks(CHUNKS_IN_A_CONTAINER) {
                let headers = if edge {
                    vec![("x-apple-put-complete-at-edge-version", "2"), ("x-test", "kept"), ("Content-Length", "1")]
                } else {
                    vec![("x-test", "kept")]
                };
                targets.push(authorize_put_response::UploadTarget {
                    auth_part1: "auth-one".into(),
                    auth_part2: format!("token-{}", self.targets.len()),
                    request: Some(self.http("PUT", format!("/put/{}", self.targets.len()), headers)),
                    chunks: part
                        .iter()
                        .map(|c| authorize_put_response::upload_target::ChunkIdentifier { chunk_id: Some(c.clone()), manifest_index: None })
                        .collect(),
                });
                self.targets.push(Target { chunks: part.to_vec(), edge, staged: None });
            }
            // In another order than the file's, because nothing says that they come in that.
            targets.reverse();
            self.objects.insert(signature, chunks);
            let answer = AuthorizePutResponse { targets, confirm_data: Some(b"confirm".to_vec()), ..Default::default() };
            let address = format!("http://127.0.0.1:{}", self.port);
            return dict(vec![
                ("c", int(150)),
                ("s", int(0)),
                ("mR", Value::String(address)),
                ("mU", Value::String(OWNER.into())),
                ("cB", Value::Data(answer.encode_to_vec())),
            ]);
        }
        assert_eq!(asked["mO"].as_string(), Some(OWNER));
        if self.faults["token"] == true {
            return dict(vec![("c", int(151)), ("s", int(0)), ("mA", Value::String("a-token".into()))]);
        }
        dict(vec![("c", int(151)), ("s", int(0)), ("cB", Value::Data(self.locate(&signature).encode_to_vec()))])
    }

    fn locate(&mut self, signature: &[u8]) -> AuthorizeGetResponse {
        let known = self.objects.get(signature).filter(|o| o.iter().all(|c| self.chunks.contains_key(c)) && self.faults["expired"] != true).cloned();
        let Some(order) = known else { return AuthorizeGetResponse::default() };
        let (mut containers, mut references) = (vec![], vec![]);
        let all = order.chunks(CHUNKS_IN_A_CONTAINER).count();
        for (n, part) in order.chunks(CHUNKS_IN_A_CONTAINER).enumerate() {
            let mut offset = 0;
            let mut chunks = vec![];
            for (k, sig) in part.iter().enumerate() {
                let size = self.chunks[sig].len() as u64;
                chunks.push(container::ChunkWrapper {
                    meta: Some(container::ChunkMeta { checksum: sig.clone(), encryption_key: None, size, offset }),
                    encryption: None,
                });
                references
                    .push(authorize_get_response::body::chunk_references::ChunkReference { container_index: (all - 1 - n) as u32, chunk_index: k as u32 });
                offset += size;
            }
            let request = Some(self.http("GET", format!("/get/{}", self.containers.len()), vec![("x-test", "kept")]));
            containers.push(Container { request, auth_part1: "get-one".into(), auth_part2: "get-two".into(), chunks });
            self.containers.push(part.to_vec());
        }
        containers.reverse();
        let references =
            vec![authorize_get_response::body::ChunkReferences { file_checksum: signature.to_vec(), chunk_references: references, ..Default::default() }];
        AuthorizeGetResponse { body: Some(authorize_get_response::Body { containers, references }), ..Default::default() }
    }

    /// Takes the content of a target apart again, and keeps it if it is what was announced.
    fn keep(&mut self, target: usize, mut content: &[u8]) {
        for sig in self.targets[target].chunks.clone() {
            let (chunk, rest) = content.split_at(content.len().min(MMCS_CHUNK_SIZE));
            assert_eq!(compute_v1_chunk_meta(chunk).0.to_vec(), sig, "a chunk is not what its signature says");
            self.chunks.insert(sig, chunk.to_vec());
            content = rest;
        }
        assert!(content.is_empty());
    }

    pub fn control(&mut self, command: &Json) -> Json {
        for (k, v) in command.as_object().unwrap().iter().filter(|(k, _)| !["op", "handle"].contains(&k.as_str())) {
            if !self.faults.is_object() {
                self.faults = json!({});
            }
            self.faults[k] = v.clone();
        }
        json!({ "requests": self.requests, "objects": self.objects.len(), "stored": self.chunks.values().map(Vec::len).sum::<usize>(), "faults": self.faults })
    }
}

fn pace(store: &Shared, bytes: usize) {
    let rate = store.lock().unwrap().faults["rate"].as_f64().unwrap_or(0.0);
    if rate > 0.0 {
        std::thread::sleep(Duration::from_secs_f64(bytes as f64 / rate));
    }
}

fn answer(store: &Shared, tcp: TcpStream) -> Result<()> {
    let mut out = tcp.try_clone()?;
    let mut input = BufReader::new(tcp);
    let mut line = String::new();
    input.read_line(&mut line)?;
    let (method, path) = line.split_once(' ').map(|(m, p)| (m.to_string(), p.split(' ').next().unwrap().to_string())).ok_or(Error::other("no request"))?;
    let mut headers = HashMap::new();
    loop {
        let mut line = String::new();
        input.read_line(&mut line)?;
        let Some((k, v)) = line.trim().split_once(": ") else { break };
        headers.insert(k.to_lowercase(), v.to_string());
    }
    store.lock().unwrap().requests.push(format!("{method} {path}"));
    let length: usize = headers.get("content-length").map_or(0, |l| l.parse().unwrap());
    let cut = store.lock().unwrap().due(if method == "GET" { "cut_downloads" } else { "cut_uploads" });
    let mut body = Vec::with_capacity(length);
    let mut block = vec![0; 1 << 16];
    while body.len() < length {
        if cut && body.len() >= length / 2 {
            return Ok(());
        }
        let n = input.read(&mut block)?;
        if n == 0 {
            return Err(Error::other("the client broke off"));
        }
        body.extend(&block[..n]);
        pace(store, n);
    }
    let mut reply = |status: &str, body: &[u8]| -> Result<()> {
        write!(out, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nETag: \"an-etag\"\r\nConnection: close\r\n\r\n", body.len())?;
        for (i, part) in body.chunks(1 << 16).enumerate() {
            if cut && i * (1 << 16) >= body.len() / 2 {
                return Ok(());
            }
            out.write_all(part)?;
            pace(store, part.len());
        }
        out.flush()
    };
    if let Some(n) = path.strip_prefix("/put/").map(|n| n.parse::<usize>().unwrap()) {
        assert_eq!(headers["x-test"], "kept");
        let mut s = store.lock().unwrap();
        if s.targets[n].edge {
            let at = (0..body.len())
                .rev()
                .find(|at| body.len() - at > 4 && u32::from_be_bytes(body[*at..at + 4].try_into().unwrap()) as usize == body.len() - at - 4)
                .unwrap();
            let footer = PutFooter::decode(&body[at + 4..]).unwrap();
            assert_eq!(footer.confirm_data.as_deref(), Some(&b"confirm"[..]));
            body.truncate(at);
            if Md5::digest(&body).to_vec() != footer.md5_sum {
                drop(s);
                return reply("400 Bad Request", b"");
            }
            s.keep(n, &body);
        } else {
            s.targets[n].staged = Some((Md5::digest(&body).to_vec(), body));
        }
        drop(s);
        return reply("200 OK", b"");
    }
    if path.ends_with("/putComplete") {
        let said = ConfirmResponse::decode(body.as_slice()).unwrap().inner.remove(0);
        let mut s = store.lock().unwrap();
        let n: usize = said.token.strip_prefix("token-").unwrap().parse().unwrap();
        let (md5, content) = s.targets[n].staged.take().unwrap();
        assert_eq!((said.upload_md5, said.status, said.edge_info[0].v.as_str()), (Some(md5), 200, "\"an-etag\""));
        assert_eq!(headers["x-apple-mmcs-auth"], format!("auth-one {} token-{n}", content.len()));
        s.keep(n, &content);
        drop(s);
        return reply("200 OK", b"");
    }
    if path.ends_with("/authorizeGet") {
        let asked = AuthorizeGet::decode(body.as_slice()).unwrap().data.remove(0);
        assert_eq!(asked.token, "a-token");
        let found = store.lock().unwrap().locate(&asked.sig);
        return reply("200 OK", &found.encode_to_vec());
    }
    if let Some(n) = path.strip_prefix("/get/").map(|n| n.parse::<usize>().unwrap()) {
        assert_eq!(headers["x-apple-mmcs-auth"], "get-one get-two");
        let mut content: Vec<u8> = {
            let s = store.lock().unwrap();
            s.containers[n].iter().flat_map(|c| s.chunks[c].clone()).collect()
        };
        if store.lock().unwrap().due("corrupt") {
            let middle = content.len() / 2;
            content[middle] ^= 1;
        }
        return reply("200 OK", &content);
    }
    reply("404 Not Found", b"")
}

pub fn serve() -> Shared {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let store = Arc::new(Mutex::new(Store { port: listener.local_addr().unwrap().port(), faults: json!({}), ..Default::default() }));
    let shared = store.clone();
    std::thread::spawn(move || {
        for tcp in listener.incoming().flatten() {
            let store = store.clone();
            std::thread::spawn(move || {
                if let Err(e) = answer(&store, tcp) {
                    eprintln!("local store: {e}");
                }
            });
        }
    });
    shared
}
