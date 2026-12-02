/**
 * evidenceStorage.js
 * Penyimpanan Evidence (file biner milik sebuah Case).
 *
 * Kenapa dipisah dari caseStorage.js: caseStorage ngurusin TEKS
 * (title/notes), ukurannya kecil, seluruh case ditulis ulang tiap
 * perubahan. Evidence itu BINER dan bisa gede — pola baca/tulisnya beda
 * banget, jadi dipisah (SRP).
 *
 * STATUS: streaming ke disk per chunk (Step 6, bagian 3). Backend Capacitor
 * nulis tiap chunk LANGSUNG ke data.bin (Filesystem.appendFile), bukan
 * nampung di RAM — biar upload evidence gede nggak bikin WebView OOM.
 * Backend localStorage (dipakai npm test doang, bukan device beneran) tetep
 * buffer penuh di memory lalu tulis sekali pas finish — localStorage nggak
 * punya append murah dan kuotanya kecil, jadi nggak masalah buat sesi tes.
 *
 * SUDAH ADA (baru): abortEvidence(sessionId). Nutup kasus sesi yang MASIH
 * HIDUP di memory tapi mau dibatalin (upload gagal di tengah appendEvidence,
 * atau user batalin manual) -- session dihapus dari Map, dan folder
 * evidence/{id} (kalau sempet kebuat) dihapus juga.
 *
 * SUDAH ADA (baru): deleteEvidence(id). Hapus evidence yang UDAH JADI
 * (udah di-finish, punya meta.json) secara permanen -- beda kasus total
 * sama abortEvidence. Belum dipanggil dari UI mana pun; tombolnya nyusul
 * step terpisah (WAJIB pake konfirmasi dulu di sisi UI, ini operasi nggak
 * bisa di-undo).
 *
 * BELUM ada (sengaja, menyusul step terpisah — jangan buru-buru nutup):
 *   - Orphan sweep pas startup. abortEvidence() di atas CUMA nutup kasus
 *     sesi yang masih ada sessionId-nya di memory. Kalau app ke-force-close
 *     (bukan dibatalin manual), sessions Map ilang duluan sebelum sempet
 *     manggil abortEvidence apa pun -- folder evidence/{id} separuh jalan
 *     (data.bin ada, meta.json nggak ada) bakal ngendon di disk selamanya
 *     kecuali ada sweep terpisah pas init() yang nyariin folder kayak gitu
 *     dan ngebersihinnya. Non-fatal (storage nganggur doang, nggak kebaca
 *     listEvidence karena nggak ada meta.json), tapi beda mekanisme dari
 *     abortEvidence, jadi dicatat terpisah, bukan dianggap "udah kelar".
 *   - hash. DITUNDA jadi null, bukan dihapus — sha256Hex() di bawah masih
 *     ada tapi sengaja nggak dipanggil. Alasan: hash versi lama cuma bisa
 *     dihitung dari buffer UTUH (Web Crypto nggak punya mode incremental),
 *     yang justru lawan dari tujuan streaming ini. Belum ada satu pun fitur
 *     yang baca/verifikasi hash (readEvidence belum ada), jadi nggak ada
 *     yang rusak. Hash beneran (incremental) nyusul bareng readEvidence.
 *   - link ke Case. Record evidence TIDAK otomatis muncul di
 *     caseStorage.getCase() — caseId cuma disimpen di metadata evidence,
 *     arah baliknya (case -> daftar evidence-nya) nyusul step lain.
 *
 * SUDAH ADA (baru): validasi caseId exist. beginEvidence() sekarang manggil
 * caseStorage.getCase(caseId) dulu sebelum bikin session — modul ini jadi
 * gantung ke caseStorage.js (trade-off sadar, demi nutup celah evidence
 * yatim), tapi error dari caseStorage DIBUNGKUS jadi EvidenceStorageError
 * biar pemanggil evidenceStorage nggak perlu kenal CaseStorageError (SRP
 * tetep kejaga, nggak bocor abstraksi modul lain).
 *   - finishEvidence tanpa appendEvidence sama sekali -> evidence 0 byte
 *     tetap kesimpen, nggak ditolak. Non-fatal, nyusul kalau kepake.
 *
 * Pola backend sama persis kayak caseStorage.js/pluginStorage.js:
 * Capacitor Filesystem (Directory.Data) kalau tersedia, fallback
 * localStorage kalau tidak (browser dev, `npm test`).
 */

