// Tes logika merge/judul/urutan Arusin Notes. Jalan: npm test
// (node --test, tanpa dependensi).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { judulDari, pratinjauDari, mergeNotes, urutTampil } = require("../src/main.js");

const n = (id, body, updated_at, extra = {}) => ({
  id, body, pinned: false, deleted: false,
  created_at: 1, updated_at, ...extra,
});

test("judul dari baris pertama yang tidak kosong", () => {
  assert.equal(judulDari("belanja\ntelur"), "belanja");
  assert.equal(judulDari("\n\n  judul telat  \nisi"), "judul telat");
  assert.equal(judulDari(""), "catatan kosong");
  assert.equal(judulDari("   \n  "), "catatan kosong");
  assert.equal(pratinjauDari("judul\nbaris dua\nbaris tiga"), "baris dua baris tiga");
  assert.equal(pratinjauDari("cuma judul"), "tidak ada teks lain");
});

test("merge: updated_at terbaru menang per id", () => {
  const lokal = [n("a", "versi lama", 100), n("b", "cuma lokal", 100)];
  const server = [n("a", "versi baru", 200), n("c", "cuma server", 50)];
  const hasil = mergeNotes(lokal, server);
  const per = Object.fromEntries(hasil.map((x) => [x.id, x.body]));
  assert.deepEqual(per, { a: "versi baru", b: "cuma lokal", c: "cuma server" });
  // urutan argumen tidak mengubah pemenang
  const balik = mergeNotes(server, lokal);
  assert.equal(balik.find((x) => x.id === "a").body, "versi baru");
});

test("merge: tombstone yang lebih baru menghapus, yang lama tidak menghidupkan", () => {
  const hidup = n("a", "isi", 100);
  const hapusBaru = n("a", "", 200, { deleted: true });
  assert.equal(mergeNotes([hidup], [hapusBaru])[0].deleted, true);
  // perangkat lain yang belum sinkron masih pegang versi hidup lama:
  // tombstone tetap menang, catatan tidak hidup lagi.
  assert.equal(mergeNotes([hapusBaru], [hidup])[0].deleted, true);
  // tapi edit yang lebih baru dari hapus memang menang (diubah lagi).
  const editBaru = n("a", "ditulis ulang", 300);
  const hasil = mergeNotes([hapusBaru], [editBaru])[0];
  assert.equal(hasil.deleted, false);
  assert.equal(hasil.body, "ditulis ulang");
});

test("merge: seri updated_at -> tombstone menang, lalu pinned", () => {
  const hidup = n("a", "isi", 100);
  const hapus = n("a", "", 100, { deleted: true });
  assert.equal(mergeNotes([hidup], [hapus])[0].deleted, true);
  assert.equal(mergeNotes([hapus], [hidup])[0].deleted, true);
  const pin = n("b", "isi", 100, { pinned: true });
  const biasa = n("b", "isi", 100);
  assert.equal(mergeNotes([biasa], [pin])[0].pinned, true);
  assert.equal(mergeNotes([pin], [biasa])[0].pinned, true);
});

test("merge: id rusak dibuang, daftar kosong aman", () => {
  assert.deepEqual(mergeNotes([], []), []);
  assert.deepEqual(mergeNotes(null, undefined), []);
  assert.equal(mergeNotes([{ body: "tanpa id" }, n("a", "ok", 1)], []).length, 1);
});

test("urut tampil: disematkan dulu, lalu terakhir diubah, tombstone disembunyikan", () => {
  const daftar = [
    n("lama", "x", 100),
    n("pin-lama", "x", 50, { pinned: true }),
    n("baru", "x", 300),
    n("hapus", "", 999, { deleted: true }),
    n("pin-baru", "x", 200, { pinned: true }),
  ];
  assert.deepEqual(
    urutTampil(daftar).map((x) => x.id),
    ["pin-baru", "pin-lama", "baru", "lama"]);
});
