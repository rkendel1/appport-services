//! Opening what other devices sealed, with imsg's public primitives. imsg can do this itself, but only while it also
//! reads the connection, and then it acknowledges a message before anyone could have kept it (see README.md).

use imsg::error::{IMessageError, Result};
use imsg::messages::{pair_decrypt, DeviceTarget, IdsMessageIdentity, Messenger, TOPIC_MADRID};
use imsg::ngm::NgmIdentity;
use imsg::ngm_ec::{open_ec, NgmOuterMessage, RecvCounterWindow};
use imsg::tetra::{SessionEntry, TetraSessionStore};
use imsg::tetra_session::{TetraConversationIds, TetraOutgoing, TetraSessionState};
use serde_json::{json, Value};

fn bad(what: &str) -> IMessageError {
    IMessageError::Crypto(what.into())
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn unhex(s: &str) -> Vec<u8> {
    (0..s.len() / 2).filter_map(|i| u8::from_str_radix(s.get(i * 2..i * 2 + 2)?, 16).ok()).collect()
}

fn entry(v: &Value) -> Result<SessionEntry<TetraSessionState>> {
    Ok(SessionEntry {
        prekey_hash: unhex(v["prekeyHash"].as_str().unwrap_or_default()),
        state: TetraSessionState::load_state(v["state"].as_str().unwrap_or_default())?,
    })
}

fn unentry(e: &SessionEntry<TetraSessionState>) -> Result<Value> {
    Ok(json!({ "prekeyHash": hex(&e.prekey_hash), "state": e.state.dump_state()? }))
}

/// Opens one message. The sessions stay in `m`, which also seals with them: they are read out and put back.
#[allow(clippy::too_many_arguments)]
pub fn open(
    m: &mut Messenger,
    me: &str,
    legacy: &IdsMessageIdentity,
    ngm: &NgmIdentity,
    mode: &str,
    sealed: &[u8],
    sender: &str,
    from: &DeviceTarget,
) -> Result<Vec<u8>> {
    let slot = hex(&from.push_token);
    match mode {
        "pair" => pair_decrypt(legacy, &from.identity, sealed),
        "pair-ec" if !NgmOuterMessage::decode(sealed).is_ok_and(|o| o.tetra_message.is_some() && o.encrypted_payload.is_empty()) => {
            let peer = from.ngm.as_ref().ok_or_else(|| bad("the sender has no NGM key"))?;
            let inner = open_ec(ngm, &peer.device_public, sealed)?;
            let mut windows: Value = serde_json::from_str(&m.dump_ec_recv_windows()).unwrap_or_default();
            let mut window: RecvCounterWindow = serde_json::from_value(windows[&slot].take()).unwrap_or_default();
            window.check_and_accept(inner.counter)?;
            m.load_ec_recv_windows(&json!({ slot: window }).to_string())?;
            Ok(inner.message)
        }
        "pair-ec" | "pair-tetra" | "tetra" => {
            let peer = from
                .tetra
                .as_ref()
                .map(|t| t.id_pub.clone())
                .or_else(|| from.ngm.as_ref().map(|n| n.device_public.to_vec()))
                .ok_or_else(|| bad("the sender has no signing key"))?;
            let message = TetraOutgoing::decode(sealed)?;
            let hash = message.wire().used_registered_keys.clone();
            let read = |s: &mut TetraSessionState| s.open_message_with_aad(&message, TOPIC_MADRID.as_bytes()).or_else(|_| s.open_message(&message));

            let all: Value = serde_json::from_str(&m.dump_tetra_sessions()?).unwrap_or_default();
            let mut store = None;
            if let Some(kept) = all.get(&slot) {
                let mut s = TetraSessionStore::new(entry(&kept["default"])?);
                for other in kept["others"].as_array().into_iter().flatten() {
                    s.add_session(entry(other)?);
                }
                store = Some(s);
            }
            let plain = match store.as_mut().map(|s| s.open(hash.as_deref(), read)) {
                Some(Ok(plain)) => plain,
                _ => {
                    // The sender starts a session.
                    let ids = TetraConversationIds {
                        sender_uri: sender.as_bytes().to_vec(),
                        sender_push_token: from.push_token.clone(),
                        sender_id_pub: peer.clone(),
                        receiver_uri: me.as_bytes().to_vec(),
                        receiver_push_token: m.courier.token().to_vec(),
                        receiver_id_pub: ngm.device_public_compact().to_vec(),
                    };
                    let mut state = TetraSessionState::from_receiver_wire(ngm, message.wire(), &ids, &peer)?;
                    let plain = read(&mut state)?;
                    let fresh = SessionEntry { prekey_hash: hash.unwrap_or_default(), state };
                    match store.as_mut() {
                        Some(s) => s.promote_new(fresh),
                        None => store = Some(TetraSessionStore::new(fresh)),
                    }
                    plain
                }
            };
            let store = store.unwrap();
            let others = store.other_sessions().iter().map(unentry).collect::<Result<Vec<_>>>()?;
            m.load_tetra_sessions(&json!({ slot: { "default": unentry(store.default_session())?, "others": others } }).to_string())?;
            Ok(plain)
        }
        other => Err(IMessageError::Protocol(format!("unknown sealing mode {other}"))),
    }
}

/// `m`'s sessions without those shared with `tokens`.
pub fn sessions_without(m: &Messenger, tokens: &[Vec<u8>]) -> Result<String> {
    let mut all: Value = serde_json::from_str(&m.dump_tetra_sessions()?).unwrap_or_default();
    if let Some(all) = all.as_object_mut() {
        tokens.iter().for_each(|t| drop(all.remove(&hex(t))));
    }
    Ok(all.to_string())
}
