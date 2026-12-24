fn main() {
    if let Err(e) = appport_imessage_bridge::run(std::env::args().skip(1)) {
        eprintln!("appport-imessage-bridge: {e}");
        std::process::exit(1);
    }
}
