#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

ZIG_VERSION="0.17.0"

host_arch() {
  # Git Bash can itself be x64 on an ARM64 Windows host. Windows preserves
  # the native architecture in PROCESSOR_ARCHITEW6432 for emulated processes.
  case "$(uname -s)" in
    MINGW*ARM64*|MSYS*ARM64*|CYGWIN*ARM64*) printf 'aarch64'; return ;;
    MINGW*|MSYS*|CYGWIN*)
      case "${PROCESSOR_ARCHITEW6432:-${PROCESSOR_ARCHITECTURE:-}}" in
        ARM64|arm64) printf 'aarch64'; return ;;
        AMD64|amd64) printf 'x86_64'; return ;;
      esac ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) printf 'aarch64' ;;
    x86_64|amd64) printf 'x86_64' ;;
    *) echo "cottontail setup: unsupported architecture: $(uname -m)" >&2; exit 1 ;;
  esac
}

host_os() {
  case "$(uname -s)" in
    Darwin) printf 'macos' ;;
    Linux) printf 'linux' ;;
    MINGW*|MSYS*|CYGWIN*) printf 'windows' ;;
    *) echo "cottontail setup: unsupported platform: $(uname -s)" >&2; exit 1 ;;
  esac
}

zig_binary_name() {
  case "$1" in
    windows) printf 'zig.exe' ;;
    macos|linux) printf 'zig' ;;
    *) echo "cottontail setup: unsupported normalized platform: $1" >&2; exit 1 ;;
  esac
}

vendor_zig() {
  local arch os
  arch="$(host_arch)"
  os="$(host_os)"

  local zig_dir="$ROOT/vendors/zig"
  local zig_bin="$zig_dir/$(zig_binary_name "$os")"
  local stamp="$zig_dir/.zig-version"
  local platform_stamp="$zig_dir/.zig-platform"
  local platform="$os-$arch"

  if [[ -x "$zig_bin" && -f "$stamp" && "$(tr -d '[:space:]' < "$stamp")" == "$ZIG_VERSION" && -f "$platform_stamp" && "$(tr -d '[:space:]' < "$platform_stamp")" == "$platform" ]]; then
    echo "OK Zig $ZIG_VERSION already vendored"
    return
  fi

  local folder url
  folder="zig-${arch}-${os}-${ZIG_VERSION}"
  echo "Vendoring Zig $ZIG_VERSION..."
  rm -rf "$zig_dir"
  mkdir -p "$zig_dir"

  if [[ "$os" == "windows" ]]; then
    local archive_path="$ROOT/vendors/zig.zip"
    local extract_dir="$ROOT/vendors/zig-temp"
    url="https://ziglang.org/download/${ZIG_VERSION}/${folder}.zip"

    rm -f "$archive_path"
    rm -rf "$extract_dir"
    curl -fL "$url" -o "$archive_path"
    unzip -q "$archive_path" -d "$extract_dir"
    cp -R "$extract_dir/$folder/." "$zig_dir/"
    rm -f "$archive_path"
    rm -rf "$extract_dir"
  else
    url="https://ziglang.org/download/${ZIG_VERSION}/${folder}.tar.xz"
    curl -fL "$url" | tar -xJ --strip-components=1 -C "$zig_dir" \
      "$folder/zig" \
      "$folder/lib" \
      "$folder/doc"
  fi

  chmod 755 "$zig_bin"
  printf '%s\n' "$ZIG_VERSION" > "$stamp"
  printf '%s\n' "$platform" > "$platform_stamp"
  echo "OK Zig $ZIG_VERSION vendored"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  vendor_zig
  node "$SCRIPT_DIR/patch-zig-hostname-connect.js"
  node "$SCRIPT_DIR/patch-zig-tls.js"
fi
