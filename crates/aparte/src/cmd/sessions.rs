//! `aparte sessions`: the conversations of the vault, the CLI's and the web app's alike.
//!
//! - `list`: every conversation not in the trash, pinned first, then the most recently changed.
//! - `show <id>`: the active branch, oldest first.
//! - `export <id> [--output FILE]`: the conversation as JSON Lines in the spirit of pi's session files: a `session`
//!   line, then one `message` line per message of the whole tree (every branch), each after its parent and with its
//!   `parentId`, its parts as stored (provider metadata included; a long part the web app stored as a blob is written
//!   whole) and its metadata. The bytes of images and files are not in it: their parts keep the blob id. The file is
//!   plaintext: written only when asked, atomically, 0600.
//!
//! Continue a conversation in the terminal with `aparte --session <id>`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::Context;
use aparte_sync::Workspace;
use serde_json::{Value, json};

use crate::session::whole_part;
use crate::{Ctx, device, exit};

/// Arguments of `aparte sessions`.
#[derive(Debug, clap::Args)]
pub struct Args {
    #[command(subcommand)]
    pub action: Action,
}

/// What to do.
#[derive(Debug, clap::Subcommand)]
pub enum Action {
    /// The conversations of the vault
    List,
    /// The active branch of a conversation
    Show {
        /// The conversation id
        id: String,
    },
    /// Write a conversation as JSON Lines (stdout without --output)
    Export {
        /// The conversation id
        id: String,
        /// The file to write (0600)
        #[arg(short, long, value_name = "FILE")]
        output: Option<PathBuf>,
    },
}

fn time(ms: u64) -> String {
    aparte_agent::session::rfc3339(ms / 1000, (ms % 1000) as u32)
}

/// The text a part shows in a terminal.
fn part_text(p: &Value) -> Option<String> {
    let s = |k: &str| p.get(k).and_then(Value::as_str).unwrap_or_default().to_owned();
    match p.get("type").and_then(Value::as_str)? {
        "text" => Some(s("text")),
        "reasoning" => None,
        "tool-call" => Some(format!(
            "▸ {} {}",
            s("name"),
            p.get("input").map(Value::to_string).unwrap_or_default()
        )),
        "tool-result" => Some(format!(
            "  {} → {}",
            s("name"),
            s("output").lines().next().unwrap_or_default()
        )),
        "image" => Some(format!(
            "[image {}]",
            p.get("name").and_then(Value::as_str).unwrap_or("")
        )),
        "file" => Some(format!("[file {}]", s("name"))),
        "source" => Some(format!("[source {}]", s("url"))),
        other => Some(format!("[{other}]")),
    }
}

