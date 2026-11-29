//! A relay built with the `test-flags` feature (the build `cargo test` makes, through the crate's dev-dependency on
//! itself) writes one warn line at start, `test-flags-build`, "built with test flags", even when no flag is passed, so
//! that such a build is visible in any log it writes.

mod common;

use common::{PATIENCE, TempDir, read_url_line};
use std::io::Read as _;
use std::process::{Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_ac-relay");

#[test]
fn a_build_with_test_flags_says_so_once_at_start_with_no_flag_given() {
    let dir = TempDir::new("test-flags-build");
    let mut child = Command::new(BIN)
        .args(["--port", "0", "--exit-on-stdin-eof", "--db"])
        .arg(dir.path().join("relay.sqlite"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let read = read_url_line(child.stdout.take().unwrap(), PATIENCE);
    assert!(read.is_ok(), "the relay printed its URL line");
    // Its stdin closes here, and the relay stops on its own.
    drop(child.stdin.take());
    let mut log = String::new();
    child.stderr.take().unwrap().read_to_string(&mut log).unwrap();
    assert!(child.wait().unwrap().success(), "{log}");
    let lines: Vec<&str> = log.lines().filter(|l| l.contains("\"test-flags-build\"")).collect();
    assert_eq!(lines.len(), 1, "{log}");
    assert!(lines[0].contains("built with test flags") && lines[0].contains("\"WARN\""), "{log}");
}
