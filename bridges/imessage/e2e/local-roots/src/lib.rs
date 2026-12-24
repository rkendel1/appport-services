#![no_std]
use pki_types::{Der, TrustAnchor};

pub static TLS_SERVER_ROOTS: &[TrustAnchor<'static>] = &[TrustAnchor {
    subject: Der::from_slice(include_bytes!(concat!(env!("OUT_DIR"), "/subject"))),
    subject_public_key_info: Der::from_slice(include_bytes!(concat!(env!("OUT_DIR"), "/spki"))),
    name_constraints: None,
}];

/// The local courier's certificate and key, for the courier itself.
pub static COURIER_CERT: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/cert"));
pub static COURIER_KEY: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/key"));
