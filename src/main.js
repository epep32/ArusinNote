// Arusin Notes — frontend vanilla JS.
// Data lokal + sinkron disimpan lewat Rust (file JSON di folder data
// aplikasi). Di sini: daftar catatan, cari, edit, pin, hapus
// (tombstone), autosave, login Google, dan merge sinkron.
//
// Bentuk catatan:
//   { id, body, pinned, deleted, created_at, updated_at }
// Judul = baris pertama yang tidak kosong dari body.
// Hapus tidak membuang catatan dari data: deleted=true + body
// dikosongkan (tombstone), supaya hapus ikut menyebar saat sinkron
// dan catatan lama dari perangkat lain tidak hidup lagi.
//
// Sinkron: Firebase utama (login Google -> Firestore dokumen
// users/{uid}/sync/notes, payload JSON satu field). Server lama
// Cloudflare (/notes, Bearer) tetap jalan sebagai dual-write +
// fallback selama token lamanya ada; token manual murni
// Cloudflare seperti dulu. Merge-nya sama persis di semua jalur.

"use strict";

// ------------------------------------------------------------ logika murni
// (dipisah biar bisa dites di node: tests/)

function judulDari(body) {
  for (const baris of String(body || "").split("\n")) {
    const bersih = baris.trim();
    if (bersih) return bersih;
  }
  return "catatan kosong";
}

function pratinjauDari(body) {
  const baris = String(body || "").split("\n").map((b) => b.trim()).filter(Boolean);
  return baris.length > 1 ? baris.slice(1).join(" ") : "tidak ada teks lain";
}

// Merge dua daftar catatan per id: updated_at terbaru menang.
// Seri (updated_at sama): tombstone menang atas yang hidup, lalu
// yang pinned menang — deterministik, hasil sama di semua perangkat.
// Id yang cuma ada di satu sisi ikut apa adanya.
function mergeNotes(a, b) {
  const peta = new Map();
  for (const daftar of [a || [], b || []]) {
    for (const n of daftar) {
      if (!n || typeof n.id !== "string" || !n.id) continue;
      const lama = peta.get(n.id);
      if (!lama || menang(n, lama)) peta.set(n.id, n);
    }
  }
  return [...peta.values()];
}

function menang(baru, lama) {
  const ub = Number(baru.updated_at) || 0;
  const ul = Number(lama.updated_at) || 0;
  if (ub !== ul) return ub > ul;
  if (Boolean(baru.deleted) !== Boolean(lama.deleted)) return Boolean(baru.deleted);
  if (Boolean(baru.pinned) !== Boolean(lama.pinned)) return Boolean(baru.pinned);
  return false;
}

// Urutan tampil: yang disematkan dulu, lalu terakhir diubah.
function urutTampil(notes) {
  return notes
    .filter((n) => !n.deleted)
    .slice()
    .sort((x, y) =>
      (Number(y.pinned) - Number(x.pinned)) ||
      ((Number(y.updated_at) || 0) - (Number(x.updated_at) || 0)));
}

// -------------------------------------------------- firebase (logika murni)

// Batas dokumen Firestore 1 MiB; payload notes dibatasi 900 KB
// (turun dari 2 MB di Cloudflare) biar masih ada ruang buat
// overhead field dokumen.
const BATAS_PAYLOAD_FIREBASE = 900 * 1024;

function ukuranUtf8(teks) {
  return new TextEncoder().encode(teks).length;
}

function payloadNotes(notes) {
  return JSON.stringify(notes || []);
}

// Cek ukuran sebelum kirim ke Firestore. Balikin payload-nya
// sekalian biar tidak stringify dua kali.
function cekPayloadFirebase(notes) {
  const payload = payloadNotes(notes);
  const bytes = ukuranUtf8(payload);
  return { ok: bytes <= BATAS_PAYLOAD_FIREBASE, bytes, batas: BATAS_PAYLOAD_FIREBASE, payload };
}

