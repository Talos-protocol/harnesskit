//! `hk-contextd`: the HarnessKit context engine as a process.
//!
//! - `hk-contextd serve` (default): JSON-RPC 2.0 over stdio for harnesses (protocol `hk-context/1`).
//! - `hk-contextd mcp`: an MCP server over stdio for host agents.
//! - `hk-contextd index | locate | map | symbol | slice`: one-shot commands for scripts and CI.
//!
//! stdout carries only protocol messages or command output; diagnostics go to stderr.

#![forbid(unsafe_code)]

mod mcp;
mod protocol;
mod rpc;
mod service;

use clap::{Args, Parser, Subcommand, ValueEnum};
use hk_context::{Engine, EngineConfig, LocateOptions, SliceForm};
use service::Settings;
use std::io::{self, BufReader, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

#[derive(Parser)]
#[command(
    name = "hk-contextd",
    version,
    about = "HarnessKit context engine: deterministic code context over JSON-RPC, MCP or the command line"
)]
struct Cli {
    #[command(flatten)]
    common: Common,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Args, Clone)]
struct Common {
    /// Workspace root.
    #[arg(long, global = true, default_value = ".")]
    root: PathBuf,
    /// Do not read or write the index snapshot (.harness/index).
    #[arg(long, global = true)]
    no_persist: bool,
    /// Parser threads (default: all cores).
    #[arg(long, global = true)]
    threads: Option<usize>,
    /// Largest file to index, in bytes.
    #[arg(long, global = true, default_value_t = 2 * 1024 * 1024)]
    max_file_bytes: u64,
    /// Servers: minimum milliseconds between automatic refreshes before a query.
    #[arg(long, global = true, default_value_t = 1000)]
    refresh_interval_ms: u64,
}

#[derive(Subcommand)]
enum Command {
    /// JSON-RPC server on stdio for harnesses (the default).
    Serve,
    /// MCP server on stdio for host agents.
    Mcp,
    /// Build or refresh the index and print its stats as JSON.
    Index,
    /// Rank the files and units a query is about; prints JSON.
    Locate {
        #[command(flatten)]
        query: QueryArg,
        #[arg(long, default_value_t = 20)]
        max_files: usize,
        #[arg(long, default_value_t = 30)]
        max_units: usize,
    },
    /// Print a ranked outline for a query within a token budget.
    Map {
        #[command(flatten)]
        query: QueryArg,
        #[arg(long, default_value_t = 1000)]
        budget_tokens: usize,
        /// Print JSON instead of the outline text.
        #[arg(long)]
        json: bool,
    },
    /// Find definitions by name, qualname, dotted path or unit id; prints JSON.
    Symbol {
        name: String,
        #[arg(long, default_value_t = 20)]
        limit: usize,
    },
    /// Print a unit's text in the given form.
    Slice {
        id: String,
        #[arg(long, value_enum, default_value_t = Form::Body)]
        form: Form,
        #[arg(long)]
        max_tokens: Option<usize>,
    },
}

#[derive(Args)]
struct QueryArg {
    /// The query text.
    #[arg(
        long,
        conflicts_with = "query_file",
        required_unless_present = "query_file"
    )]
    query: Option<String>,
    /// Read the query from a file (`-` for stdin).
    #[arg(long)]
    query_file: Option<PathBuf>,
}

#[derive(Clone, Copy, ValueEnum)]
enum Form {
    Name,
    Signature,
    Skeleton,
    Body,
    File,
}

impl From<Form> for SliceForm {
    fn from(f: Form) -> Self {
        match f {
            Form::Name => SliceForm::Name,
            Form::Signature => SliceForm::Signature,
            Form::Skeleton => SliceForm::Skeleton,
            Form::Body => SliceForm::Body,
            Form::File => SliceForm::File,
        }
    }
}

impl QueryArg {
    fn text(&self) -> io::Result<String> {
        match (&self.query, &self.query_file) {
            (Some(q), _) => Ok(q.clone()),
            (None, Some(p)) if p.as_os_str() == "-" => io::read_to_string(io::stdin()),
            (None, Some(p)) => std::fs::read_to_string(p),
            (None, None) => Ok(String::new()),
        }
    }
}

fn settings(c: &Common) -> Settings {
    Settings {
        root: c.root.clone(),
        persist: !c.no_persist,
        threads: c.threads,
        max_file_bytes: c.max_file_bytes,
        refresh_interval: Duration::from_millis(c.refresh_interval_ms),
    }
}

fn open(c: &Common) -> Result<Engine, String> {
    Engine::open(
        &c.root,
        EngineConfig {
            max_file_bytes: c.max_file_bytes,
            persist: !c.no_persist,
            index_dir: None,
            follow_links: false,
            threads: c.threads,
        },
    )
    .map_err(|e| e.to_string())
}

fn print_json(v: &impl serde::Serialize) -> Result<(), String> {
    let mut out = io::stdout().lock();
    serde_json::to_writer_pretty(&mut out, v).map_err(|e| e.to_string())?;
    writeln!(out).map_err(|e| e.to_string())
}

fn run(cli: Cli) -> Result<(), String> {
    let c = &cli.common;
    if c.threads == Some(0) {
        return Err("--threads must be at least 1".into());
    }
    match cli.command.unwrap_or(Command::Serve) {
        Command::Serve => rpc::run(
            settings(c),
            &mut BufReader::new(io::stdin().lock()),
            &mut io::stdout().lock(),
        )
        .map_err(|e| format!("stdio: {e}")),
        Command::Mcp => mcp::run(
            settings(c),
            &mut BufReader::new(io::stdin().lock()),
            &mut io::stdout().lock(),
        )
        .map_err(|e| format!("stdio: {e}")),
        Command::Index => print_json(&open(c)?.stats()),
        Command::Locate {
            query,
            max_files,
            max_units,
        } => {
            let q = query.text().map_err(|e| format!("query: {e}"))?;
            print_json(&open(c)?.locate(
                &q,
                &LocateOptions {
                    max_files,
                    max_units,
                },
            ))
        }
        Command::Map {
            query,
            budget_tokens,
            json,
        } => {
            let q = query.text().map_err(|e| format!("query: {e}"))?;
            let m = open(c)?.map(&q, budget_tokens);
            if json {
                print_json(&m)
            } else {
                print!("{}", m.text);
                Ok(())
            }
        }
        Command::Symbol { name, limit } => print_json(&open(c)?.symbol(&name, limit)),
        Command::Slice {
            id,
            form,
            max_tokens,
        } => {
            let s = open(c)?
                .slice(&id, form.into(), max_tokens)
                .map_err(|e| e.to_string())?;
            print!("{}", s.text);
            if !s.text.ends_with('\n') {
                println!();
            }
            Ok(())
        }
    }
}

fn main() -> ExitCode {
    match run(Cli::parse()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("hk-contextd: {e}");
            ExitCode::FAILURE
        }
    }
}
