//! Attachment content, to and from Apple's content store (MMCS), on threads of their own and a chunk at a time.
//!
//! imsg can do both, but it waits on the connection for Apple's permission, and acknowledges and drops every message
//! that arrives meanwhile (README.md). So the loop asks for the permission (`Ask`), like for everything else, and only
//! HTTP happens here. The formats, the keys, the signatures and which hosts are Apple's come from imsg.

use crate::inbox::private;
use crate::seal::{hex, unhex};
use imsg::message_ops::AttachmentXml;
use imsg::mmcs::{aes256_ctr_crypt, authorize_get, build_container_url, validate_apple_mmcs_url};
use imsg::mmcs_proto::{authorize_put_response::UploadTarget, confirm_response, *};
use imsg::mmcs_upload::*;
use md5::Md5;
use plist::{Dictionary, Value as P};
use prost::Message;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use sha2::Sha256;
use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{Error, Read, Write};
use std::os::unix::fs::FileExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// How much is read and written at a time. A multiple of the cipher's block.
const BLOCK: usize = 1 << 20;
const TYPE: &str = "application/vnd.com.apple.me.ubchunk+protobuf";
const PLIST_SHA256: &str = "fvj0Y/Ybu1pq0r4NxXw3eP51exujUkEAd7LllbkTdK8=";
/// Tried again after these many seconds, asking Apple anew each time, which then wants only what it lacks.
const UPLOAD_AGAIN: [u64; 2] = [1, 5];

/// Why a transfer failed: a code of the protocol, and what happened, without addresses or keys.
#[derive(Debug)]
pub struct Fault(pub &'static str, pub String);
type Result<T> = std::result::Result<T, Fault>;

fn net(what: &str) -> impl Fn(ureq::Error) -> Fault + '_ {
    move |e| match e {
        ureq::Error::Status(status, _) => Fault("unavailable", format!("{what}: status {status}")),
        ureq::Error::Transport(t) => Fault("unavailable", format!("{what}: {}", t.kind())),
    }
}
fn disk(e: Error) -> Fault {
    Fault("disk", e.to_string())
}
fn odd(what: &str) -> Fault {
    Fault("unavailable", format!("Apple's answer was not understood: {what}"))
}

/// Asks Apple for something on the account's connection and waits for the answer.
pub type Ask<'a> = &'a dyn Fn(Dictionary) -> Result<Dictionary>;

pub struct Store {
    agent: ureq::Agent,
    cfg: MmcsConfig,
    stop: &'static AtomicBool,
}

/// A file of this machine, to be sent.
pub struct Outgoing {
    pub path: std::path::PathBuf,
    pub name: String,
    pub mime: Option<String>,
    pub size: u64,
    pub sha256: String,
}

fn crypt(key: &[u8; 32], at: u64, data: &[u8]) -> Vec<u8> {
    let into = (at % 16) as usize;
    let iv = u128::from(at / 16).to_be_bytes();
    if into == 0 {
        return aes256_ctr_crypt(key, &iv, data);
    }
    let mut padded = vec![0; into];
    padded.extend(data);
    aes256_ctr_crypt(key, &iv, &padded).split_off(into)
}

fn signature(sealed: Sha1) -> Vec<u8> {
    [&[0x81], sealed.finalize().as_slice()].concat()
}

fn request(entries: Vec<(&str, P)>) -> Dictionary {
    entries.into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

/// What an attachment is made of, sealed, when it is read again while it is sent.
struct Body<'a> {
    file: &'a File,
    key: &'a [u8; 32],
    parts: VecDeque<(u64, usize)>,
    /// Goes after the content, with its checksum, when Apple wants the two together.
    footer: Option<PutFooter>,
    md5: Md5,
    out: Vec<u8>,
    given: usize,
    stop: &'static AtomicBool,
}

fn framed(footer: &PutFooter) -> Vec<u8> {
    let footer = footer.encode_to_vec();
    [&(footer.len() as u32).to_be_bytes()[..], &footer].concat()
}