/// Runs a sessions action.
pub fn run(args: Args, ctx: &Ctx) -> anyhow::Result<ExitCode> {
    let open = device::open(ctx)?;
    let ws = &open.workspace;
    match args.action {
        Action::List => {
            let list = ws.conversations()?;
            if list.is_empty() {
                ctx.ui.say("no conversation in the vault yet");
            }
            for c in list {
                let count = ws.messages(&c.id).map(|m| m.len()).unwrap_or(0);
                ctx.ui.emit(
                    "session",
                    json!({
                        "id": c.id, "title": c.title, "updatedAt": c.updated_at, "createdAt": c.created_at,
                        "messages": count, "pinned": c.pinned, "archived": c.archived, "model": c.model,
                    }),
                );
                if !ctx.ui.is_json() {
                    let title = if c.title.is_empty() {
                        "(untitled)"
                    } else {
                        c.title.as_str()
                    };
                    ctx.ui.say(&format!(
                        "{}  {}  {:>3} msg  {}",
                        c.id,
                        time(c.updated_at),
                        count,
                        aparte_tui::markdown::sanitize(title)
                    ));
                }
            }
        }
        Action::Show { id } => {
            let c = ws
                .conversation(&id)?
                .with_context(|| format!("no conversation {id} in the vault"))?;
            let path = ws.path(&id, None)?;
            ctx.ui.emit("session", serde_json::to_value(&c).unwrap_or(Value::Null));
            if !ctx.ui.is_json() {
                ctx.ui.say(&format!("# {}", aparte_tui::markdown::sanitize(&c.title)));
            }
            for m in &path {
                ctx.ui.emit("message", serde_json::to_value(m).unwrap_or(Value::Null));
                if ctx.ui.is_json() || m.deleted_at.is_some() {
                    continue;
                }
                let body: Vec<String> = m
                    .parts
                    .iter()
                    // A long part this device does not have yet shows as `[ref]`.
                    .filter_map(|p| match whole_part(ws, p) {
                        Ok(Some(whole)) => part_text(&whole),
                        _ => part_text(p),
                    })
                    .collect();
                let status = if m.status == "done" {
                    String::new()
                } else {
                    format!(" ({})", m.status)
                };
                ctx.ui.say(&format!(
                    "\n[{}{status}] {}\n{}",
                    m.role,
                    time(m.created_at),
                    aparte_tui::markdown::sanitize(&body.join("\n"))
                ));
            }
        }
        Action::Export { id, output } => {
            let c = ws
                .conversation(&id)?
                .with_context(|| format!("no conversation {id} in the vault"))?;
            let mut out = serde_json::to_string(&json!({
                "type": "session", "version": 1, "id": c.id, "title": c.title,
                "timestamp": time(c.created_at), "system": c.system, "tools": c.tools,
                "model": c.model, "effort": c.effort, "leaf": c.leaf,
            }))?;
            out.push('\n');
            let messages = ws.messages(&id)?;
            let links: Vec<_> = messages.iter().map(|m| (m.id.as_str(), m.parent.as_deref())).collect();
            let (mut missing, mut attached) = (0, 0);
            for m in parents_first(&links).into_iter().map(|i| &messages[i]) {
                let (content, absent) = whole_parts(ws, &m.parts)?;
                missing += absent;
                attached += content.iter().map(attachments).sum::<usize>();
                let mut entry = json!({
                    "type": "message", "id": m.id, "parentId": m.parent, "timestamp": time(m.created_at),
                    "message": {"role": m.role, "content": content},
                    "status": m.status,
                });
                for (k, v) in [
                    ("model", serde_json::to_value(&m.model)?),
                    ("usage", serde_json::to_value(&m.usage)?),
                    ("stop", serde_json::to_value(&m.stop)?),
                    ("effort", serde_json::to_value(&m.effort)?),
                    ("error", serde_json::to_value(&m.error)?),
                    ("refusal", serde_json::to_value(&m.refusal)?),
                ] {
                    if !v.is_null() {
                        entry[k] = v;
                    }
                }
                out.push_str(&serde_json::to_string(&entry)?);
                out.push('\n');
            }
            match output {
                Some(path) => {
                    aparte_store::fsx::atomic_write(&path, out.as_bytes())?;
                    ctx.ui
                        .emit("session-export", json!({"id": id, "file": path.display().to_string()}));
                    ctx.ui.say(&format!("wrote {}", path.display()));
                }
                None => {
                    use std::io::Write;
                    std::io::stdout().lock().write_all(out.as_bytes())?;
                }
            }
            if attached > 0 {
                eprintln!("aparte: {attached} image(s) or file(s) are not in the export: it holds their blob ids");
            }
            if missing > 0 {
                eprintln!(
                    "aparte: {missing} long part(s) are not on this device: the export holds references to them. Run `aparte sync now`, then export again"
                );
                return Ok(ExitCode::from(exit::ERROR));
            }
        }
    }
    Ok(ExitCode::from(exit::OK))
}

/// `parts` with the long ones the web app stored as blobs put back, and how many of them are not on this device: those
/// stay references.
fn whole_parts(ws: &Workspace, parts: &[Value]) -> anyhow::Result<(Vec<Value>, usize)> {
    let mut missing = 0;
    let mut out = Vec::with_capacity(parts.len());
    for part in parts {
        out.push(whole_part(ws, part)?.unwrap_or_else(|| {
            missing += 1;
            part.clone()
        }));
    }
    Ok((out, missing))
}