import { getCase } from './caseStorage.js';
import { sha256Hex } from './sha256Wasm.js';

const PREFIX = 'cid:evidence:';   // dipakai backend localStorage
const EVIDENCE_DIR = 'evidence';  // dipakai backend Capacitor
const FS_DIRECTORY = 'DATA';      // Directory.Data, sama alasan kayak caseStorage/pluginStorage

/**
 * Ukuran chunk yang disaranin buat pemanggil appendEvidence (mis. kode yang
 * motong-motong File jadi potongan). Modul ini sendiri nggak maksa ukuran
 * chunk apa pun (appendEvidence terima Uint8Array berapa pun gede/kecilnya),
 * ini cuma satu angka rujukan biar nggak ada dua angka beda yang kebetulan
 * sama di dua file.
 */
export const RECOMMENDED_CHUNK_SIZE = 1024 * 1024; // 1MB

export class EvidenceStorageError extends Error {
  /**
   * @param {string} code - UNAVAILABLE | INVALID_DATA | NOT_FOUND | IO_ERROR | QUOTA
   */
  constructor(code, message) {
    super(message);
    this.name = 'EvidenceStorageError';
    this.code = code;
  }
}

function generateEvidenceId() {
  const rand = Math.random().toString(36).slice(2, 10);
  return `ev_${Date.now().toString(36)}${rand}`;
}

// Pola ID yang digenerate generateEvidenceId(): "ev_" + karakter base36 doang.
// readEvidence() WAJIB cek ini sebelum nyusun path buat Filesystem.readFile —
// id dipake langsung jadi bagian path native (`evidence/${id}/data.bin`),
// jadi kalau suatu hari ada jalur baru yang ngasih id dari luar (bukan dari
// listEvidence/getEvidenceMeta), id kayak "../../../other-app-data" gak akan
// lolos regex ini dan ditolak sebelum sempet nyentuh filesystem native.
const EVIDENCE_ID_PATTERN = /^ev_[a-z0-9]+$/;

let ready = false;

function hasCapacitor() {
  return typeof window !== 'undefined' && !!window.Capacitor?.Plugins?.Filesystem;
}

/** Cek backend bisa dipakai. Aman dipanggil berkali-kali. */
export async function init() {
  if (ready) return;
  if (hasCapacitor()) {
    ready = true;
    return;
  }
  try {
    const store = getStore();
    const probe = `${PREFIX}__probe__`;
    store.setItem(probe, '1');
    store.removeItem(probe);
  } catch (err) {
    throw new EvidenceStorageError('UNAVAILABLE', `Penyimpanan evidence tidak tersedia: ${err.message}`);
  }
  ready = true;
}

// sessionId -> { id, caseId, meta: {name, mimeType}, bytesWritten, fallbackChunks }
// Sengaja di memory doang, bukan storage — sesi yang belum "finish" memang
// belum boleh dianggap data beneran (meski backend Capacitor udah nulis
// data.bin progresif, meta.json-nya baru ada pas finishEvidence berhasil).
const sessions = new Map();
let sessionCounter = 0;

/**
 * Mulai sesi tulis evidence baru.
 *
 * @param {string} caseId - divalidasi exist-nya (lewat caseStorage.getCase)
 *   sebelum session dibuat. Lempar NOT_FOUND kalau case-nya nggak ada.
 * @param {{name?: string, mimeType?: string}} [meta]
 * @returns {Promise<string>} sessionId, dipakai di appendEvidence/finishEvidence
 */
