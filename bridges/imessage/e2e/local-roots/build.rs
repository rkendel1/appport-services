use std::{env, fs, path::Path};

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    let out = env::var("OUT_DIR").unwrap();
    let out = Path::new(&out);
    let ca_key = rcgen::KeyPair::generate().unwrap();
    let mut ca = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
    ca.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    ca.distinguished_name.push(rcgen::DnType::CommonName, "Local courier test CA");
    let ca = ca.self_signed(&ca_key).unwrap();
    let key = rcgen::KeyPair::generate().unwrap();
    let cert = rcgen::CertificateParams::new(vec!["courier.push.apple.com".to_string()]).unwrap().signed_by(&key, &ca, &ca_key).unwrap();
    let anchor = webpki::anchor_from_trusted_cert(ca.der()).unwrap();
    fs::write(out.join("subject"), anchor.subject.as_ref()).unwrap();
    fs::write(out.join("spki"), anchor.subject_public_key_info.as_ref()).unwrap();
    fs::write(out.join("cert"), cert.der().as_ref()).unwrap();
    fs::write(out.join("key"), key.serialize_der()).unwrap();
}