impl Read for Body<'_> {
    fn read(&mut self, into: &mut [u8]) -> std::io::Result<usize> {
        if self.given == self.out.len() {
            if self.stop.load(Ordering::Relaxed) {
                return Err(Error::other("the bridge is stopping"));
            }
            self.given = 0;
            if let Some((at, size)) = self.parts.pop_front() {
                let now = size.min(BLOCK);
                if now < size {
                    self.parts.push_front((at + now as u64, size - now));
                }
                let mut plain = vec![0; now];
                self.file.read_exact_at(&mut plain, at)?;
                self.out = crypt(self.key, at, &plain);
                self.md5.update(&self.out);
            } else if let Some(mut footer) = self.footer.take() {
                footer.md5_sum = self.md5.clone().finalize().to_vec();
                self.out = framed(&footer);
            } else {
                self.out.clear();
            }
        }
        let n = into.len().min(self.out.len() - self.given);
        into[..n].copy_from_slice(&self.out[self.given..self.given + n]);
        self.given += n;
        Ok(n)
    }
}

/// Where one chunk is in a container, and where it goes.
struct Piece {
    from: u64,
    size: u64,
    to: u64,
    checksum: Vec<u8>,
}

impl Store {
    /// `local`: the stand-in for Apple's servers on this machine may be spoken to without TLS. Nothing else ever is.
    pub fn new(client_info: String, local: bool, stop: &'static AtomicBool) -> Self {
        let ua = imsg::ids::device_ua();
        // imsg's own agent ends a request after 60 seconds however well it is going. This one ends it when nothing moves.
        let idle = Duration::from_secs(30);
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(15))
            .timeout_read(idle)
            .timeout_write(idle)
            .redirects(0)
            .tls_config(imsg::tls::apple_tls_config())
            .build();
        let cfg = MmcsConfig { mme_client_info: client_info, user_agent: format!("IMTransferAgent/1000 {ua}"), mini_ua: ua, allow_insecure_http: local };
        Store { agent, cfg, stop }
    }

    fn going(&self) -> Result<()> {
        if self.stop.load(Ordering::Relaxed) {
            return Err(Fault("stopping", "the bridge is stopping".into()));
        }
        Ok(())
    }

    // ── Up ───────────────────────────────────────────────────────────────────────────────────────

    /// Seals a file and stores it with Apple. What comes back goes into the message, and until then nobody can find it.
    pub fn upload(&self, out: &Outgoing, ask: Ask) -> Result<AttachmentXml> {
        let mut key = [0; 32];
        File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut key)).map_err(disk)?;
        let file = File::open(&out.path).map_err(disk)?;
        let (mut plain, mut sealed) = (Sha256::new(), Sha1::new_with_prefix(FILE_SIG_SALTS));
        let (mut chunks, mut size, mut image) = (vec![], 0, None);
        loop {
            self.going()?;
            let mut chunk = Vec::new();
            (&file).take(MMCS_CHUNK_SIZE as u64).read_to_end(&mut chunk).map_err(disk)?;
            if chunk.is_empty() {
                break;
            }
            if size == 0 {
                image = parse_image_dimensions(&chunk);
            }
            plain.update(&chunk);
            let chunk = crypt(&key, size, &chunk);
            sealed.update(&chunk);
            let (sig, chunk_key) = compute_v1_chunk_meta(&chunk);
            chunks.push(PreparedChunk { data: vec![], sig: sig.to_vec(), key: chunk_key.to_vec(), size: chunk.len() as u32 });
            size += chunk.len() as u64;
        }
        if size != out.size || hex(&plain.finalize()) != out.sha256 {
            return Err(Fault("invalid", "the file is not the one that was described".into()));
        }
        let prepared = PreparedAttachment { ciphertext: vec![], file_sig: signature(sealed), chunks, decryption_key: key, size: size as usize };
        let mut again = UPLOAD_AGAIN.iter();
        let (url, owner) = loop {
            match self.put(&prepared, &file, ask) {
                Err(Fault("unavailable", why)) => {
                    let Some(wait) = again.next() else { return Err(Fault("unavailable", why)) };
                    eprintln!("an upload failed and is tried again: {why}");
                    std::thread::sleep(Duration::from_secs(*wait));
                    self.going()?;
                }
                other => break other?,
            }
        };
        Ok(AttachmentXml {
            name: out.name.clone(),
            mmcs_url: url,
            mmcs_owner: owner,
            signature: prepared.file_sig.clone(),
            decryption_key: key,
            file_size: size,
            uti_type: Some(uti(out.mime.as_deref().unwrap_or_default()).into()),
            mime_type: out.mime.clone(),
            width: image.map(|i| i.0.into()),
            height: image.map(|i| i.1.into()),
            ..Default::default()
        })
    }

    fn put(&self, prepared: &PreparedAttachment, file: &File, ask: Ask) -> Result<(String, String)> {
        let mut wanted = build_authorize_put_v1(prepared, "");
        wanted.data.iter_mut().for_each(|d| d.token = None);
        let headers = format!(
            "x-apple-mmcs-proto-version:5.0\nx-apple-mmcs-plist-sha256:{PLIST_SHA256}\nx-apple-mmcs-plist-version:v1.0\nx-mme-client-info:{}\n",
            self.cfg.mme_client_info
        );
        let reply = ask(request(vec![
            ("c", P::Integer(150.into())),
            ("v", P::Integer(3.into())),
            ("ua", P::String(self.cfg.mini_ua.clone())),
            ("mL", P::Integer((prepared.size as u64).into())),
            ("mS", P::Data(prepared.file_sig.clone())),
            ("cV", P::Integer(2.into())),
            ("cH", P::String(headers)),
            ("cB", P::Data(wanted.encode_to_vec())),
        ]))?;
        let text = |k: &str| reply.get(k).and_then(P::as_string).ok_or_else(|| odd("no address"));
        let owner = text("mU")?.to_string();
        let url = format!("{}/{owner}", text("mR")?.trim_end_matches('/'));
        if owner.is_empty() || !owner.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.:=+".contains(&b)) || owner.contains("..") {
            return Err(odd("its owner"));
        }
        validate_apple_mmcs_url(&url, self.cfg.allow_insecure_http).map_err(|_| odd("not an address of Apple's"))?;
        let targets = AuthorizePutResponse::decode(reply.get("cB").and_then(P::as_data).ok_or_else(|| odd("no targets"))?).map_err(|_| odd("its targets"))?;
        // No targets: Apple has all of it already.
        for target in &targets.targets {
            self.put_target(prepared, file, target, targets.confirm_data.clone(), &url, &owner)?;
        }
        Ok((url, owner))
    }

    fn put_target(&self, prepared: &PreparedAttachment, file: &File, target: &UploadTarget, confirm: Option<Vec<u8>>, url: &str, owner: &str) -> Result<()> {
        let http = target.request.as_ref().ok_or_else(|| odd("a target without a request"))?;
        let address = build_container_url(http, self.cfg.allow_insecure_http).map_err(|_| odd("not an address of Apple's"))?;
        let mut parts = VecDeque::new();
        for wanted in &target.chunks {
            let i = prepared.chunks.iter().position(|c| Some(&c.sig) == wanted.chunk_id.as_ref()).ok_or_else(|| odd("a chunk that is not ours"))?;
            parts.push_back(((i * MMCS_CHUNK_SIZE) as u64, prepared.chunks[i].size as usize));
        }
        let content: usize = parts.iter().map(|p| p.1).sum();
        let edge = http.headers.iter().any(|h| h.name.eq_ignore_ascii_case("x-apple-put-complete-at-edge-version") && h.value == "2");
        let footer = edge.then(|| PutFooter { md5_sum: vec![0; 16], confirm_data: confirm.clone() });
        let length = content + footer.as_ref().map_or(0, |f| framed(f).len());
        let mut body = Body { file, key: &prepared.decryption_key, parts, footer, md5: Md5::new(), out: vec![], given: 0, stop: self.stop };
        let method = if http.method.is_empty() { "PUT" } else { &http.method };
        let mut put = self.agent.request(method, &address).set("User-Agent", &self.cfg.user_agent).set("X-Apple-Request-UUID", &random());
        for h in http.headers.iter().filter(|h| plain_header(h) && !h.name.eq_ignore_ascii_case("content-length")) {
            put = put.set(&h.name, &h.value);
        }
        let done = put.set("Content-Length", &length.to_string()).send(&mut body).map_err(net("storing the content"))?;
        if edge {
            return Ok(());
        }
        let edge_info = [("Etag", done.header("ETag")), ("x-apple-edge-info", done.header("x-apple-edge-info"))];
        let confirmation = ConfirmResponse {
            inner: vec![confirm_response::Request {
                url: address,
                status: done.status().into(),
                edge_info: edge_info.iter().filter_map(|(n, v)| Some(confirm_response::request::Metric { n: n.to_string(), v: (*v)?.into() })).collect(),
                upload_md5: Some(body.md5.finalize().to_vec()),
                token: target.auth_part2.clone(),
                ..Default::default()
            }],
            confirm_data: confirm,
        };
        self.agent
            .post(&format!("{url}/putComplete"))
            .set("Content-Type", TYPE)
            .set("Accept", TYPE)
            .set("X-Apple-Request-UUID", &random())
            .set("X-Apple-mme-dsid", owner)
            .set("X-Apple-mmcs-Proto-Version", "5.0")
            .set("X-Apple-mmcs-Plist-Version", "v1.0")
            .set("X-Apple-mmcs-Plist-Sha256", PLIST_SHA256)
            .set("X-MMe-Client-Info", &self.cfg.mme_client_info)
            .set("X-Apple-mmcs-DataClass", "com.apple.Dataclass.Messenger")
            .set("X-Apple-mmcs-Auth", &format!("{} {content} {}", target.auth_part1, target.auth_part2))
            .set("Accept-Language", "en-us")
            .set("User-Agent", &self.cfg.user_agent)
            .send_bytes(&confirmation.encode_to_vec())
            .map_err(net("completing the upload"))?;
        Ok(())
    }

    // ── Down ─────────────────────────────────────────────────────────────────────────────────────

    /// Fetches the content of an attachment into `into`, which exists only once all of it is there and is what the
    /// sender signed. An interrupted download goes on from the containers it has. Returns the SHA-256 of the content.
    pub fn download(&self, sealed: &Value, max: u64, into: &Path, ask: Ask) -> Result<(u64, String)> {
        let field = |k: &str| sealed[k].as_str().unwrap_or_default();
        let (url, owner, signed) = (field("url"), field("owner"), unhex(field("signature")));
        let Ok(key) = <[u8; 32]>::try_from(unhex(field("key"))) else { return Err(Fault("unsupported", "the attachment has no key".into())) };
        if signed.first() != Some(&0x81) || signed.len() != 21 || key == [0; 32] {
            let kind = signed.first().copied().unwrap_or_default();
            return Err(Fault("unsupported", format!("the attachment is sealed in a way this version does not know ({kind:#04x}, {} bytes)", signed.len())));
        }
        validate_apple_mmcs_url(url, self.cfg.allow_insecure_http).map_err(|_| Fault("unsupported", "the attachment is not in Apple's store".into()))?;
        let reply = ask(request(vec![
            ("c", P::Integer(151.into())),
            ("cV", P::Integer(0.into())),
            ("mO", P::String(owner.into())),
            ("mR", P::String(url.into())),
            ("mS", P::Data(signed.clone())),
            ("ua", P::String(self.cfg.mini_ua.clone())),
            ("v", P::Integer(3.into())),
        ]))?;
        let part = into.with_extension("part");
        let file = private().read(true).write(true).create(true).open(&part).map_err(disk)?;
        let size = if let Some(found) = reply.get("cB").and_then(P::as_data) {
            self.fetch(&AuthorizeGetResponse::decode(found).map_err(|_| odd("where the content is"))?, &file, sealed["size"].as_u64(), max)?
        } else {
            let text = |k: &str| reply.get(k).and_then(P::as_string);
            let token = text("mA").or(text("mT")).ok_or_else(|| odd("no token"))?;
            let owner = text("mU").unwrap_or(owner);
            let found = authorize_get(&self.agent, &self.cfg, url, owner, &signed, token, 81)
                .map_err(|_| Fault("unavailable", "Apple did not say where the content is".into()))?;
            self.fetch(&found, &file, sealed["size"].as_u64(), max)?
        };
        file.set_len(size).map_err(disk)?;

        let open = into.with_extension("open");
        let mut out = private().write(true).create(true).truncate(true).open(&open).map_err(disk)?;
        let (mut plain, mut sum) = (Sha256::new(), Sha1::new_with_prefix(FILE_SIG_SALTS));
        let mut block = vec![0; BLOCK];
        let mut at = 0;
        while at < size {
            self.going()?;
            let n = (size - at).min(BLOCK as u64) as usize;
            file.read_exact_at(&mut block[..n], at).map_err(disk)?;
            sum.update(&block[..n]);
            let open = crypt(&key, at, &block[..n]);
            plain.update(&open);
            out.write_all(&open).map_err(disk)?;
            at += n as u64;
        }
        let whole = signature(sum) == signed;
        // Not needed any more, or not worth going on from.
        fs::remove_file(&part).map_err(disk)?;
        if !whole {
            let _ = fs::remove_file(&open);
            return Err(Fault("corrupt", "the content is not what the sender signed".into()));
        }
        out.sync_all().and_then(|()| fs::rename(&open, into)).map_err(disk)?;
        Ok((size, hex(&plain.finalize())))
    }

    /// Fetches the sealed content, container by container. Returns its size.
    fn fetch(&self, found: &AuthorizeGetResponse, file: &File, claimed: Option<u64>, max: u64) -> Result<u64> {
        let body = found.body.as_ref().ok_or_else(|| Fault("unavailable", "Apple no longer has the content".into()))?;
        let order = body.references.first().ok_or_else(|| Fault("unavailable", "Apple no longer has the content".into()))?;
        let mut plans: Vec<Vec<Piece>> = body.containers.iter().map(|_| vec![]).collect();
        let mut size = 0u64;
        for r in &order.chunk_references {
            let (c, k) = (r.container_index as usize, r.chunk_index as usize);
            let chunk = body.containers.get(c).and_then(|c| c.chunks.get(k)).ok_or_else(|| odd("a chunk that is not there"))?;
            let meta = chunk.meta.clone().unwrap_or_default();
            let (from, length) = chunk.encryption.as_ref().map_or((meta.offset, meta.size), |e| (e.offset.into(), e.size.into()));
            plans[c].push(Piece { from, size: length, to: size, checksum: meta.checksum });
            size = size.saturating_add(length);
            if size > max {
                return Err(Fault("too_large", format!("the content is larger than {max} bytes")));
            }
        }
        if claimed.is_some_and(|c| c > 0 && c != size) {
            return Err(Fault("corrupt", "the content has another size than the sender said".into()));
        }
        for (container, mut plan) in body.containers.iter().zip(plans) {
            plan.sort_by_key(|p| p.from);
            if !plan.iter().all(|p| self.have(file, p)) {
                self.fetch_container(container, &plan, file)?;
            }
        }
        file.sync_all().map_err(disk)?;
        Ok(size)
    }

    /// Whether an earlier attempt brought this chunk.
    fn have(&self, file: &File, p: &Piece) -> bool {
        let mut sum = Sha256::new();
        let mut block = vec![0; BLOCK];
        let (mut at, end) = (p.to, p.to + p.size);
        if p.checksum.len() != 21 || file.metadata().map_or(0, |m| m.len()) < end {
            return false;
        }
        while at < end {
            let n = (end - at).min(BLOCK as u64) as usize;
            if file.read_exact_at(&mut block[..n], at).is_err() {
                return false;
            }
            sum.update(&block[..n]);
            at += n as u64;
        }
        Sha256::digest(sum.finalize())[..20] == p.checksum[1..]
    }

    fn fetch_container(&self, container: &Container, plan: &[Piece], file: &File) -> Result<()> {
        let http = container.request.as_ref().ok_or_else(|| odd("a container without a request"))?;
        let address = build_container_url(http, self.cfg.allow_insecure_http).map_err(|_| odd("not an address of Apple's"))?;
        let method = if http.method.is_empty() { "GET" } else { &http.method };
        let mut get = self.agent.request(method, &address).set("User-Agent", &self.cfg.user_agent);
        for h in http.headers.iter().filter(|h| plain_header(h)) {
            get = get.set(&h.name, &h.value);
        }
        let auth = [container.auth_part1.as_str(), &container.auth_part2].join(" ");
        if !auth.trim().is_empty() {
            get = get.set("X-Apple-mmcs-Auth", auth.trim());
        }
        let mut content = get.call().map_err(net("fetching the content"))?.into_reader();
        let mut block = vec![0; 1 << 16];
        let mut at = 0u64;
        let short = |_| Fault("unavailable", "fetching the content: it broke off".into());
        for p in plan {
            if p.from < at {
                return Err(odd("chunks that overlap"));
            }
            let skipped = std::io::copy(&mut content.by_ref().take(p.from - at), &mut std::io::sink()).map_err(short)?;
            if skipped != p.from - at {
                return Err(short(Error::other("")));
            }
            let mut left = p.size;
            while left > 0 {
                self.going()?;
                let n = left.min(block.len() as u64) as usize;
                content.read_exact(&mut block[..n]).map_err(short)?;
                file.write_all_at(&block[..n], p.to + p.size - left).map_err(disk)?;
                left -= n as u64;
            }
            at = p.from + p.size;
        }
        Ok(())
    }
}