export async function beginEvidence(caseId, meta = {}) {
  await init();

  if (typeof caseId !== 'string' || !caseId.trim()) {
    throw new EvidenceStorageError('INVALID_DATA', 'caseId wajib teks, tidak boleh kosong.');
  }

  // Pastiin case-nya beneran ada SEBELUM bikin session (apalagi sebelum
  // backend Capacitor mulai nulis folder evidence/{id}) — biar nggak ada
  // evidence yatim yang nunjuk ke caseId ngaco/kehapus.
  try {
    await getCase(caseId);
  } catch (err) {
    throw new EvidenceStorageError('NOT_FOUND', `Case "${caseId}" tidak ditemukan, evidence tidak bisa dibuat: ${err.message}`);
  }

  const sessionId = `sess_${++sessionCounter}_${Math.random().toString(36).slice(2, 8)}`;
  // id digenerate di SINI (bukan di finishEvidence) karena backend Capacitor
  // butuh nama folder/file yang fix sejak chunk pertama ditulis.
  const id = generateEvidenceId();
  sessions.set(sessionId, {
    id,
    caseId,
    meta: {
      name: typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : 'evidence',
      mimeType: typeof meta.mimeType === 'string' && meta.mimeType.trim() ? meta.mimeType.trim() : 'application/octet-stream',
    },
    bytesWritten: 0,
    hashChunks: [],     // copy tiap chunk buat dihitung sha256 pas finishEvidence
    fallbackChunks: [], // cuma dipakai backend localStorage, lihat appendEvidence
  });
  return sessionId;
}

/**
 * Tambah satu chunk data ke sesi yang sedang berjalan. Bisa dipanggil
 * berkali-kali sebelum finishEvidence().
 *
 * @param {string} sessionId
 * @param {Uint8Array} chunk
 */
export async function appendEvidence(sessionId, chunk) {
  const session = sessions.get(sessionId);
  if (!session) {
    throw new EvidenceStorageError('NOT_FOUND', `Sesi evidence "${sessionId}" tidak ditemukan (sudah selesai, atau salah ID).`);
  }
  if (!(chunk instanceof Uint8Array)) {
    throw new EvidenceStorageError('INVALID_DATA', 'chunk harus berupa Uint8Array.');
  }

  if (hasCapacitor()) {
    const Filesystem = window.Capacitor.Plugins.Filesystem;
    try {
      await Filesystem.appendFile({
        path: `${EVIDENCE_DIR}/${session.id}/data.bin`,
        data: uint8ToBase64(chunk), // tanpa 'encoding': dianggap base64 biner apa adanya
        directory: FS_DIRECTORY,
        recursive: true,
      });
    } catch (err) {
      throw new EvidenceStorageError('IO_ERROR', `Gagal menulis chunk evidence "${session.id}": ${err.message}`);
    }
    session.bytesWritten += chunk.length;
    session.hashChunks.push(new Uint8Array(chunk)); // copy, bukan referensi
    return;
  }

  // Backend localStorage (dipakai npm test doang): nggak ada append murah
  // dan kuotanya kecil, jadi tetep buffer di memory sampai finish.
  session.fallbackChunks.push(chunk);
}

/**
 * Selesaikan sesi: gabung semua chunk, hitung hash, simpan ke storage.
 * Sesi dihapus dari memory setelah dipanggil, sukses maupun gagal — sesi
 * yang udah coba di-finish tidak boleh dipakai lagi.
 *
 * @param {string} sessionId
 * @returns {Promise<{id, caseId, name, mimeType, size, hash, createdAt}>}
 */
export async function finishEvidence(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) {
    throw new EvidenceStorageError('NOT_FOUND', `Sesi evidence "${sessionId}" tidak ditemukan (sudah selesai, atau salah ID).`);
  }
  sessions.delete(sessionId);

  if (hasCapacitor()) {
    // data.bin udah selesai nulis sendiri-sendiri dari appendEvidence,
    // tinggal tulis meta.json-nya.
    const record = {
      id: session.id,
      caseId: session.caseId,
      name: session.meta.name,
      mimeType: session.meta.mimeType,
      size: session.bytesWritten,
      hash: await sha256Hex(session.hashChunks),
      createdAt: new Date().toISOString(),
    };
    await writeEvidenceMeta(session.id, record);
    return record;
  }

  // Backend localStorage (npm test): belum ada apa pun di disk, semua masih
  // di fallbackChunks -> gabung & tulis sekali kayak sebelumnya.
  const bytes = concatChunks(session.fallbackChunks);
  const record = {
    id: session.id,
    caseId: session.caseId,
    name: session.meta.name,
    mimeType: session.meta.mimeType,
    size: bytes.length,
    hash: await sha256Hex(session.fallbackChunks),
    createdAt: new Date().toISOString(),
  };
  await writeEvidence(session.id, record, bytes);
  return record;
}