/// How many images and files a part holds (a tool result can hold some), by the id of their bytes.
fn attachments(part: &Value) -> usize {
    match part {
        Value::Array(list) => list.iter().map(attachments).sum(),
        Value::Object(o) if o.get("type").and_then(Value::as_str) == Some("ref") => 0,
        Value::Object(o) => {
            usize::from(o.get("blob").is_some_and(Value::is_string)) + o.values().map(attachments).sum::<usize>()
        }
        _ => 0,
    }
}

/// The indexes of `(id, parent)` links in their order, but for a parent always before its children: a message and its
/// answer can share their millisecond, and then only their random ids order them.
fn parents_first(links: &[(&str, Option<&str>)]) -> Vec<usize> {
    let at: HashMap<&str, usize> = links.iter().enumerate().map(|(i, (id, _))| (*id, i)).collect();
    let mut placed = vec![false; links.len()];
    let mut out = Vec::with_capacity(links.len());
    for start in 0..links.len() {
        let mut chain = Vec::new();
        let mut next = Some(start);
        // Marked on the way up: a cycle, which a broken shard could hold, ends there.
        while let Some(i) = next.filter(|&i| !placed[i]) {
            placed[i] = true;
            chain.push(i);
            next = links[i].1.and_then(|parent| at.get(parent).copied());
        }
        out.extend(chain.into_iter().rev());
    }
    out
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::json;

    use super::{attachments, parents_first, whole_parts};

    #[test]
    fn an_export_holds_the_long_parts_the_web_app_stored_as_blobs() {
        let dir = tempfile::tempdir().unwrap();
        let keys = Arc::new(aparte_crypto::Subkeys::derive(&[7; 32], &[9; 16]));
        let rng = Box::new(aparte_crypto::OsRng);
        let store = Arc::new(aparte_store::RecordStore::new(dir.path(), keys, rng));
        let ws = aparte_sync::Workspace::open(store.clone(), Arc::new(aparte_sync::SystemClock)).unwrap();
        let long = json!({"type": "text", "text": "a pasted log line\n".repeat(2000)});
        let bytes = serde_json::to_vec(&long).unwrap();
        let blob = aparte_sync::blobs::put_blob(&store, &bytes, "application/vnd.aparte.part+json", None).unwrap();
        let image = json!({"type": "image", "blob": "i", "mediaType": "image/png"});
        let stored = [
            json!({"type": "ref", "partType": "text", "blob": blob, "size": bytes.len()}),
            image.clone(),
        ];
        let (parts, missing) = whole_parts(&ws, &stored).unwrap();
        assert_eq!((&parts[..], missing), (&[long, image.clone()][..], 0));
        assert_eq!(parts.iter().map(attachments).sum::<usize>(), 1);
        assert_eq!(attachments(&json!({"type": "tool-result", "content": [image]})), 1);

        // Not on this device yet: the reference stays, and it is counted.
        std::fs::remove_dir_all(dir.path().join("objects").join("m")).unwrap();
        let (parts, missing) = whole_parts(&ws, &stored).unwrap();
        assert_eq!((&parts[..], missing), (&stored[..], 1));
        assert_eq!(attachments(&parts[0]), 0);
    }

    #[test]
    fn a_parent_comes_before_its_children_whatever_their_ids() {
        // The answer "a" sorts before its question "q" when both have the same time.
        assert_eq!(parents_first(&[("a", Some("q")), ("q", None)]), [1, 0]);
        assert_eq!(
            parents_first(&[("c", Some("b")), ("a", None), ("b", Some("a")), ("d", Some("a"))]),
            [1, 2, 0, 3]
        );
    }

    #[test]
    fn the_order_is_kept_when_it_is_right_already() {
        assert_eq!(
            parents_first(&[("q", None), ("a", Some("q")), ("b", Some("q"))]),
            [0, 1, 2]
        );
    }

    #[test]
    fn a_missing_parent_or_a_cycle_loses_no_message() {
        assert_eq!(parents_first(&[("a", Some("gone")), ("b", None)]), [0, 1]);
        let mut all = parents_first(&[("a", Some("b")), ("b", Some("a")), ("c", Some("c"))]);
        all.sort_unstable();
        assert_eq!(all, [0, 1, 2]);
    }
}
