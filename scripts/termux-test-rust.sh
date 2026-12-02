#!/usr/bin/env bash
# Kenapa script ini ada:
# /storage/emulated/0/... (tempat Acode nyimpen project ini) di-mount Android
# dengan opsi "noexec" — `cargo test` BISA compile di situ, tapi nggak BISA
# menjalankan binary hasil compile-nya (error: Permission denied, os error 13).
# Ini batasan OS Android, bukan bug di proyek ini, dan nggak ada workaround
# selain pindah ke storage internal Termux ($HOME) yang memang exec-mounted.
#
# Script ini nyalin folder rust/ ke $HOME/.cid-rust-build (fresh copy tiap
# kali, biar nggak ada file basi ketinggalan), jalanin cargo test di situ.
# File SUMBER (yang lu edit di Acode) tetep di project asli, nggak kesentuh.
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/rust"
BUILD_DIR="$HOME/.cid-rust-build"

if [ ! -d "$SRC_DIR" ]; then
  echo "Nggak nemu folder rust/ di: $SRC_DIR" >&2
  exit 1
fi

rm -rf "$BUILD_DIR"
cp -r "$SRC_DIR" "$BUILD_DIR"

cd "$BUILD_DIR"
cargo test "$@"