function pesanPayloadKegedean(bytes) {
  const kb = Math.round(bytes / 1024);
  return "catatan total " + kb + " KB, lewat batas sinkron firebase 900 KB. " +
    "hapus/kurangin catatan yang panjang dulu ya, catatan lokal tetap aman.";
}

// Dokumen Firestore REST: fields.payload stringValue berisi JSON
// daftar catatan, fields.updated_at integerValue (ms).
function dokumenFirestore(notes, sekarang) {
  const cek = cekPayloadFirebase(notes);
  if (!cek.ok) throw new Error(pesanPayloadKegedean(cek.bytes));
  return {
    fields: {
      payload: { stringValue: cek.payload },
      updated_at: { integerValue: String(sekarang) },
    },
  };
}

// Kebalikannya. Dokumen ada tapi payload kosong = belum ada
// catatan. Payload rusak = error jelas, jangan diam-diam kosong
// (bisa menimpa data server dengan daftar kosong).
function notesDariDokumenFirestore(doc) {
  const payload = doc && doc.fields && doc.fields.payload &&
    doc.fields.payload.stringValue;
  if (payload === undefined || payload === null || payload === "") return [];
  let daftar;
  try {
    daftar = JSON.parse(payload);
  } catch (e) {
    throw new Error("data catatan di firebase rusak (payload bukan JSON valid)");
  }
  if (!Array.isArray(daftar)) {
    throw new Error("data catatan di firebase rusak (payload bukan daftar catatan)");
  }
  return daftar;
}

// postBody buat accounts:signInWithIdp (provider google.com).
function postBodyGoogle(idToken) {
  return "id_token=" + encodeURIComponent(idToken) + "&providerId=google.com";
}

// Respons signInWithIdp (camelCase) -> sesi yang kita simpan.
function parseMasukFirebase(body) {
  if (!body || !body.idToken || !body.refreshToken || !body.localId) {
    throw new Error("respons login firebase tidak lengkap");
  }
  return {
    idToken: body.idToken,
    refreshToken: body.refreshToken,
    uid: body.localId,
    email: body.email || "",
    expiresIn: Number(body.expiresIn) || 3600,
  };
}

// Respons securetoken refresh (snake_case). Refresh token bisa
// ikut berotasi; yang baru wajib disimpan menggantikan yang lama.
function parseRefreshFirebase(body) {
  if (!body || !body.id_token || !body.refresh_token) {
    throw new Error("respons refresh sesi firebase tidak lengkap");
  }
  return {
    idToken: body.id_token,
    refreshToken: body.refresh_token,
    uid: body.user_id || "",
    expiresIn: Number(body.expires_in) || 3600,
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    judulDari, pratinjauDari, mergeNotes, urutTampil,
    BATAS_PAYLOAD_FIREBASE, ukuranUtf8, payloadNotes,
    cekPayloadFirebase, pesanPayloadKegedean, dokumenFirestore,
    notesDariDokumenFirestore, postBodyGoogle,
    parseMasukFirebase, parseRefreshFirebase,
  };
}

// ------------------------------------------------------------ aplikasi
// Cuma jalan di webview Tauri (ada window.__TAURI__), bukan di node.