/**
 * Batalin sesi yang masih hidup di memory (upload gagal di tengah jalan,
 * atau user pencet "batal"). Beda kasus sama "app di-force-close pas lagi
 * upload" — kalau app ke-kill, sessionId ini sendiri ikut lenyap dari
 * memory sebelum sempet dipanggil. Itu kelas masalah terpisah (orphan
 * sweep pas startup), BELUM diimplementasi di sini — jangan dikira
 * abortEvidence ini nutup kasus itu juga.
 *
 * Sesi dihapus dari memory setelah dipanggil, sukses maupun gagal — sama
 * kayak finishEvidence, sesi yang udah coba dibatalin tidak boleh dipakai
 * lagi.
 *
 * @param {string} sessionId
 */
export async function abortEvidence(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) {
    throw new EvidenceStorageError('NOT_FOUND', `Sesi evidence "${sessionId}" tidak ditemukan (sudah selesai, atau salah ID).`);
  }
  sessions.delete(sessionId);

  if (hasCapacitor()) {
    // Chunk yang udah keburu ditulis appendEvidence ada di evidence/{id}/
    // (folder, belum ada meta.json karena finishEvidence belum dipanggil).
    // Hapus seluruh folder itu -- session.id digenerate internal
    // (generateEvidenceId()), bukan dari input user, jadi aman dipake
    // bangun path tanpa sanitisasi tambahan.
    const Filesystem = window.Capacitor.Plugins.Filesystem;
    try {
      await Filesystem.rmdir({ path: `${EVIDENCE_DIR}/${session.id}`, directory: FS_DIRECTORY, recursive: true });
    } catch {
      // Folder belum sempet ada sama sekali (abort sebelum appendEvidence
      // pertama) -> rmdir gagal, itu wajar, bukan error buat dilaporkan.
    }
    return;
  }

  // Backend localStorage: belum ada apa pun ditulis ke disk sebelum finish
  // (semua masih di session.fallbackChunks, in-memory), jadi hapus sesi
  // dari Map di atas udah cukup -- fallbackChunks ikut kebuang bareng.
}

/**
 * Ambil semua evidence milik satu Case (metadata doang, bukan isi file).
 *
 * Desain sengaja: caseId yang bentuknya valid (teks, nggak kosong) tapi
 * nggak exist di caseStorage BUKAN error di sini — modul ini nggak gantung
 * ke caseStorage (lihat catatan di atas file), jadi "nggak ketemu case"
 * dan "ketemu case tapi evidence-nya nol" hasilnya sama: array kosong.
 * Error cuma buat caseId yang secara bentuk aja salah.
 *
 * @param {string} caseId
 * @returns {Promise<Array<object>>} metadata evidence, urut dari yang paling lama
 */
export async function listEvidence(caseId) {
  await init();
  if (typeof caseId !== 'string' || !caseId.trim()) {
    throw new EvidenceStorageError('INVALID_DATA', 'caseId wajib teks, tidak boleh kosong.');
  }
  const all = await readAllMeta();
  return all
    .filter((m) => m.caseId === caseId)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
}

/**
 * Ambil metadata SATU evidence by id, lintas case (nggak perlu tau caseId-nya).
 *
 * @param {string} id
 * @returns {Promise<object>} metadata evidence
 */
export async function getEvidenceMeta(id) {
  await init();
  if (typeof id !== 'string' || !id.trim()) {
    throw new EvidenceStorageError('INVALID_DATA', 'id wajib teks, tidak boleh kosong.');
  }
  const all = await readAllMeta();
  const found = all.find((m) => m.id === id);
  if (!found) {
    throw new EvidenceStorageError('NOT_FOUND', `Evidence "${id}" tidak ditemukan.`);
  }
  return found;
}

