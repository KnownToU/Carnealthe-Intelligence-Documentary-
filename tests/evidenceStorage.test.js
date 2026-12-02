/**
 * Tes evidenceStorage (Node, tanpa browser).
 * Jalankan: npm test
 *
 * Nutup begin/append/finish (termasuk streaming per-chunk) + listEvidence +
 * getEvidenceMeta + readEvidence. abortEvidence/deleteEvidence belum ada,
 * jadi belum dites di sini.
 *
 * beginEvidence() sekarang validasi caseId exist lewat caseStorage.getCase(),
 * jadi tes di sini bikin case ASLI dulu (cs.createCase()) buat dipake
 * sebagai caseId, bukan string sembarang kayak "case_abc".
 */

import assert from 'node:assert/strict';

// --- localStorage tiruan, pola sama kayak tests/installer.test.js dulu ---
const data = new Map();
const ls = {
  failSet: false,
  get length() { return data.size; },
  key(i) { return [...data.keys()][i] ?? null; },
  getItem(k) { return data.has(k) ? data.get(k) : null; },
  setItem(k, v) {
    if (ls.failSet) {
      const e = new Error('quota penuh');
      e.name = 'QuotaExceededError';
      throw e;
    }
    data.set(k, String(v));
  },
  removeItem(k) { data.delete(k); },
  clear() { data.clear(); },
};
globalThis.localStorage = ls;

const cs = await import('../src/services/caseStorage.js');
const es = await import('../src/services/evidenceStorage.js');

// beginEvidence sekarang validasi caseId exist (lewat caseStorage.getCase),
// jadi tes di bawah butuh case ASLI, bukan string sembarang kayak "case_abc".
const caseAbc = (await cs.createCase('Case Abc (tes)')).id;
const caseXyz = (await cs.createCase('Case Xyz (tes)')).id;

let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log('PASS', name);
  } catch (e) {
    failed++;
    console.log('FAIL', name, '\n     ', e.message);
  }
}

async function rejectsCode(promise, code) {
  try {
    await promise;
  } catch (e) {
    assert.equal(e.code, code, `code seharusnya ${code}, dapat ${e.code} (${e.message})`);
    return;
  }
  assert.fail(`seharusnya melempar error ${code}`);
}

await test('beginEvidence: tolak caseId kosong/bukan teks', async () => {
  await rejectsCode(es.beginEvidence(''), 'INVALID_DATA');
  await rejectsCode(es.beginEvidence(null), 'INVALID_DATA');
});

await test('beginEvidence: tolak caseId yang formatnya benar tapi tidak exist di caseStorage', async () => {
  await rejectsCode(es.beginEvidence('case_ngawur123'), 'NOT_FOUND');
});

await test('appendEvidence: tolak sessionId salah dan chunk bukan Uint8Array', async () => {
  const sid = await es.beginEvidence(caseAbc);
  await rejectsCode(es.appendEvidence('sesi_ngawur', new Uint8Array()), 'NOT_FOUND');
  await rejectsCode(es.appendEvidence(sid, 'bukan uint8array'), 'INVALID_DATA');
  // sesi masih hidup, belum di-finish -> buang biar gak nyampah ke tes lain
  await es.finishEvidence(sid);
});

