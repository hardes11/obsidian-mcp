#!/usr/bin/env bash

# Install script for Obsidian MCP Bridge
# Usage:
#   ./install.sh /path/to/vault [/path/to/second/vault ...]
#   OBSIDIAN_VAULT_PATHS="/path/to/vault1:/path/to/vault2" ./install.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

VAULT_TARGETS=()
if [ "$#" -gt 0 ]; then
    VAULT_TARGETS=("$@")
elif [ -n "${OBSIDIAN_VAULT_PATHS:-}" ]; then
    IFS=':' read -r -a VAULT_TARGETS <<< "$OBSIDIAN_VAULT_PATHS"
else
    echo "Usage: $0 /path/to/vault [/path/to/second/vault ...]"
    echo "   or: OBSIDIAN_VAULT_PATHS=/path/to/vault1:/path/to/vault2 $0"
    exit 1
fi

if [ "${#VAULT_TARGETS[@]}" -eq 0 ]; then
    echo "Error: no vault paths specified."
    exit 1
fi

REQUIRED_FILES=("main.js" "manifest.json" "styles.css")
for file in "${REQUIRED_FILES[@]}"; do
    if [ ! -f "$file" ]; then
        echo "Error: $file not found. Run 'npm run build' first."
        exit 1
    fi
done

for vault in "${VAULT_TARGETS[@]}"; do
    [ -n "$vault" ] || continue
    if [ ! -d "$vault" ]; then
        echo "Error: vault directory does not exist: $vault"
        exit 1
    fi
    if [ ! -d "$vault/.obsidian" ]; then
        echo "Warning: '$vault/.obsidian' does not exist — double-check that '$vault' is an Obsidian vault root."
    fi
    target="$vault/.obsidian/plugins/mcp-bridge"
    echo "Installing plugin to $target..."
    mkdir -p -- "$target"
    for file in "${REQUIRED_FILES[@]}"; do
        if [ -e "$target/$file" ] && [ "$file" -ef "$target/$file" ]; then
            echo "  [ok] $file already in place"
        else
            cp -- "$file" "$target/"
            echo "  [ok] Copied $file"
        fi
    done
done

CLI_BIN="obsidian-mcp-stdio.js"
CLI_DIR="$HOME/.local/bin"
CLI_TARGET="$CLI_DIR/obsidian-mcp-stdio"
if [ -f "$CLI_BIN" ]; then
    echo "Installing stdio CLI to $CLI_TARGET..."
    mkdir -p -- "$CLI_DIR"
    tmp_cli="${CLI_TARGET}.tmp.$$"
    cp -- "$CLI_BIN" "$tmp_cli"
    chmod +x -- "$tmp_cli"
    mv -f -- "$tmp_cli" "$CLI_TARGET"
    echo "  [ok] Installed $CLI_TARGET"
    case ":${PATH:-}:" in
        *":$CLI_DIR:"*) ;;
        *) echo "Note: add '$CLI_DIR' to your PATH to invoke 'obsidian-mcp-stdio' by name." ;;
    esac
else
    echo "Note: $CLI_BIN not found. Run 'npm run build:cli' to build the stdio proxy."
fi

echo "Done. Enable or reload 'MCP Bridge' in Obsidian -> Settings -> Community plugins."