/**
 * Baca ISI file evidence (bukan cuma metadatanya) buat ditampilin/didownload.
 *
 * Validasi format id dilakuin DULU sebelum nyentuh filesystem sama sekali —
 * lihat catatan di EVIDENCE_ID_PATTERN kenapa ini penting (bukan cuma soal
 * data gak valid, tapi soal path yang dikirim ke plugin native).
 *
 * @param {string} id
 * @returns {Promise<{meta: object, bytes: Uint8Array}>}
 */
export async function readEvidence(id) {
  await init();
  if (typeof id !== 'string' || !EVIDENCE_ID_PATTERN.test(id)) {
    throw new EvidenceStorageError('INVALID_DATA', `id evidence tidak valid: "${id}".`);
  }

  const meta = await getEvidenceMeta(id); // sekalian mastiin evidence-nya exist (NOT_FOUND kalau nggak)

  // Evidence 0 byte (finish tanpa append sama sekali) -> data.bin MEMANG
  // nggak pernah dibikin di backend Capacitor (appendFile cuma kepanggil
  // kalau ada chunk). Jangan coba baca filesystem buat kasus ini, meta.size
  // udah ngasih tau jawabannya duluan.
  if (meta.size === 0) {
    return { meta, bytes: new Uint8Array(0) };
  }

  if (hasCapacitor()) {
    const Filesystem = window.Capacitor.Plugins.Filesystem;
    try {
      const res = await Filesystem.readFile({
        path: `${EVIDENCE_DIR}/${id}/data.bin`,
        directory: FS_DIRECTORY,
        // tanpa 'encoding': balik base64 biner apa adanya, sama kayak appendFile.
      });
      return { meta, bytes: base64ToUint8(res.data) };
    } catch (err) {
      throw new EvidenceStorageError('IO_ERROR', `Gagal membaca isi evidence "${id}": ${err.message}`);
    }
  }

  const store = getStore();
  const raw = store.getItem(PREFIX + id);
  if (!raw) {
    // Harusnya gak kejadian (getEvidenceMeta di atas udah nemu meta-nya),
    // tapi kalau kejadian (race/corrupt), lebih aman NOT_FOUND daripada crash.
    throw new EvidenceStorageError('NOT_FOUND', `Evidence "${id}" tidak ditemukan.`);
  }
  const parsed = JSON.parse(raw);
  return { meta, bytes: base64ToUint8(parsed.dataBase64) };
}

/**
 * Hapus SATU evidence permanen (metadata + isi file). TIDAK BISA DIBATALIN
 * -- beda kelas sama abortEvidence (yang buang sesi belum-jadi/sampah).
 * Pemanggil (UI) wajib konfirmasi ke user dulu sebelum manggil ini.
 *
 * Validasi format id dilakuin DULU sebelum nyentuh filesystem, pola sama
 * persis kayak readEvidence (lihat catatan di EVIDENCE_ID_PATTERN).
 *
 * @param {string} id
 */
export async function deleteEvidence(id) {
  await init();
  if (typeof id !== 'string' || !EVIDENCE_ID_PATTERN.test(id)) {
    throw new EvidenceStorageError('INVALID_DATA', `id evidence tidak valid: "${id}".`);
  }

  await getEvidenceMeta(id); // sekalian mastiin evidence-nya exist (NOT_FOUND kalau nggak)

  if (hasCapacitor()) {
    const Filesystem = window.Capacitor.Plugins.Filesystem;
    try {
      // Sekali rmdir nutup data.bin + meta.json berbarengan -- nggak perlu
      // peduli evidence-nya 0 byte (data.bin nggak pernah ada) apa nggak.
      await Filesystem.rmdir({ path: `${EVIDENCE_DIR}/${id}`, directory: FS_DIRECTORY, recursive: true });
    } catch (err) {
      throw new EvidenceStorageError('IO_ERROR', `Gagal menghapus evidence "${id}": ${err.message}`);
    }
    return;
  }

  guard(() => getStore().removeItem(PREFIX + id));
}

