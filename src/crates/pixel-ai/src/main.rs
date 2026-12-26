//! `pixel-ai` — local-only Pixweft MCP server.

use std::path::PathBuf;

use clap::Parser;
use pixel_ai::{serve, ServerConfig, DEFAULT_MAX_BODY};

#[derive(Debug, Parser)]
#[command(
    name = "pixel-ai",
    version,
    about = "Local-only MCP server for Pixweft (loopback Streamable HTTP POST /mcp)"
)]
struct Args {
    /// Loopback port; 0 asks the OS for a free port.
    #[arg(long, default_value_t = 0)]
    port: u16,
    /// Bearer token (min 16 chars). Defaults to PIXWEFT_MCP_TOKEN or a random token.
    #[arg(long)]
    token: Option<String>,
    /// First-connect confirmation code (min 8 chars). Defaults to PIXWEFT_MCP_PAIR_CODE or random.
    #[arg(long)]
    pair_code: Option<String>,
    /// Optional .pxproj opened at startup. Tools never accept file paths.
    #[arg(long)]
    project: Option<PathBuf>,
    /// Maximum accepted HTTP body in bytes (default 1 MiB).
    #[arg(long, default_value_t = DEFAULT_MAX_BODY)]
    max_body: usize,
}

fn main() {
    let args = Args::parse();
    if args.max_body == 0 {
        eprintln!("pixel-ai: --max-body must be positive");
        std::process::exit(2);
    }
    let config = ServerConfig {
        port: args.port,
        token: args.token,
        pair_code: args.pair_code,
        project: args.project,
        max_body: args.max_body,
    };
    if let Err(error) = serve(config) {
        eprintln!("pixel-ai: {error}");
        std::process::exit(1);
    }
}
