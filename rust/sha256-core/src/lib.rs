//! SHA-256 incremental, ditulis manual (nol dependency eksternal).
//!
//! Kenapa ditulis manual dan bukan pakai crate `sha2`: biar graph dependency
//! tetep 0, compile instan di Termux maupun CI, dan nggak ada risiko mismatch
//! versi crate antara dua lingkungan itu. Logic ini TIDAK nyentuh file system
//! atau WASM sama sekali — itu urusan crate lain (`sha256-wasm`, nyusul).
//!
//! Testable murni native: `cargo test -p sha256-core` (lihat mod tests di bawah).

#![forbid(unsafe_code)]

const H0: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// Hasher SHA-256 incremental. Dipanggil `update()` berkali-kali tiap ada
/// chunk baru (cocok buat dipasang bareng `appendEvidence` di JS, lewat
/// `sha256-wasm` nanti), terus `finalize()` sekali di akhir.
pub struct Sha256 {
    h: [u32; 8],
    block: [u8; 64],
    block_len: usize,
    total_len: u64,
}

impl Sha256 {
    pub fn new() -> Self {
        Sha256 { h: H0, block: [0u8; 64], block_len: 0, total_len: 0 }
    }

    /// Kasih makan bytes baru. Bisa dipanggil berkali-kali dengan potongan
    /// ukuran berapa pun (1 byte, 64 byte, 1 juta byte — hasil akhirnya harus
    /// selalu sama persis, itu yang dites di `mod tests`).
    pub fn update(&mut self, data: &[u8]) {
        self.total_len += data.len() as u64;
        self.absorb(data);
    }

    /// Tutup hasher, kembaliin 32 byte hash mentah. Konsumsi `self` (nggak
    /// bisa dipanggil `update()` lagi setelah ini) biar nggak kepake salah.
    pub fn finalize(mut self) -> [u8; 32] {
        let bit_len: u64 = self.total_len * 8;
        // Rumus standar padding SHA-256: 1 byte 0x80, lalu nol secukupnya,
        // biar (data + padding) pas kelipatan 64, lalu 8 byte panjang pesan
        // (dalam bit, big-endian) di paling akhir.
        let pad_len = if self.block_len < 56 { 56 - self.block_len } else { 120 - self.block_len };
        let total_pad = pad_len + 8;

        let mut pad = [0u8; 72]; // cukup buat pad_len maksimum (57) + 8
        pad[0] = 0x80;
        pad[pad_len..total_pad].copy_from_slice(&bit_len.to_be_bytes());
        self.absorb(&pad[..total_pad]);

        debug_assert_eq!(self.block_len, 0, "padding salah, blok belum abis diproses");

        let mut out = [0u8; 32];
        for (i, word) in self.h.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }

    /// Versi `finalize()` yang langsung balikin hex lowercase 64 karakter —
    /// ini yang paling kepake di `evidenceStorage.js` nanti (`meta.hash`).
    pub fn finalize_hex(self) -> String {
        self.finalize().iter().map(|b| format!("{b:02x}")).collect()
    }

    /// Serap bytes ke dalam block buffer, proses tiap kali kekumpul 64 byte
    /// penuh. Dipakai sama `update()` (nambah total_len) maupun `finalize()`
    /// (bytes padding, TIDAK nambah total_len — makanya logic ini dipisah).
    fn absorb(&mut self, mut data: &[u8]) {
        if self.block_len > 0 {
            let need = 64 - self.block_len;
            let take = need.min(data.len());
            self.block[self.block_len..self.block_len + take].copy_from_slice(&data[..take]);
            self.block_len += take;
            data = &data[take..];
            if self.block_len == 64 {
                let block = self.block;
                self.process_block(&block);
                self.block_len = 0;
            }
        }

        while data.len() >= 64 {
            let (chunk, rest) = data.split_at(64);
            self.process_block(chunk.try_into().expect("panjangnya udah dipastiin 64"));
            data = rest;
        }

        if !data.is_empty() {
            self.block[..data.len()].copy_from_slice(data);
            self.block_len = data.len();
        }
    }

    fn process_block(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([block[i * 4], block[i * 4 + 1], block[i * 4 + 2], block[i * 4 + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.h;

        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        self.h[0] = self.h[0].wrapping_add(a);
        self.h[1] = self.h[1].wrapping_add(b);
        self.h[2] = self.h[2].wrapping_add(c);
        self.h[3] = self.h[3].wrapping_add(d);
        self.h[4] = self.h[4].wrapping_add(e);
        self.h[5] = self.h[5].wrapping_add(f);
        self.h[6] = self.h[6].wrapping_add(g);
        self.h[7] = self.h[7].wrapping_add(h);
    }
}

impl Default for Sha256 {
    fn default() -> Self {
        Self::new()
    }
}

/// Helper sekali-pakai: hash langsung dari satu slice utuh. Dipakai di test
/// buat dibandingin sama hasil yang di-feed per-chunk.
pub fn sha256_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize_hex()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Semua hash referensi di bawah di-generate pake Python `hashlib.sha256`
    // (bukan ngarang/inget dari memori) — biar ketauan kalau implementasi
    // manual ini salah, bukan cuma "keliatannya bener".

    #[test]
    fn vektor_kosong() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn vektor_abc() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn vektor_56_byte_nyebrang_ke_blok_padding_kedua() {
        // Pesan 56 byte ini sengaja dipilih (vektor NIST klasik): panjangnya
        // pas di titik di mana padding-nya butuh BLOK TAMBAHAN. Kalau logic
        // pad_len di `finalize()` salah hitung, test ini yang bakal ketauan duluan.
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn chunking_ganjil_hasilnya_harus_sama_kayak_sekali_feed() {
        // Data 130 byte (nyebrang 2 blok penuh + sisa), hash-nya diverifikasi
        // sama Python dulu. Lalu di-feed lagi tapi dicicil per potongan ganjil
        // (1, 7, 3, 64, ...) — ini simulasi persis kondisi `appendEvidence`
        // yang nerima chunk ukuran sembarang dari upload asli.
        let data: Vec<u8> = (0..130u32).map(|i| ((i * 37 + 5) % 256) as u8).collect();
        let expected = "847c421293c2759eb0ccb73e2140c10633b41d863d5b47b767300a314ce47b26";
        assert_eq!(sha256_hex(&data), expected);

        let mut h = Sha256::new();
        let potongan = [1, 7, 3, 64, 2, 53]; // total = 130
        let mut offset = 0;
        for len in potongan {
            h.update(&data[offset..offset + len]);
            offset += len;
        }
        assert_eq!(offset, data.len(), "potongan tes nggak nutup semua data, perbaiki test-nya");
        assert_eq!(h.finalize_hex(), expected);
    }

    #[test]
    fn update_kosong_di_tengah_nggak_ganggu_hasil() {
        // appendEvidence kemungkinan bisa kepanggil dengan chunk kosong
        // (edge case upload), pastiin itu nggak mengubah hash.
        let mut h = Sha256::new();
        h.update(b"abc");
        h.update(b"");
        assert_eq!(
            h.finalize_hex(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
