/**
 * sha256Wasm.js
 * Loader + thin wrapper buat sha256-wasm.wasm.
 *
 * Expose satu fungsi publik:
 *   sha256Hex(chunks: Uint8Array[]) -> Promise<string>
 *
 * Deteksi environment (sama persis pola evidenceStorage.js):
 *   - ada window   → fetch() file .wasm dari WebView (Capacitor)
 *   - nggak ada    → fs.readFileSync() (Node, buat `npm test`)
 *
 * Singleton: wasm cuma diinstantiate SEKALI, di-cache di `wasmInstance`.
 * Pemanggil nggak perlu tau soal ini — tinggal await sha256Hex(...).
 */

// Path relatif dari root WebView (folder public/ Capacitor).
// Harus sesuai nama file hasil build Rust + lokasi copy di step CI.
const WASM_PUBLIC_PATH = 'sha256_wasm.wasm';

let wasmInstance = null; // cache singleton

/**
 * Load + instantiate .wasm. Dipanggil otomatis oleh sha256Hex() —
 * pemanggil luar nggak perlu manggil ini langsung.
 * @returns {Promise<WebAssembly.Instance>}
 */
async function getWasm() {
  if (wasmInstance) return wasmInstance;

  let bytes;

  if (typeof window !== 'undefined') {
    // Environment Capacitor WebView → fetch dari public folder
    const res = await fetch(WASM_PUBLIC_PATH);
    if (!res.ok) throw new Error(`sha256Wasm: fetch gagal (${res.status})`);
    bytes = await res.arrayBuffer();
  } else {
    // Environment Node (npm test) → baca file langsung
    // Pakai require() bukan import supaya bisa kondisional (modul ini ESM,
    // tapi createRequire workaround yang udah terbukti jalan di Node).
    const { createRequire } = await import('module');
    const { fileURLToPath } = await import('url');
    const { dirname, resolve } = await import('path');
    const require = createRequire(import.meta.url);
    const fs = require('fs');
    // Cari .wasm relatif dari file ini (src/services/) → naik 2 level ke
    // root project → rust/sha256-wasm/target/wasm32-unknown-unknown/release/
    const thisDir = dirname(fileURLToPath(import.meta.url));
    const wasmPath = resolve(
      thisDir,
      '../../rust/target/wasm32-unknown-unknown/release/sha256_wasm.wasm'
    );
    const buf = fs.readFileSync(wasmPath);
    bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }

  const { instance } = await WebAssembly.instantiate(bytes, {});
  wasmInstance = instance;
  return instance;
}

/**
 * Hitung SHA-256 dari array chunk Uint8Array, kembalikan hex string.
 *
 * @param {Uint8Array[]} chunks  — satu atau lebih chunk. Urutan penting.
 * @returns {Promise<string>}    — hex lowercase 64 karakter
 */
export async function sha256Hex(chunks) {
  const wasm = await getWasm();
  const { alloc, dealloc, sha256_new, sha256_update, sha256_finalize } = wasm.exports;
  const mem = () => new Uint8Array(wasm.exports.memory.buffer);

  const handle = sha256_new();

  for (const chunk of chunks) {
    if (!(chunk instanceof Uint8Array) || chunk.length === 0) continue;
    const ptr = alloc(chunk.length);
    mem().set(chunk, ptr);
    // sha256_update OTOMATIS bebasin ptr di Rust — JS nggak perlu dealloc
    sha256_update(handle, ptr, chunk.length);
  }

  // Alokasi 32 byte buat hasil hash mentah
  const outPtr = alloc(32);
  sha256_finalize(handle, outPtr);

  // Baca 32 byte hasil — HARUS sebelum dealloc
  const raw = new Uint8Array(wasm.exports.memory.buffer, outPtr, 32);
  const hashBytes = new Uint8Array(raw); // copy dulu biar aman

  // Bebasin out_ptr (JS yang pegang tanggung jawab ini, bukan Rust)
  dealloc(outPtr, 32);

  // Cek all-zero: indikasi sha256_finalize no-op (handle korup/dobel-finalize)
  if (hashBytes.every(b => b === 0)) {
    throw new Error('sha256Wasm: hash result all-zero — handle mungkin invalid');
  }

  // Hex-encode
  return Array.from(hashBytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}