if (typeof window !== "undefined" && window.__TAURI__) {
  const invoke = window.__TAURI__.core.invoke;

  const el = (id) => document.getElementById(id);
  const listEl = el("note-list");
  const emptyEl = el("list-empty");
  const searchEl = el("search");
  const editorEl = el("editor");
  const saveStatusEl = el("save-status");
  const metaEl = el("note-meta");
  const syncStatusEl = el("sync-status");
  const btnPin = el("btn-pin");
  const btnDelete = el("btn-delete");
  const btnLogin = el("btn-login");
  const btnSync = el("btn-sync");
  const btnLogout = el("btn-logout");

  // state.notes: semua catatan termasuk tombstone.
  // state.sync.token/email: sesi Cloudflare lama (arusg_... dari
  //   login Google lama, atau token manual kalau email kosong).
  //   Dipertahankan buat dual-write/fallback/migrasi.
  // state.sync.firebase: { refresh_token, uid, email, migrated }
  //   sesi Firebase. idToken Firebase cuma di memori (umur 1 jam,
  //   diambil ulang pakai refresh_token), tidak disimpan ke file.
  let state = {
    notes: [],
    sync: { token: "", email: "", last_sync: 0, firebase: null },
  };
  let aktifId = null;
  let saveTimer = null;
  let syncTimer = null;
  let syncing = false;
  let loginBerjalan = false;
  let fbIdToken = "";
  let fbIdTokenKedaluwarsa = 0; // ms epoch

  const aktif = () => state.notes.find((n) => n.id === aktifId && !n.deleted) || null;
  const sesiFirebase = () =>
    (state.sync.firebase && state.sync.firebase.refresh_token)
      ? state.sync.firebase : null;
  const sudahLogin = () => Boolean(sesiFirebase() || state.sync.token);

  function idBaru() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "n" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  function formatWaktu(ms) {
    if (!ms) return "";
    const d = new Date(ms);
    const hariIni = new Date();
    const samaHari = d.toDateString() === hariIni.toDateString();
    const jam = d.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" });
    if (samaHari) return "hari ini " + jam;
    return d.toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" }) + " " + jam;
  }

  // ---------------------------------------------------------- simpan lokal
  async function simpanLokal() {
    try {
      await invoke("save_data", { json: JSON.stringify(state) });
      saveStatusEl.textContent = "tersimpan lokal " +
        new Date().toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    } catch (e) {
      saveStatusEl.textContent = "gagal simpan lokal: " + e;
    }
  }

  // Autosave: debounce 400 ms sesudah perubahan terakhir, lalu
  // auto-sinkron (debounce 3 detik) kalau sudah login.
  function jadwalSimpan() {
    saveStatusEl.textContent = "menyimpan...";
    clearTimeout(saveTimer);
    saveTimer = setTimeout(simpanLokal, 400);
    if (sudahLogin()) {
      clearTimeout(syncTimer);
      syncTimer = setTimeout(() => sinkron(false), 3000);
    }
  }

  // ---------------------------------------------------------- tampilan
  function renderList() {
    const kata = searchEl.value.trim().toLowerCase();
    const tampil = urutTampil(state.notes).filter(
      (n) => !kata || n.body.toLowerCase().includes(kata));
    listEl.textContent = "";
    for (const n of tampil) {
      const li = document.createElement("li");
      li.className = "note-item" + (n.id === aktifId ? " aktif" : "");

      const judul = document.createElement("div");
      judul.className = "note-title";
      if (n.pinned) {
        const tag = document.createElement("span");
        tag.className = "pin-tag";
        tag.textContent = "disematkan";
        judul.appendChild(tag);
      }
      judul.appendChild(document.createTextNode(judulDari(n.body)));

      const preview = document.createElement("div");
      preview.className = "note-preview";
      preview.textContent = pratinjauDari(n.body);

      const tanggal = document.createElement("div");
      tanggal.className = "note-date";
      tanggal.textContent = formatWaktu(n.updated_at);

      li.append(judul, preview, tanggal);
      li.addEventListener("click", () => pilih(n.id));
      listEl.appendChild(li);
    }
    emptyEl.hidden = tampil.length > 0;
    emptyEl.textContent = kata
      ? "tidak ada catatan yang cocok dengan pencarian."
      : "belum ada catatan. klik + baru buat mulai.";
  }

  function renderEditor() {
    const n = aktif();
    editorEl.disabled = !n;
    btnPin.disabled = !n;
    btnDelete.disabled = !n;
    if (n) {
      if (editorEl.value !== n.body) editorEl.value = n.body;
      btnPin.textContent = n.pinned ? "lepas sematan" : "sematkan";
      const kata = n.body.trim() ? n.body.trim().split(/\s+/).length : 0;
      metaEl.textContent =
        "dibuat " + formatWaktu(n.created_at) +
        " · diubah " + formatWaktu(n.updated_at) +
        " · " + kata + " kata";
    } else {
      editorEl.value = "";
      metaEl.textContent = "";
    }
  }

  function renderSync() {
    // Tombol login Google tetap muncul selama belum ada sesi
    // Firebase, termasuk kalau lagi pakai token manual / sesi
    // Cloudflare lama (itu jalan migrasinya).
    btnLogin.hidden = Boolean(sesiFirebase());
    btnSync.hidden = !sudahLogin();
    btnLogout.hidden = !sudahLogin();
    btnSync.disabled = syncing || loginBerjalan;
    btnLogin.disabled = loginBerjalan;
  }

  function setSyncStatus(teks, kelas) {
    syncStatusEl.textContent = teks;
    syncStatusEl.className = "sync-status" + (kelas ? " " + kelas : "");
  }

  function statusLoginAwal() {
    const fb = sesiFirebase();
    const terakhir = state.sync.last_sync
      ? " · sinkron terakhir " + formatWaktu(state.sync.last_sync) : "";
    if (fb) {
      setSyncStatus("masuk google lewat firebase" +
        (fb.email ? " sebagai " + fb.email : "") + terakhir +
        (state.sync.token ? " · salinan cloudflare aktif" : ""), "ok");
    } else if (state.sync.token && state.sync.email) {
      setSyncStatus("masuk cloudflare sebagai " + state.sync.email + terakhir +
        " · masuk google buat pindah ke firebase", "ok");
    } else if (state.sync.token) {
      setSyncStatus("sinkron pakai token manual (cloudflare)" + terakhir, "ok");
    } else {
      setSyncStatus("belum masuk, catatan cuma di perangkat ini");
    }
    renderSync();
  }

  function renderSemua() {
    renderList();
    renderEditor();
    renderSync();
  }

  // ---------------------------------------------------------- aksi catatan
  function pilih(id) {
    aktifId = id;
    renderList();
    renderEditor();
  }

  function catatanBaru() {
    const sekarang = Date.now();
    const n = {
      id: idBaru(), body: "", pinned: false, deleted: false,
      created_at: sekarang, updated_at: sekarang,
    };
    state.notes.push(n);
    aktifId = n.id;
    searchEl.value = "";
    renderSemua();
    jadwalSimpan();
    editorEl.focus();
  }

  editorEl.addEventListener("input", () => {
    const n = aktif();
    if (!n) return;
    n.body = editorEl.value;
    n.updated_at = Date.now();
    renderList();
    renderEditorMetaSaja(n);
    jadwalSimpan();
  });

  function renderEditorMetaSaja(n) {
    const kata = n.body.trim() ? n.body.trim().split(/\s+/).length : 0;
    metaEl.textContent =
      "dibuat " + formatWaktu(n.created_at) +
      " · diubah " + formatWaktu(n.updated_at) +
      " · " + kata + " kata";
  }

  btnPin.addEventListener("click", () => {
    const n = aktif();
    if (!n) return;
    n.pinned = !n.pinned;
    n.updated_at = Date.now();
    renderSemua();
    jadwalSimpan();
  });

  btnDelete.addEventListener("click", () => {
    const n = aktif();
    if (!n) return;
    if (!confirm("hapus catatan \"" + judulDari(n.body) + "\"? " +
        (sudahLogin() ? "hapusnya ikut tersinkron ke perangkat lain." : ""))) return;
    n.deleted = true;
    n.body = "";
    n.pinned = false;
    n.updated_at = Date.now();
    const sisa = urutTampil(state.notes);
    aktifId = sisa.length ? sisa[0].id : null;
    renderSemua();
    jadwalSimpan();
  });

  el("btn-new").addEventListener("click", catatanBaru);
  searchEl.addEventListener("input", renderList);

  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
      e.preventDefault();
      catatanBaru();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      searchEl.focus();
      searchEl.select();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      clearTimeout(saveTimer);
      simpanLokal();
      if (sudahLogin()) sinkron(true);
    }
  });

  // ---------------------------------------------------------- sinkron
  // Semua HTTP lewat proxy Rust sync_http (route terbatas di sana).
  async function syncHttp(method, path, token, body) {
    return invoke("sync_http", {
      method, path,
      token: token || null,
      body: body === undefined ? null : body,
    });
  }

  function galatSync(jenis, pesan, status) {
    const e = new Error(pesan);
    e.jenis = jenis;
    e.status = status;
    return e;
  }

  // Merge daftar dari server ke lokal, simpan, render.
  async function terapkanMerge(dariServer) {
    state.notes = mergeNotes(state.notes, dariServer);
    if (aktifId && !aktif()) {
      const sisa = urutTampil(state.notes);
      aktifId = sisa.length ? sisa[0].id : null;
    }
    await simpanLokal();
    renderSemua();
  }

  // ---- Cloudflare lama ----
  async function ambilCloudflare() {
    const ambil = await syncHttp("GET", "/notes", state.sync.token);
    if (ambil.status === 401) {
      throw galatSync("cloudflare401", "token cloudflare ditolak server", 401);
    }
    if (ambil.status !== 200) {
      throw galatSync("http", "server cloudflare " + ambil.status, ambil.status);
    }
    return (ambil.body && ambil.body.notes) || [];
  }

  async function kirimCloudflare() {
    const kirim = await syncHttp("PUT", "/notes", state.sync.token,
      { notes: state.notes });
    if (kirim.status === 401) {
      throw galatSync("cloudflare401", "token cloudflare ditolak server", 401);
    }
    if (kirim.status !== 200) {
      const sebab = kirim.body && kirim.body.error === "too_large"
        ? "catatan kegedean buat server cloudflare (maks 2 MB)"
        : "server cloudflare " + kirim.status;
      throw galatSync("http", sebab, kirim.status);
    }
  }

  // Perilaku lama persis: GET, merge, PUT.
  async function sinkronCloudflarePenuh() {
    await terapkanMerge(await ambilCloudflare());
    await kirimCloudflare();
    state.sync.last_sync = Date.now();
    await simpanLokal();
  }

  function buangTokenCloudflare() {
    state.sync.token = "";
    state.sync.email = "";
  }

  // ---- Firebase ----
  async function dapatIdTokenFirebase() {
    if (fbIdToken && Date.now() < fbIdTokenKedaluwarsa - 60 * 1000) {
      return fbIdToken;
    }
    const fb = sesiFirebase();
    const hasil = await syncHttp("POST", "/firebase/refresh", null, {
      grant_type: "refresh_token",
      refresh_token: fb.refresh_token,
    });
    if (hasil.status === 400) {
      // Refresh token mati (dicabut/kedaluwarsa): harus masuk
      // lagi, data lokal tidak disentuh.
      throw galatSync("refresh400",
        "sesi firebase kedaluwarsa, masuk google lagi ya", 400);
    }
    if (hasil.status !== 200) {
      throw galatSync("http", "refresh sesi firebase gagal (server " +
        hasil.status + ")", hasil.status);
    }
    const sesi = parseRefreshFirebase(hasil.body);
    fbIdToken = sesi.idToken;
    fbIdTokenKedaluwarsa = Date.now() + sesi.expiresIn * 1000;
    if (sesi.refreshToken !== fb.refresh_token) {
      fb.refresh_token = sesi.refreshToken;
      await simpanLokal();
    }
    return fbIdToken;
  }

  function pathFirestore(uid) {
    return "/firestore/users/" + uid + "/sync/notes";
  }

  async function ambilFirestore(idToken, uid) {
    const ambil = await syncHttp("GET", pathFirestore(uid), idToken);
    if (ambil.status === 404) return []; // dokumen belum ada = kosong
    if (ambil.status !== 200) {
      throw galatSync("http", "ambil catatan firebase gagal (server " +
        ambil.status + ")", ambil.status);
    }
    return notesDariDokumenFirestore(ambil.body);
  }

  async function kirimFirestore(idToken, uid) {
    const cek = cekPayloadFirebase(state.notes);
    if (!cek.ok) {
      throw galatSync("payload", pesanPayloadKegedean(cek.bytes));
    }
    const kirim = await syncHttp("PATCH",
      pathFirestore(uid) +
        "?updateMask.fieldPaths=payload&updateMask.fieldPaths=updated_at",
      idToken, dokumenFirestore(state.notes, Date.now()));
    if (kirim.status !== 200) {
      throw galatSync("http", "kirim catatan ke firebase gagal (server " +
        kirim.status + ")", kirim.status);
    }
  }

  // Sinkron Firebase utama: GET Firestore, merge, (kalau token
  // lama ada: GET Cloudflare ikut di-merge, sekalian jalur
  // migrasi + perangkat versi lama tetap kebaca), cek cap, PATCH.
  // Migrasi pertama: sesudah PATCH, GET ulang buat verifikasi,
  // baru tandai migrated. Balikin daftar peringatan (tidak fatal)
  // + bolehDualWrite (false kalau GET Cloudflare gagal, biar
  // salinan lama tidak ketimpa versi yang belum merge isinya).
  async function sinkronFirebase() {
    const fb = sesiFirebase();
    const peringatan = [];
    let bolehDualWrite = Boolean(state.sync.token);
    const idToken = await dapatIdTokenFirebase();

    let gabungan = mergeNotes(state.notes, await ambilFirestore(idToken, fb.uid));

    let migrasiBelumBeres = false;
    if (state.sync.token) {
      try {
        gabungan = mergeNotes(gabungan, await ambilCloudflare());
      } catch (e) {
        bolehDualWrite = false;
        if (e.jenis === "cloudflare401") {
          buangTokenCloudflare();
          bolehDualWrite = false;
          peringatan.push("token cloudflare lama ditolak, dual-write dimatikan");
          await simpanLokal();
        } else {
          migrasiBelumBeres = !fb.migrated;
          peringatan.push("ambil salinan cloudflare gagal (" + e.message + ")" +
            (migrasiBelumBeres ? ", migrasi dicoba lagi sinkron berikutnya" : ""));
        }
      }
    }

    state.notes = gabungan;
    if (aktifId && !aktif()) {
      const sisa = urutTampil(state.notes);
      aktifId = sisa.length ? sisa[0].id : null;
    }
    await simpanLokal();
    renderSemua();

    await kirimFirestore(idToken, fb.uid);

    if (!fb.migrated && !migrasiBelumBeres) {
      try {
        const verifikasi = await ambilFirestore(idToken, fb.uid);
        const idDiServer = new Set(verifikasi.map((n) => n.id));
        if (state.notes.every((n) => idDiServer.has(n.id))) {
          fb.migrated = true;
        } else {
          peringatan.push("verifikasi migrasi firebase belum cocok, dicoba lagi sinkron berikutnya");
        }
      } catch (e) {
        peringatan.push("verifikasi migrasi firebase gagal (" + e.message +
          "), dicoba lagi sinkron berikutnya");
      }
      await simpanLokal();
    }
    return { peringatan, bolehDualWrite };
  }

  async function sinkron(manual) {
    if (!sudahLogin() || syncing) return;
    syncing = true;
    renderSync();
    setSyncStatus("lagi sinkron...");
    try {
      if (sesiFirebase()) {
        try {
          const hasil = await sinkronFirebase();
          state.sync.last_sync = Date.now();
          await simpanLokal();
          // Dual-write salinan ke Cloudflare selama token lama ada.
          if (hasil.bolehDualWrite && state.sync.token) {
            try {
              await kirimCloudflare();
            } catch (e) {
              if (e.jenis === "cloudflare401") {
                buangTokenCloudflare();
                await simpanLokal();
                hasil.peringatan.push("token cloudflare lama ditolak, dual-write dimatikan");
              } else {
                hasil.peringatan.push("salinan cloudflare gagal (" + e.message + ")");
              }
            }
          }
          const fb = sesiFirebase();
          setSyncStatus("sinkron firebase beres " + formatWaktu(state.sync.last_sync) +
            (fb && fb.email ? " · " + fb.email : "") +
            (hasil.peringatan.length ? " · " + hasil.peringatan.join(" · ") : ""),
            hasil.peringatan.length ? "gagal" : "ok");
          return;
        } catch (e) {
          let sebab = e.message;
          if (e.jenis === "refresh400") {
            // Buang refresh token mati, tapi simpan uid/email/
            // migrated biar login ulang akun yang sama tidak
            // mengulang migrasi. Token lama + data lokal aman.
            if (state.sync.firebase) state.sync.firebase.refresh_token = "";
            fbIdToken = "";
            fbIdTokenKedaluwarsa = 0;
            await simpanLokal();
          }
          if (!state.sync.token) {
            setSyncStatus("sinkron firebase gagal: " + sebab +
              ". catatan lokal tetap aman.", "gagal");
            return;
          }
          // Fallback Cloudflare, statusnya jujur soal firebase-nya.
          try {
            await sinkronCloudflarePenuh();
            setSyncStatus("firebase gagal (" + sebab +
              "), sinkron lewat cloudflare beres " +
              formatWaktu(state.sync.last_sync) + ".", "gagal");
          } catch (e2) {
            if (e2.jenis === "cloudflare401") {
              buangTokenCloudflare();
              await simpanLokal();
              setSyncStatus("firebase gagal (" + sebab +
                ") dan token cloudflare ditolak. masuk google lagi ya, " +
                "catatan lokal tetap aman.", "gagal");
            } else {
              setSyncStatus("sinkron gagal: firebase (" + sebab +
                "), cloudflare (" + e2.message + "). catatan lokal tetap aman.",
                "gagal");
            }
          }
          return;
        }
      }

      // Cuma token lama/manual: perilaku lama persis.
      try {
        await sinkronCloudflarePenuh();
        if (manual) {
          setSyncStatus("sinkron beres " + formatWaktu(state.sync.last_sync) +
            (state.sync.email ? " · " + state.sync.email : " · token manual"), "ok");
        } else {
          statusLoginAwal();
        }
      } catch (e) {
        if (e.jenis === "cloudflare401") {
          // Sesi lama kedaluwarsa / token ditolak: catatan lokal
          // tetap aman, cuma perlu masuk lagi.
          buangTokenCloudflare();
          await simpanLokal();
          setSyncStatus("sesi sinkron kedaluwarsa, masuk lagi ya. catatan lokal tetap aman.", "gagal");
        } else {
          setSyncStatus("sinkron gagal: " + e.message + ", coba lagi nanti.", "gagal");
        }
      }
    } catch (e) {
      setSyncStatus("sinkron gagal: " + e, "gagal");
    } finally {
      syncing = false;
      renderSync();
    }
  }

  btnSync.addEventListener("click", () => sinkron(true));

  // Keluar = semantik lama: semua sesi sinkron di perangkat ini
  // dibuang (firebase + token cloudflare/manual). Catatan lokal
  // tetap, data di server (firebase maupun cloudflare) tidak
  // dihapus.
  btnLogout.addEventListener("click", async () => {
    if (!confirm("keluar dari sinkron? sesi firebase dan token cloudflare/manual " +
        "di perangkat ini dibuang. catatan lokal tetap ada, " +
        "yang di server juga tidak dihapus.")) return;
    state.sync = { token: "", email: "", last_sync: 0, firebase: null };
    fbIdToken = "";
    fbIdTokenKedaluwarsa = 0;
    await simpanLokal();
    statusLoginAwal();
  });

  el("btn-token").addEventListener("click", async () => {
    const token = el("token-input").value.trim();
    if (token.length < 16) {
      setSyncStatus("token manual minimal 16 karakter.", "gagal");
      return;
    }
    state.sync.token = token;
    state.sync.email = "";
    // Token manual baru = sumber migrasi/dual-write baru; tandai
    // belum migrasi biar isinya ikut ke-merge + terverifikasi.
    if (state.sync.firebase) state.sync.firebase.migrated = false;
    el("token-input").value = "";
    await simpanLokal();
    statusLoginAwal();
    sinkron(true);
  });

  // Login Google lewat Firebase: Rust buka browser sistem +
  // listener loopback, balikin id_token Google; di sini ditukar
  // ke sesi Firebase (signInWithIdp). Token Cloudflare lama (kalau
  // ada) tidak dibuang — sinkron pertama sesudah ini yang migrasi.
  btnLogin.addEventListener("click", async () => {
    if (loginBerjalan) return;
    loginBerjalan = true;
    renderSync();
    setSyncStatus("browser kebuka, selesaikan login google di sana, " +
      "terus balik ke sini. lagi nunggu...");
    try {
      const idTokenGoogle = await invoke("google_login_loopback");
      setSyncStatus("login google diterima, lagi nyambung ke firebase...");
      const tukar = await syncHttp("POST", "/firebase/signInWithIdp", null, {
        postBody: postBodyGoogle(idTokenGoogle),
        requestUri: "http://localhost",
        returnSecureToken: true,
        returnIdpCredential: true,
      });
      if (tukar.status !== 200) {
        const sebab = tukar.body && tukar.body.error && tukar.body.error.message
          ? tukar.body.error.message
          : "server " + tukar.status;
        setSyncStatus("tukar login ke firebase gagal: " + sebab + ".", "gagal");
        return;
      }
      const sesi = parseMasukFirebase(tukar.body);
      const sebelumnya = state.sync.firebase;
      state.sync.firebase = {
        refresh_token: sesi.refreshToken,
        uid: sesi.uid,
        email: sesi.email,
        // Akun sama yang login ulang: status migrasi dipertahankan.
        migrated: Boolean(sebelumnya && sebelumnya.uid === sesi.uid &&
          sebelumnya.migrated),
      };
      fbIdToken = sesi.idToken;
      fbIdTokenKedaluwarsa = Date.now() + sesi.expiresIn * 1000;
      await simpanLokal();
      statusLoginAwal();
      sinkron(true);
    } catch (e) {
      setSyncStatus("login google gagal: " + (e && e.message ? e.message : e), "gagal");
    } finally {
      loginBerjalan = false;
      renderSync();
    }
  });

  // ---------------------------------------------------------- mulai
  (async () => {
    try {
      const teks = await invoke("load_data");
      if (teks) {
        const data = JSON.parse(teks);
        if (Array.isArray(data.notes)) state.notes = data.notes;
        if (data.sync && typeof data.sync === "object") {
          state.sync.token = data.sync.token || "";
          state.sync.email = data.sync.email || "";
          state.sync.last_sync = data.sync.last_sync || 0;
          const fb = data.sync.firebase;
          if (fb && typeof fb === "object" && fb.uid) {
            state.sync.firebase = {
              refresh_token: fb.refresh_token || "",
              uid: fb.uid,
              email: fb.email || "",
              migrated: Boolean(fb.migrated),
            };
          }
        }
      }
    } catch (e) {
      saveStatusEl.textContent = "gagal baca data lokal: " + e;
    }
    const tampil = urutTampil(state.notes);
    aktifId = tampil.length ? tampil[0].id : null;
    renderSemua();
    statusLoginAwal();
    // Sudah login dari sesi lalu: sinkron sekali pas buka, biar
    // perubahan dari perangkat lain langsung masuk.
    if (sudahLogin()) sinkron(false);
  })();
}
