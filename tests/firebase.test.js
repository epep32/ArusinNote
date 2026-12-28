// Tes logika Firebase Arusin Notes (payload Firestore, cap
// 900 KB, parsing respons signIn/refresh). Jalan: npm test
// (node --test, tanpa dependensi, tanpa jaringan).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  BATAS_PAYLOAD_FIREBASE, ukuranUtf8, cekPayloadFirebase,
  dokumenFirestore, notesDariDokumenFirestore, postBodyGoogle,
  parseMasukFirebase, parseRefreshFirebase,
} = require("../src/main.js");

const n = (id, body, updated_at, extra = {}) => ({
  id, body, pinned: false, deleted: false,
  created_at: 1, updated_at, ...extra,
});

test("dokumen firestore: payload stringValue JSON + updated_at integerValue", () => {
  const notes = [n("a", "halo\ndunia", 100), n("b", "", 200, { deleted: true })];
  const doc = dokumenFirestore(notes, 1234567890);
  assert.deepEqual(JSON.parse(doc.fields.payload.stringValue), notes);
  assert.equal(doc.fields.updated_at.integerValue, "1234567890");
  // bolak-balik utuh, tombstone ikut
  assert.deepEqual(notesDariDokumenFirestore(doc), notes);
});

test("notes dari dokumen: kosong aman, rusak error jelas", () => {
  assert.deepEqual(notesDariDokumenFirestore(null), []);
  assert.deepEqual(notesDariDokumenFirestore({}), []);
  assert.deepEqual(notesDariDokumenFirestore({ fields: {} }), []);
  assert.deepEqual(
    notesDariDokumenFirestore({ fields: { payload: { stringValue: "" } } }), []);
  assert.throws(
    () => notesDariDokumenFirestore(
      { fields: { payload: { stringValue: "{bukan json" } } }),
    /rusak/);
  assert.throws(
    () => notesDariDokumenFirestore(
      { fields: { payload: { stringValue: "{\"bukan\":\"daftar\"}" } } }),
    /rusak/);
});

test("cap payload 900 KB dicek sebelum kirim, dihitung utf-8", () => {
  assert.equal(BATAS_PAYLOAD_FIREBASE, 900 * 1024);
  const kecil = cekPayloadFirebase([n("a", "halo", 1)]);
  assert.equal(kecil.ok, true);
  assert.equal(kecil.bytes, ukuranUtf8(kecil.payload));
  // karakter multi-byte kehitung byte-nya, bukan jumlah karakter
  assert.equal(ukuranUtf8("é"), 2);

  const gede = [n("a", "x".repeat(901 * 1024), 1)];
  const cek = cekPayloadFirebase(gede);
  assert.equal(cek.ok, false);
  assert.ok(cek.bytes > BATAS_PAYLOAD_FIREBASE);
  assert.throws(() => dokumenFirestore(gede, 1), /900 KB/);
});

test("postBody google ter-encode", () => {
  assert.equal(
    postBodyGoogle("abc.def-ghi_jkl"),
    "id_token=abc.def-ghi_jkl&providerId=google.com");
  assert.equal(
    postBodyGoogle("a+b/c="),
    "id_token=a%2Bb%2Fc%3D&providerId=google.com");
});

test("parse respons signInWithIdp", () => {
  const sesi = parseMasukFirebase({
    idToken: "id-1", refreshToken: "refresh-1", localId: "uid1",
    email: "a@b.c", expiresIn: "3600",
  });
  assert.deepEqual(sesi, {
    idToken: "id-1", refreshToken: "refresh-1", uid: "uid1",
    email: "a@b.c", expiresIn: 3600,
  });
  assert.throws(() => parseMasukFirebase({ idToken: "x" }), /tidak lengkap/);
  assert.throws(() => parseMasukFirebase(null), /tidak lengkap/);
});

test("parse respons refresh securetoken (snake_case, rotasi token)", () => {
  const sesi = parseRefreshFirebase({
    id_token: "id-2", refresh_token: "refresh-2", user_id: "uid1",
    expires_in: "3600", token_type: "Bearer",
  });
  assert.deepEqual(sesi, {
    idToken: "id-2", refreshToken: "refresh-2", uid: "uid1",
    expiresIn: 3600,
  });
  assert.throws(() => parseRefreshFirebase({ id_token: "x" }), /tidak lengkap/);
  assert.throws(() => parseRefreshFirebase({}), /tidak lengkap/);
});
