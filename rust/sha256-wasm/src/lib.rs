//! Wrapper tipis `sha256-core` buat target `wasm32-unknown-unknown`.
//!
//! Dimuat kayak file JS/wasm biasa dari aset app sendiri -- BUKAN trust
//! boundary baru (udah dibahas eksplisit & disepakati aman: WASM-nya kode
//! kita sendiri, bukan konten asing/user). API diekspor manual, tanpa
//! `wasm-bindgen`, biar nggak nambah CLI tool + dependency version-lock
//! cuma buat 5 fungsi simpel.
//!
//! Semua fungsi `extern "C"` di bawah ini sengaja DEFENSIF soal handle yang
//! nggak ketemu (no-op, bukan panic/trap) -- biar 1 bug di 1 sesi hash
//! nggak bikin semua sesi lain yang lagi jalan bareng ikut mati.

use std::cell::RefCell;
use std::collections::HashMap;

use sha256_core::Sha256;

thread_local! {
    // HashMap berbasis handle, BUKAN `static mut`/variabel global unsafe --
    // biar beberapa sesi hash bisa jalan bareng (misal 2 upload evidence
    // konkuren), dan biar aman kalau suatu saat wasm ini dipakai dari lebih
    // dari satu "jalur" logis walau wasm32-unknown-unknown sendiri
    // single-threaded.
    static SESSIONS: RefCell<HashMap<u32, Sha256>> = RefCell::new(HashMap::new());
    static NEXT_HANDLE: RefCell<u32> = RefCell::new(1);
}

/// Alokasi `len` byte di linear memory WASM, balikin pointer-nya. Dipanggil
/// dari JS sebelum nulis chunk data buat di-passing ke `sha256_update`.
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut buf: Vec<u8> = Vec::with_capacity(len);
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf); // kepemilikan dipindah ke "sisi FFI" sampe di-dealloc/dikonsumsi
    ptr
}

/// Bebasin memori yang dialokasi `alloc()`. JS WAJIB manggil ini sendiri
/// cuma buat `out_ptr` (hasil `sha256_finalize`) -- buffer input `update()`
/// udah otomatis kebebasin sendiri di Rust, JS nggak perlu dealloc itu.
#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return; // defensif -- jangan sampe double-free/null-deref bikin trap
    }
    unsafe {
        drop(Vec::from_raw_parts(ptr, len, len));
    }
}

/// Mulai sesi hash baru, balikin handle (dijamin mulai dari 1, nggak pernah
/// 0 -- 0 dicadangin kalau-kalau nanti JS butuh nilai "handle kosong").
#[no_mangle]
pub extern "C" fn sha256_new() -> u32 {
    let handle = NEXT_HANDLE.with(|n| {
        let mut n = n.borrow_mut();
        let h = *n;
        *n = if h == u32::MAX { 1 } else { h + 1 }; // wrap balik ke 1, skip 0
        h
    });
    SESSIONS.with(|s| {
        s.borrow_mut().insert(handle, Sha256::new());
    });
    handle
}

/// Konsumsi `len` byte dari `ptr` buat sesi `handle`, OTOMATIS bebasin
/// `ptr` di dalem fungsi ini -- JS nggak perlu manggil `dealloc` per-chunk.
/// Handle nggak ketemu (misal: udah di-finalize sebelumnya, atau salah
/// pakai) -> no-op, tapi `ptr` tetep dibebasin biar nggak leak.
#[no_mangle]
pub extern "C" fn sha256_update(handle: u32, ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    let data = unsafe { Vec::from_raw_parts(ptr, len, len) };
    SESSIONS.with(|s| {
        if let Some(hasher) = s.borrow_mut().get_mut(&handle) {
            hasher.update(&data);
        }
    });
    // `data` di-drop otomatis di akhir scope ini -> `ptr` kebebasin.
}

/// Tutup sesi `handle`, tulis 32 byte hash MENTAH (bukan hex -- hex-encode
/// dikerjain di JS, 3 baris, lebih simpel daripada lempar `String` dinamis
/// lewat FFI) ke `out_ptr`, lalu hapus handle dari registry.
///
/// Handle nggak ketemu -> no-op, nggak nulis apa-apa ke `out_ptr` (JS harus
/// treat ini sebagai gagal kalau terjadi -- normalnya nggak akan kejadian
/// selama JS disiplin 1 handle cuma dipakai sekali).
#[no_mangle]
pub extern "C" fn sha256_finalize(handle: u32, out_ptr: *mut u8) {
    let hasher = SESSIONS.with(|s| s.borrow_mut().remove(&handle));
    if let Some(hasher) = hasher {
        let digest = hasher.finalize();
        if !out_ptr.is_null() {
            unsafe {
                std::ptr::copy_nonoverlapping(digest.as_ptr(), out_ptr, 32);
            }
        }
    }
}
