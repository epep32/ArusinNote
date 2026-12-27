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

"use strict";

// ------------------------------------------------------------ logika murni
// (dipisah biar bisa dites di node: tests/merge.test.js)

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

if (typeof module !== "undefined" && module.exports) {
  module.exports = { judulDari, pratinjauDari, mergeNotes, urutTampil };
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
  // state.sync: { token, email, last_sync } — token sesi Google
  // (arusg_...) atau token manual; disimpan di file data lokal saja.
  let state = { notes: [], sync: { token: "", email: "", last_sync: 0 } };
  let aktifId = null;
  let saveTimer = null;
  let syncTimer = null;
  let syncing = false;
  let loginPolling = false;

  const aktif = () => state.notes.find((n) => n.id === aktifId && !n.deleted) || null;
  const sudahLogin = () => Boolean(state.sync.token);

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
    btnLogin.hidden = sudahLogin();
    btnSync.hidden = !sudahLogin();
    btnLogout.hidden = !sudahLogin();
    btnSync.disabled = syncing || loginPolling;
    btnLogin.disabled = loginPolling;
  }

  function setSyncStatus(teks, kelas) {
    syncStatusEl.textContent = teks;
    syncStatusEl.className = "sync-status" + (kelas ? " " + kelas : "");
  }

  function statusLoginAwal() {
    if (!sudahLogin()) {
      setSyncStatus("belum masuk, catatan cuma di perangkat ini");
    } else if (state.sync.email) {
      setSyncStatus("masuk sebagai " + state.sync.email +
        (state.sync.last_sync ? " · sinkron terakhir " + formatWaktu(state.sync.last_sync) : ""),
        "ok");
    } else {
      setSyncStatus("sinkron pakai token manual" +
        (state.sync.last_sync ? " · sinkron terakhir " + formatWaktu(state.sync.last_sync) : ""),
        "ok");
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
  async function syncHttp(method, path, body) {
    return invoke("sync_http", {
      method, path,
      token: state.sync.token || null,
      body: body === undefined ? null : body,
    });
  }

  // Ambil dari server, merge per id (updated_at terbaru menang,
  // tombstone ikut), simpan lokal, kirim hasil merge balik.
  async function sinkron(manual) {
    if (!sudahLogin() || syncing) return;
    syncing = true;
    renderSync();
    setSyncStatus("lagi sinkron...");
    try {
      const ambil = await syncHttp("GET", "/notes");
      if (ambil.status === 401) {
        // Sesi Google kedaluwarsa / token ditolak: catatan lokal
        // tetap aman, cuma perlu masuk lagi.
        state.sync = { token: "", email: "", last_sync: state.sync.last_sync };
        await simpanLokal();
        setSyncStatus("sesi sinkron kedaluwarsa, masuk lagi ya. catatan lokal tetap aman.", "gagal");
        return;
      }
      if (ambil.status !== 200) {
        setSyncStatus("sinkron gagal (server " + ambil.status + "), coba lagi nanti.", "gagal");
        return;
      }
      const dariServer = (ambil.body && ambil.body.notes) || [];
      state.notes = mergeNotes(state.notes, dariServer);
      if (aktifId && !aktif()) {
        const sisa = urutTampil(state.notes);
        aktifId = sisa.length ? sisa[0].id : null;
      }
      await simpanLokal();
      renderSemua();

      const kirim = await syncHttp("PUT", "/notes", { notes: state.notes });
      if (kirim.status !== 200) {
        const sebab = kirim.body && kirim.body.error === "too_large"
          ? "catatan kegedean buat server (maks 2 MB)"
          : "server " + kirim.status;
        setSyncStatus("ambil dari server beres, kirim balik gagal: " + sebab + ".", "gagal");
        return;
      }
      state.sync.last_sync = Date.now();
      await simpanLokal();
      statusLoginAwal();
      if (manual) {
        setSyncStatus("sinkron beres " + formatWaktu(state.sync.last_sync) +
          (state.sync.email ? " · " + state.sync.email : " · token manual"), "ok");
      }
    } catch (e) {
      setSyncStatus("sinkron gagal: " + e, "gagal");
    } finally {
      syncing = false;
      renderSync();
    }
  }

  btnSync.addEventListener("click", () => sinkron(true));

  btnLogout.addEventListener("click", async () => {
    if (!confirm("keluar dari sinkron? catatan lokal tetap ada, " +
        "yang di server juga tidak dihapus.")) return;
    state.sync = { token: "", email: "", last_sync: 0 };
    await simpanLokal();
    statusLoginAwal();
  });

  el("btn-token").addEventListener("click", async () => {
    const token = el("token-input").value.trim();
    if (token.length < 16) {
      setSyncStatus("token manual minimal 16 karakter.", "gagal");
      return;
    }
    state.sync = { token, email: "", last_sync: 0 };
    el("token-input").value = "";
    await simpanLokal();
    statusLoginAwal();
    sinkron(true);
  });

  // Login Google: minta auth_url ke server, buka di browser sistem,
  // lalu polling sampai server bilang done (maks 5 menit).
  btnLogin.addEventListener("click", async () => {
    if (loginPolling) return;
    loginPolling = true;
    renderSync();
    setSyncStatus("nyiapin login google...");
    try {
      const mulai = await invoke("sync_http", {
        method: "POST", path: "/auth/google/start", token: null, body: null,
      });
      if (mulai.status === 503) {
        setSyncStatus("login google belum diaktifkan di server sinkron.", "gagal");
        return;
      }
      if (mulai.status !== 200 || !mulai.body || !mulai.body.auth_url) {
        setSyncStatus("gagal mulai login google (server " + mulai.status + ").", "gagal");
        return;
      }
      await invoke("open_url", { url: mulai.body.auth_url });
      setSyncStatus("browser kebuka, selesaikan login google di sana, " +
        "terus balik ke sini. lagi nunggu...");

      const batas = Date.now() + 5 * 60 * 1000;
      while (Date.now() < batas) {
        await new Promise((r) => setTimeout(r, 2000));
        const poll = await invoke("sync_http", {
          method: "POST", path: "/auth/google/poll", token: null,
          body: { poll_token: mulai.body.poll_token },
        });
        if (poll.status === 200 && poll.body && poll.body.status === "done") {
          state.sync = {
            token: poll.body.token,
            email: poll.body.email || "",
            last_sync: 0,
          };
          await simpanLokal();
          statusLoginAwal();
          sinkron(true);
          return;
        }
      }
      setSyncStatus("login google kelamaan, coba lagi ya.", "gagal");
    } catch (e) {
      setSyncStatus("login google gagal: " + e, "gagal");
    } finally {
      loginPolling = false;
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
          state.sync = {
            token: data.sync.token || "",
            email: data.sync.email || "",
            last_sync: data.sync.last_sync || 0,
          };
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
