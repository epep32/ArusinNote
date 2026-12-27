//! Arusin Notes — catatan ringan (Tauri v2 + Rust, vanilla JS).
//! Bagian dari ekosistem Arus: ArusinOS · Arus Browser · KursorAI ·
//! Arusin Notes.
//!
//! Penyimpanan: satu file JSON di folder data aplikasi
//! (`notes.json` berisi daftar catatan termasuk tombstone hapus,
//! plus token/email sinkron). Tulisnya atomik (file sementara lalu
//! rename) supaya mati listrik di tengah simpan tidak merusak data.
//!
//! Sinkron: lewat server Arus Sync yang sama dengan bookmark
//! (https://arus-sync.alvinor803.workers.dev), endpoint `/notes`.
//! Request HTTP dilakukan dari Rust (reqwest), bukan dari webview,
//! dan hanya ke path yang diizinkan di server itu. Login Google:
//! `POST /auth/google/start` -> buka `auth_url` di browser sistem ->
//! polling `POST /auth/google/poll` sampai dapat token sesi `arusg_`.
//! Merge catatan (per id, `updated_at` terbaru menang, tombstone
//! hapus ikut menyebar) dilakukan di frontend (`src/main.js`).

use std::fs;
use std::path::PathBuf;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

const SYNC_BASE: &str = "https://arus-sync.alvinor803.workers.dev";
/// Path sinkron yang boleh dipanggil frontend. Di luar ini ditolak,
/// jadi command ini bukan proxy HTTP bebas.
const ALLOWED_PATHS: &[&str] = &["/auth/google/start", "/auth/google/poll", "/notes"];
const MAX_DATA_BYTES: usize = 8 * 1024 * 1024;

// ---------------------------------------------------------------- data lokal

fn data_file(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("folder data aplikasi tidak ketemu: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("gagal bikin folder data: {e}"))?;
    Ok(dir.join("notes.json"))
}

/// Baca data lokal. Belum ada file = string kosong (frontend mulai
/// dari keadaan kosong). File rusak tidak ditimpa diam-diam: error
/// dikembalikan apa adanya biar kelihatan.
#[tauri::command]
fn load_data(app: AppHandle) -> Result<String, String> {
    let path = data_file(&app)?;
    match fs::read_to_string(&path) {
        Ok(text) => Ok(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("gagal baca {}: {e}", path.display())),
    }
}

/// Simpan data lokal secara atomik: tulis ke `notes.json.tmp` lalu
/// rename menimpa `notes.json`.
#[tauri::command]
fn save_data(app: AppHandle, json: String) -> Result<(), String> {
    if json.len() > MAX_DATA_BYTES {
        return Err("data catatan kegedean buat disimpan".to_string());
    }
    // Pastikan yang disimpan memang JSON valid sebelum menimpa file lama.
    serde_json::from_str::<Value>(&json)
        .map_err(|e| format!("data catatan bukan JSON valid: {e}"))?;
    let path = data_file(&app)?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, &json).map_err(|e| format!("gagal tulis data: {e}"))?;
    fs::rename(&tmp, &path).map_err(|e| format!("gagal finalkan data: {e}"))?;
    Ok(())
}

// ---------------------------------------------------------------- buka browser

/// Buka URL https di browser sistem (buat login Google). Hanya
/// https, tanpa spasi/kutip, supaya aman diteruskan ke shell.
///
/// Windows: `cmd /C start "" "<url>"` — URL WAJIB di dalam tanda
/// kutip, kalau tidak karakter `&` di query login Google akan
/// memotong URL (cmd menganggapnya pemisah perintah). `raw_arg`
/// dipakai supaya kutipnya persis seperti yang ditulis di sini,
/// tidak diubah-ubah aturan quoting argumen Rust.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !url.starts_with("https://")
        || url.chars().any(|c| c.is_whitespace() || c == '"' || c == '\'')
    {
        return Err("url tidak valid buat dibuka".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("cmd")
            .raw_arg(format!("/C start \"\" \"{url}\""))
            .spawn()
            .map_err(|e| format!("gagal buka browser: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("gagal buka browser: {e}"))?;
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("gagal buka browser: {e}"))?;
    }
    Ok(())
}

// ---------------------------------------------------------------- sinkron

#[derive(Serialize)]
struct HttpResult {
    status: u16,
    body: Value,
}

/// Satu-satunya jalur HTTP aplikasi: ke Arus Sync, path terbatas.
/// Token (kalau ada) dikirim sebagai Bearer dan tidak pernah ditulis
/// ke log/pesan error.
#[tauri::command]
async fn sync_http(
    method: String,
    path: String,
    token: Option<String>,
    body: Option<Value>,
) -> Result<HttpResult, String> {
    if !ALLOWED_PATHS.contains(&path.as_str()) {
        return Err(format!("path sinkron tidak diizinkan: {path}"));
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("gagal siapin koneksi: {e}"))?;
    let url = format!("{SYNC_BASE}{path}");
    let mut req = match method.as_str() {
        "GET" => client.get(&url),
        "POST" => client.post(&url),
        "PUT" => client.put(&url),
        "DELETE" => client.delete(&url),
        _ => return Err(format!("method tidak diizinkan: {method}")),
    };
    if let Some(token) = token.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        req = req.bearer_auth(token);
    }
    if let Some(body) = body {
        req = req.json(&body);
    }
    let resp = req
        .send()
        .await
        .map_err(|_| "tidak bisa nyambung ke server sinkron, cek internet".to_string())?;
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    let body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    Ok(HttpResult { status, body })
}

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            load_data, save_data, open_url, sync_http
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