await test('finishEvidence: tanpa chunk apa pun -> size 0, hash ditunda (null)', async () => {
  const sid = await es.beginEvidence(caseAbc, { name: 'kosong.txt' });
  const rec = await es.finishEvidence(sid);
  assert.equal(rec.size, 0);
  assert.equal(rec.hash, null);

await test('finishEvidence: tanpa chunk apa pun -> size 0, hash SHA-256 string kosong', async () => {
  const sid = await es.beginEvidence(caseAbc, { name: 'kosong.txt' });
  const rec = await es.finishEvidence(sid);
  assert.equal(rec.size, 0);
  assert.equal(rec.hash, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(rec.caseId, caseAbc);
  assert.equal(rec.name, 'kosong.txt');
});

await test('finishEvidence: gabung multi-chunk, hash ditunda (null), caseId & meta nyambung', async () => {
await test('finishEvidence: gabung multi-chunk, hash SHA-256 bener, caseId & meta nyambung', async () => {
  const sid = await es.beginEvidence(caseXyz, { name: 'abc.bin', mimeType: 'text/plain' });
  await es.appendEvidence(sid, new TextEncoder().encode('a'));
  await es.appendEvidence(sid, new TextEncoder().encode('b'));
  await es.appendEvidence(sid, new TextEncoder().encode('c'));
  const rec = await es.finishEvidence(sid);

  assert.equal(rec.size, 3);
  assert.equal(rec.hash, null);
  assert.equal(rec.hash, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(rec.caseId, caseXyz);
  assert.equal(rec.name, 'abc.bin');
  assert.equal(rec.mimeType, 'text/plain');
  assert.ok(rec.id.startsWith('ev_'));
  assert.ok(new Date(rec.createdAt).toString() !== 'Invalid Date');
});

await test('finishEvidence: data beneran kesimpen & bisa dibaca balik utuh', async () => {
  const sid = await es.beginEvidence(caseXyz, { name: 'roundtrip.bin' });
  const original = new TextEncoder().encode('abc');
  await es.appendEvidence(sid, original);
  const rec = await es.finishEvidence(sid);

  const raw = ls.getItem('cid:evidence:' + rec.id);
  assert.ok(raw, 'tidak ketemu di localStorage');
  const parsed = JSON.parse(raw);
  assert.deepEqual(parsed.meta, rec);

  const roundtrip = Uint8Array.from(atob(parsed.dataBase64), c => c.charCodeAt(0));
  assert.deepEqual(roundtrip, original);
});

await test('finishEvidence: sesi yang sama tidak bisa di-finish dua kali', async () => {
  const sid = await es.beginEvidence(caseXyz);
  await es.finishEvidence(sid);
  await rejectsCode(es.finishEvidence(sid), 'NOT_FOUND');
});

await test('finishEvidence: sessionId ngawur ditolak', async () => {
  await rejectsCode(es.finishEvidence('tidak_pernah_ada'), 'NOT_FOUND');
});

await test('default meta: name/mimeType jatuh ke default kalau tidak dikasih', async () => {
  const sid = await es.beginEvidence(caseXyz);
  const rec = await es.finishEvidence(sid);
  assert.equal(rec.name, 'evidence');
  assert.equal(rec.mimeType, 'application/octet-stream');
});

await test('abortEvidence: sessionId ngawur ditolak', async () => {
  await rejectsCode(es.abortEvidence('tidak_pernah_ada'), 'NOT_FOUND');
});

await test('abortEvidence: sesi yang dibatalin tidak bisa di-finish/append/abort lagi', async () => {
  const sid = await es.beginEvidence(caseAbc, { name: 'batal.bin' });
  await es.appendEvidence(sid, new TextEncoder().encode('sebagian'));
  await es.abortEvidence(sid);

  await rejectsCode(es.appendEvidence(sid, new Uint8Array()), 'NOT_FOUND');
  await rejectsCode(es.finishEvidence(sid), 'NOT_FOUND');
  await rejectsCode(es.abortEvidence(sid), 'NOT_FOUND');
});

await test('abortEvidence: evidence yang dibatalin tidak muncul di listEvidence', async () => {
  const sid = await es.beginEvidence(caseAbc, { name: 'jangan-muncul.bin' });
  await es.appendEvidence(sid, new TextEncoder().encode('x'));
  await es.abortEvidence(sid);

  const list = await es.listEvidence(caseAbc);
  assert.ok(!list.some((m) => m.name === 'jangan-muncul.bin'));
});

await test('listEvidence: tolak caseId kosong/bukan teks', async () => {
  await rejectsCode(es.listEvidence(''), 'INVALID_DATA');
  await rejectsCode(es.listEvidence(null), 'INVALID_DATA');
});

await test('listEvidence: caseId valid tapi nggak punya evidence -> array kosong (bukan error)', async () => {
  const result = await es.listEvidence('case_sepi_banget');
  assert.deepEqual(result, []);
});

await test('listEvidence: cuma balikin evidence milik caseId yang diminta, urut dari paling lama', async () => {
  const caseA = (await cs.createCase('Case A (tes listEvidence)')).id;
  const caseB = (await cs.createCase('Case B (tes listEvidence)')).id;

  const s1 = await es.beginEvidence(caseA, { name: 'satu.txt' });
  const rec1 = await es.finishEvidence(s1);
  const s2 = await es.beginEvidence(caseB, { name: 'punya-b.txt' });
  await es.finishEvidence(s2);
  const s3 = await es.beginEvidence(caseA, { name: 'dua.txt' });
  const rec3 = await es.finishEvidence(s3);

  const list = await es.listEvidence(caseA);
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((m) => m.id), [rec1.id, rec3.id]);
  assert.ok(list.every((m) => m.caseId === caseA));
});

await test('getEvidenceMeta: tolak id kosong/bukan teks', async () => {
  await rejectsCode(es.getEvidenceMeta(''), 'INVALID_DATA');
  await rejectsCode(es.getEvidenceMeta(null), 'INVALID_DATA');
});

await test('getEvidenceMeta: id nggak exist -> NOT_FOUND', async () => {
  await rejectsCode(es.getEvidenceMeta('ev_ngawur_123'), 'NOT_FOUND');
});

await test('getEvidenceMeta: id exist -> balikin metadata yang sama persis dengan hasil finishEvidence', async () => {
  const sid = await es.beginEvidence(caseXyz, { name: 'cek-meta.bin' });
  const rec = await es.finishEvidence(sid);
  const meta = await es.getEvidenceMeta(rec.id);
  assert.deepEqual(meta, rec);
});

await test('readEvidence: tolak id yang formatnya bukan hasil generateEvidenceId (termasuk percobaan path traversal)', async () => {
  await rejectsCode(es.readEvidence('../../etc/passwd'), 'INVALID_DATA');
  await rejectsCode(es.readEvidence(''), 'INVALID_DATA');
  await rejectsCode(es.readEvidence(null), 'INVALID_DATA');
  await rejectsCode(es.readEvidence('ev_ada/slash'), 'INVALID_DATA');
});

await test('readEvidence: id format valid tapi gak exist -> NOT_FOUND (bukan IO_ERROR)', async () => {
  await rejectsCode(es.readEvidence('ev_tidakpernahada123'), 'NOT_FOUND');
});

await test('readEvidence: isi bytes balik SAMA PERSIS kayak yang di-append, lintas beberapa chunk', async () => {
  const sid = await es.beginEvidence(caseXyz, { name: 'roundtrip.bin', mimeType: 'application/octet-stream' });
  const chunk1 = new Uint8Array([1, 2, 3, 4, 5]);
  const chunk2 = new Uint8Array([255, 0, 128, 64]);
  await es.appendEvidence(sid, chunk1);
  await es.appendEvidence(sid, chunk2);
  const rec = await es.finishEvidence(sid);

  const { meta, bytes } = await es.readEvidence(rec.id);
  assert.deepEqual(meta, rec);
  assert.deepEqual([...bytes], [...chunk1, ...chunk2]);
});

await test('readEvidence: evidence 0 byte (finish tanpa append) -> bytes kosong, bukan error', async () => {
  const sid = await es.beginEvidence(caseXyz);
  const rec = await es.finishEvidence(sid);
  const { bytes } = await es.readEvidence(rec.id);
  assert.equal(bytes.length, 0);
});

await test('deleteEvidence: tolak id yang formatnya bukan hasil generateEvidenceId (termasuk percobaan path traversal)', async () => {
  await rejectsCode(es.deleteEvidence('../../etc/passwd'), 'INVALID_DATA');
  await rejectsCode(es.deleteEvidence(''), 'INVALID_DATA');
  await rejectsCode(es.deleteEvidence(null), 'INVALID_DATA');
});

await test('deleteEvidence: id format valid tapi gak exist -> NOT_FOUND', async () => {
  await rejectsCode(es.deleteEvidence('ev_tidakpernahada123'), 'NOT_FOUND');
});

await test('deleteEvidence: evidence beneran ilang -> getEvidenceMeta & readEvidence & listEvidence nggak nemuin lagi', async () => {
  const sid = await es.beginEvidence(caseXyz, { name: 'bakal-dihapus.bin' });
  await es.appendEvidence(sid, new TextEncoder().encode('data'));
  const rec = await es.finishEvidence(sid);

  await es.deleteEvidence(rec.id);

  await rejectsCode(es.getEvidenceMeta(rec.id), 'NOT_FOUND');
  await rejectsCode(es.readEvidence(rec.id), 'NOT_FOUND');
  const list = await es.listEvidence(caseXyz);
  assert.ok(!list.some((m) => m.id === rec.id));
});

await test('deleteEvidence: dipanggil dua kali -> kedua kalinya NOT_FOUND (bukan diem-diem sukses)', async () => {
  const sid = await es.beginEvidence(caseXyz, { name: 'hapus-dua-kali.bin' });
  const rec = await es.finishEvidence(sid);

  await es.deleteEvidence(rec.id);
  await rejectsCode(es.deleteEvidence(rec.id), 'NOT_FOUND');
});

console.log(failed === 0 ? '\nSEMUA TES LULUS' : `\n${failed} TES GAGAL`);
process.exit(failed === 0 ? 0 : 1);
