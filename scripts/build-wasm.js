// scripts/build-wasm.js
// Build sha256-wasm (Rust -> wasm32-unknown-unknown) dan copy hasilnya ke www/.
//
// Dipanggil dari:
//   - "pretest" di package.json (sebelum npm test)
//   - CI (.github/workflows/android.yml), SETELAH "Copy web assets" (build:web),
//     karena copy-web.js nge-clean & regenerate folder www/ dari nol tiap run.
//     Kalau script ini dijalanin SEBELUM build:web, hasil copy .wasm bakal kehapus.
//
// Aman dijalanin langsung dari folder project (termasuk di Termux /storage/emulated/0/...)
// karena cargo build --target wasm32-unknown-unknown sudah tervalidasi jalan di sana.

import { execSync } from 'child_process';
import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RUST_DIR = path.join(ROOT, 'rust');
const WASM_SRC = path.join(
  RUST_DIR,
  'target',
  'wasm32-unknown-unknown',
  'release',
  'sha256_wasm.wasm'
);
const WWW_DIR = path.join(ROOT, 'www');
const WASM_DEST = path.join(WWW_DIR, 'sha256_wasm.wasm');

function run(cmd, cwd) {
  console.log(`[build-wasm] $ ${cmd}`);
  execSync(cmd, { cwd, stdio: 'inherit' });
}

async function main() {
  // 1. Compile
  run(
    'cargo build --target wasm32-unknown-unknown --release -p sha256-wasm',
    RUST_DIR
  );

  // 2. Pastiin hasil compile beneran ada sebelum nyoba copy
  try {
    await fs.access(WASM_SRC);
  } catch {
    throw new Error(
      `[build-wasm] cargo build sukses tapi file .wasm nggak ketemu di: ${WASM_SRC}`
    );
  }

  // 3. Copy ke www/ (bikin folder dulu kalau belum ada -- misal pretest
  //    jalan duluan sebelum build:web pernah dijalanin sama sekali)
  await fs.mkdir(WWW_DIR, { recursive: true });
  await fs.copyFile(WASM_SRC, WASM_DEST);

  console.log(`[build-wasm] selesai -> ${WASM_DEST}`);
}

main().catch(err => {
  console.error('[build-wasm] gagal:', err.message || err);
  process.exit(1);
});