fn plain_header(h: &http_request::Header) -> bool {
    !h.name.is_empty() && !h.name.eq_ignore_ascii_case("host") && !h.name.contains(['\r', '\n']) && !h.value.contains(['\r', '\n'])
}

fn random() -> String {
    imsg::messages::random_uuid().1
}

/// What must stay in the bridge: with these anyone could read the attachment.
pub fn sealed(a: &AttachmentXml) -> Value {
    json!({ "url": a.mmcs_url, "owner": a.mmcs_owner, "signature": hex(&a.signature), "key": hex(&a.decryption_key), "size": a.file_size })
}

/// Apple's name of a type.
fn uti(mime: &str) -> &'static str {
    match mime {
        "image/jpeg" => "public.jpeg",
        "image/png" => "public.png",
        "image/gif" => "com.compuserve.gif",
        "image/heic" => "public.heic",
        "image/heif" => "public.heif",
        "image/webp" => "org.webmproject.webp",
        "image/tiff" => "public.tiff",
        "video/mp4" => "public.mpeg-4",
        "video/quicktime" => "com.apple.quicktime-movie",
        "audio/mpeg" => "public.mp3",
        "audio/mp4" | "audio/x-m4a" => "com.apple.m4a-audio",
        "audio/aac" => "public.aac-audio",
        "audio/wav" | "audio/x-wav" => "com.microsoft.waveform-audio",
        "audio/x-caf" => "com.apple.coreaudio-format",
        "audio/amr" => "org.3gpp.adaptive-multi-rate-audio",
        "application/pdf" => "com.adobe.pdf",
        "application/zip" => "public.zip-archive",
        "text/plain" => "public.plain-text",
        "text/csv" => "public.comma-separated-values-text",
        "text/vcard" => "public.vcard",
        _ => "public.data",
    }
}