// --- Internal ---

/**
 * Baca metadata SEMUA evidence yang pernah di-finish, lintas case.
 * Satu folder/entry yang korup atau nggak lengkap di-skip, bukan
 * menjatuhkan seluruh list — satu evidence rusak nggak boleh bikin
 * fitur "lihat daftar evidence" ikut mati.
 */
async function readAllMeta() {
  if (hasCapacitor()) {
    const Filesystem = window.Capacitor.Plugins.Filesystem;
    let entries;
    try {
      const res = await Filesystem.readdir({ path: EVIDENCE_DIR, directory: FS_DIRECTORY });
      entries = res.files ?? [];
    } catch {
      // Folder 'evidence' belum pernah dibuat (belum ada evidence sama sekali sejak install).
      return [];
    }

    const metas = [];
    for (const entry of entries) {
      const name = typeof entry === 'string' ? entry : entry.name;
      try {
        const metaRes = await Filesystem.readFile({
          path: `${EVIDENCE_DIR}/${name}/meta.json`,
          directory: FS_DIRECTORY,
          encoding: 'utf8',
        });
        metas.push(JSON.parse(metaRes.data));
      } catch {
        // meta.json hilang/korup untuk satu id -> skip entry ini saja.
      }
    }
    return metas;
  }

  const store = getStore();
  const metas = [];
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (!key || !key.startsWith(PREFIX)) continue;
    try {
      const parsed = JSON.parse(store.getItem(key));
      if (parsed?.meta) metas.push(parsed.meta);
    } catch {
      // Satu key korup -> skip, jangan jatuhin semua list.
    }
  }
  return metas;
}

function concatChunks(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** Uint8Array -> base64. Dipotong per-chunk biar nggak overflow call stack buat data gede. */
function uint8ToBase64(bytes) {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** base64 -> Uint8Array. Kebalikan uint8ToBase64(), dipakai readEvidence. */
function base64ToUint8(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Tulis meta.json doang buat backend Capacitor. data.bin udah selesai
 * ditulis progresif lewat appendEvidence (chunk demi chunk), jadi di sini
 * cuma nutup sesi dengan metadatanya.
 */
async function writeEvidenceMeta(id, record) {
  const Filesystem = window.Capacitor.Plugins.Filesystem;
  const base = `${EVIDENCE_DIR}/${id}`;
  try {
    await Filesystem.writeFile({
      path: `${base}/meta.json`,
      data: JSON.stringify(record),
      directory: FS_DIRECTORY,
      encoding: 'utf8',
      recursive: true,
    });
  } catch (err) {
    // Rollback: data.bin (dari appendEvidence) sudah ada tapi meta.json
    // gagal -> hapus seluruh folder biar nggak nyangkut yatim.
    try {
      await Filesystem.rmdir({ path: base, directory: FS_DIRECTORY, recursive: true });
    } catch {
      // Rollback gagal pun nggak fatal buat sesi ini.
    }
    throw new EvidenceStorageError('IO_ERROR', `Gagal menulis metadata evidence "${id}": ${err.message}`);
  }
}

/**
 * Backend localStorage doang (dipakai npm test, bukan device beneran).
 * Path Capacitor TIDAK lewat sini lagi -- lihat appendEvidence +
 * writeEvidenceMeta.
 */
async function writeEvidence(id, record, bytes) {
  const base64 = uint8ToBase64(bytes);
  const payload = JSON.stringify({ meta: record, dataBase64: base64 });
  guard(() => getStore().setItem(PREFIX + id, payload));
}

function getStore() {
  const store = globalThis.localStorage;
  if (!store) throw new Error('localStorage tidak ada di lingkungan ini');
  return store;
}

function guard(fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof EvidenceStorageError) throw err;
    const isQuota = err?.name === 'QuotaExceededError' || err?.code === 22 || err?.code === 1014;
    throw new EvidenceStorageError(
      isQuota ? 'QUOTA' : 'IO_ERROR',
      isQuota ? 'Penyimpanan penuh.' : `Gagal mengakses penyimpanan: ${err.message}`
    );
  }
}
