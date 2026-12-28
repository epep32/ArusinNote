//! Arusin Notes — catatan ringan (Tauri v2 + Rust, vanilla JS).
//! Bagian dari ekosistem Arus: ArusinOS · Arus Browser · KursorAI ·
//! Arusin Notes.
//!
//! Penyimpanan: satu file JSON di folder data aplikasi
//! (`notes.json` berisi daftar catatan termasuk tombstone hapus,
//! plus sesi sinkron). Tulisnya atomik (file sementara lalu
//! rename) supaya mati listrik di tengah simpan tidak merusak data.
//!
//! Sinkron utama: Firebase (project `arusin-sync`) lewat REST
//! tanpa SDK — login Google (loopback di bawah) -> tukar id_token
//! di Identity Toolkit -> dokumen Firestore
//! `users/{uid}/sync/notes`. Server lama Cloudflare
//! (`https://arus-sync.alvinor803.workers.dev`, endpoint `/notes`)
//! tetap dipakai buat dual-write/fallback/migrasi selama token
//! lamanya masih ada, dan token manual tetap murni Cloudflare.
//! Request HTTP dilakukan dari Rust (reqwest), bukan dari webview,
//! dan hanya ke route yang diizinkan persis di `validate_route`.
//! Merge catatan (per id, `updated_at` terbaru menang, tombstone
//! hapus ikut menyebar) dilakukan di frontend (`src/main.js`).

use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

const SYNC_BASE: &str = "https://arus-sync.alvinor803.workers.dev";
/// Konfigurasi Firebase publik (memang boleh ada di klien; keamanan
/// dijaga Firestore rules + token pengguna, bukan kerahasiaan ini).
const FIREBASE_API_KEY: &str = "AIzaSyBAZ9XgdWnRRRgtb5ytS6k7a58_Y9EP5Xs";
const FIREBASE_PROJECT: &str = "arusin-sync";
/// OAuth client ID tipe desktop (tanpa secret; alur loopback
/// hybrid `code id_token` + PKCE di bawah tidak pakai secret).
const GOOGLE_CLIENT_ID: &str =
    "813448864664-pauutpbahqn2rpio7cmlt5omi34ntit4.apps.googleusercontent.com";
const MAX_DATA_BYTES: usize = 8 * 1024 * 1024;
/// Cap body request proxy: payload Firestore dibatasi 900 KB di JS,
/// Cloudflare lama 2 MB; di atas ini jelas bukan sinkron normal.
const MAX_HTTP_BODY_BYTES: usize = 2_500_000;
const LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);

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
fn open_url_inner(url: &str) -> Result<(), String> {
    if !url.starts_with("https://")
        || url
            .chars()
            .any(|c| c.is_whitespace() || c == '"' || c == '\'')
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
            .arg(url)
            .spawn()
            .map_err(|e| format!("gagal buka browser: {e}"))?;
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map_err(|e| format!("gagal buka browser: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    open_url_inner(&url)
}

// ---------------------------------------------------------------- util murni

/// Hex acak buat nonce/state OAuth. Tanpa crate rand: kunci
/// SipHash `RandomState` di-seed acak dari OS per proses, jadi
/// hasil hash-nya tidak bisa ditebak dari luar proses ini.
fn random_hex(nbytes: usize) -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let mut out = String::new();
    let mut counter: u64 = 0;
    while out.len() < nbytes * 2 {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(counter);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        h.write_u128(nanos);
        h.write_u32(std::process::id());
        out.push_str(&format!("{:016x}", h.finish()));
        counter += 1;
    }
    out.truncate(nbytes * 2);
    out
}

/// Percent-encode semua kecuali unreserved RFC 3986.
fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn percent_decode(s: &str) -> Result<String, String> {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                if i + 2 >= bytes.len() {
                    return Err("percent-encoding rusak".to_string());
                }
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3])
                    .map_err(|_| "percent-encoding rusak".to_string())?;
                let v = u8::from_str_radix(hex, 16)
                    .map_err(|_| "percent-encoding rusak".to_string())?;
                out.push(v);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| "teks bukan utf-8 valid".to_string())
}

/// Parse `a=1&b=2` (form/fragment OAuth) jadi pasangan kunci-nilai.
fn form_parse(body: &str) -> Vec<(String, String)> {
    body.split('&')
        .filter(|p| !p.is_empty())
        .filter_map(|pair| {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            Some((percent_decode(k).ok()?, percent_decode(v).ok()?))
        })
        .collect()
}

fn form_get<'a>(pairs: &'a [(String, String)], key: &str) -> Option<&'a str> {
    pairs
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
}

/// Decode base64url tanpa padding (format JWT), manual biar
/// tidak nambah dependency.
fn base64url_decode(s: &str) -> Result<Vec<u8>, String> {
    fn val(c: u8) -> Result<u32, String> {
        match c {
            b'A'..=b'Z' => Ok((c - b'A') as u32),
            b'a'..=b'z' => Ok((c - b'a' + 26) as u32),
            b'0'..=b'9' => Ok((c - b'0' + 52) as u32),
            b'-' => Ok(62),
            b'_' => Ok(63),
            _ => Err("karakter base64url tidak valid".to_string()),
        }
    }
    let s = s.trim_end_matches('=');
    if s.len() % 4 == 1 {
        return Err("panjang base64url tidak valid".to_string());
    }
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut nbits: u32 = 0;
    for &c in s.as_bytes() {
        acc = (acc << 6) | val(c)?;
        nbits += 6;
        if nbits >= 8 {
            nbits -= 8;
            out.push((acc >> nbits) as u8);
            // Buang bit yang sudah keluar biar acc tidak overflow
            // di payload JWT yang panjang.
            acc &= if nbits == 0 { 0 } else { (1u32 << nbits) - 1 };
        }
    }
    Ok(out)
}

/// Validasi klaim id_token Google sebelum diteruskan ke Firebase:
/// nonce harus punya kita, aud = client ID desktop kita, iss
/// Google, exp belum lewat (toleransi 60 detik buat jam miring).
/// Tanda tangan JWT sengaja tidak dicek di sini — itu diverifikasi
/// server-side Firebase saat `signInWithIdp`; cek di sini buat
/// menolak token yang jelas bukan buat sesi login ini.
fn validate_id_token_claims(id_token: &str, nonce: &str, now_secs: u64) -> Result<Value, String> {
    let mut parts = id_token.split('.');
    let (_header, payload, _sig) = match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some(h), Some(p), Some(s), None) if !h.is_empty() && !p.is_empty() && !s.is_empty() => {
            (h, p, s)
        }
        _ => return Err("id_token google bentuknya tidak valid".to_string()),
    };
    let payload_bytes = base64url_decode(payload)?;
    let claims: Value = serde_json::from_slice(&payload_bytes)
        .map_err(|_| "klaim id_token google tidak bisa dibaca".to_string())?;
    if claims.get("nonce").and_then(Value::as_str) != Some(nonce) {
        return Err("nonce id_token google tidak cocok, login dibatalkan".to_string());
    }
    if claims.get("aud").and_then(Value::as_str) != Some(GOOGLE_CLIENT_ID) {
        return Err("aud id_token google tidak cocok, login dibatalkan".to_string());
    }
    let iss = claims.get("iss").and_then(Value::as_str).unwrap_or("");
    if iss != "https://accounts.google.com" && iss != "accounts.google.com" {
        return Err("iss id_token google tidak dikenal, login dibatalkan".to_string());
    }
    let exp = claims.get("exp").and_then(Value::as_u64).unwrap_or(0);
    if exp + 60 <= now_secs {
        return Err("id_token google sudah kedaluwarsa, coba login lagi".to_string());
    }
    Ok(claims)
}

/// SHA-256 kecil sendiri (buat PKCE S256 saja) biar tidak nambah
/// dependency. Dites pakai vektor standar di bawah.
fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for block in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) =
            (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (hi, v) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *hi = hi.wrapping_add(v);
        }
    }
    let mut out = [0u8; 32];
    for (i, v) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

fn base64url_encode(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for c in data.chunks(3) {
        let n = c.len();
        let mut v: u32 = 0;
        for &b in c {
            v = (v << 8) | b as u32;
        }
        v <<= 8 * (3 - n);
        for i in 0..=n {
            out.push(T[((v >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

/// PKCE S256: challenge = base64url(SHA-256(verifier)).
fn pkce_challenge(verifier: &str) -> String {
    base64url_encode(&sha256(verifier.as_bytes()))
}

/// URL login Google hybrid: desktop client menolak
/// `response_type=id_token` murni (unsupported_response_type,
/// terverifikasi tes nyata), jadi pakai `code id_token` + PKCE
/// S256. Fragment balik berisi code+id_token+state; yang dipakai
/// id_token saja, code diabaikan (tukarnya butuh client secret).
fn google_auth_url(port: u16, nonce: &str, state: &str, challenge: &str) -> String {
    let redirect = format!("http://127.0.0.1:{port}/");
    format!(
        "https://accounts.google.com/o/oauth2/v2/auth?client_id={}&redirect_uri={}\
         &response_type={}&scope={}&nonce={}&state={}\
         &code_challenge={}&code_challenge_method=S256&prompt=select_account",
        percent_encode(GOOGLE_CLIENT_ID),
        percent_encode(&redirect),
        percent_encode("code id_token"),
        percent_encode("openid email profile"),
        percent_encode(nonce),
        percent_encode(state),
        percent_encode(challenge),
    )
}

// ------------------------------------------------------- login Google loopback

/// Halaman kecil yang disajikan di 127.0.0.1 sesudah Google
/// redirect balik. Fragment (`#id_token=...`) tidak pernah dikirim
/// browser ke server, jadi halaman ini yang membacanya lalu POST
/// ke `/callback` di listener yang sama. Tanpa resource eksternal,
/// fragment langsung dibersihkan dari URL bar.
const CALLBACK_PAGE: &str = "<!doctype html><html lang=\"id\"><head><meta charset=\"utf-8\">\
<title>Arusin Notes</title></head><body style=\"font-family:sans-serif;background:#161a1e;\
color:#e8ecef;padding:2rem\"><p id=\"msg\">lagi menyelesaikan login google...</p><script>\
const h=location.hash.slice(1),q=location.search.slice(1),body=h||q;\
history.replaceState(null,'','/');\
const msg=document.getElementById('msg');\
if(!body){msg.textContent='tidak ada data login dari google. balik ke Arusin Notes dan coba lagi.';}\
else{fetch('/callback',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body})\
.then(r=>{msg.textContent=r.ok?'login selesai. balik ke Arusin Notes, tab ini boleh ditutup.'\
:'login gagal. balik ke Arusin Notes dan coba lagi.';})\
.catch(()=>{msg.textContent='login gagal nyambung ke aplikasi. balik ke Arusin Notes dan coba lagi.';});}\
</script></body></html>";

enum LoopbackOutcome {
    Continue,
    Done(String),
    Fail(String),
}

fn write_response(stream: &mut TcpStream, status: u16, content_type: &str, body: &str) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        _ => "Error",
    };
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\n\
         Content-Length: {}\r\nCache-Control: no-store\r\n\
         Referrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\n\
         Connection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

/// Baca satu request HTTP sederhana dari loopback: baris request,
/// header, lalu body sepanjang Content-Length (cap 64 KB — body
/// callback cuma fragment OAuth). `None` = koneksi kosong/rusak,
/// abaikan saja (browser suka preconnect).
fn read_http_request(stream: &mut TcpStream) -> Option<(String, String, String)> {
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() > 64 * 1024 {
            return None;
        }
        match stream.read(&mut chunk) {
            Ok(0) => return None,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(_) => return None,
        }
    };
    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = head.lines();
    let mut request_line = lines.next()?.split_whitespace();
    let method = request_line.next()?.to_string();
    let path = request_line.next()?.to_string();
    let mut content_length: usize = 0;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse().unwrap_or(0);
            }
        }
    }
    if content_length > 64 * 1024 {
        return None;
    }
    let mut body = buf[header_end..].to_vec();
    while body.len() < content_length {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => body.extend_from_slice(&chunk[..n]),
            Err(_) => break,
        }
    }
    body.truncate(content_length);
    Some((method, path, String::from_utf8_lossy(&body).to_string()))
}

fn handle_loopback_conn(stream: &mut TcpStream, nonce: &str, state: &str) -> LoopbackOutcome {
    let Some((method, path, body)) = read_http_request(stream) else {
        return LoopbackOutcome::Continue;
    };
    let path_only = path.split('?').next().unwrap_or("/");
    match (method.as_str(), path_only) {
        ("GET", "/") => {
            write_response(stream, 200, "text/html; charset=utf-8", CALLBACK_PAGE);
            LoopbackOutcome::Continue
        }
        ("POST", "/callback") => {
            let pairs = form_parse(&body);
            if let Some(err) = form_get(&pairs, "error") {
                write_response(stream, 400, "text/plain; charset=utf-8", "gagal");
                // Nilai error dari Google (mis. access_denied);
                // batasi charset+panjang sebelum masuk pesan.
                let bersih: String = err
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                    .take(64)
                    .collect();
                return LoopbackOutcome::Fail(format!(
                    "login google tidak selesai ({bersih}), coba lagi ya"
                ));
            }
            if form_get(&pairs, "state") != Some(state) {
                write_response(stream, 400, "text/plain; charset=utf-8", "gagal");
                return LoopbackOutcome::Fail(
                    "state login google tidak cocok, login dibatalkan".to_string(),
                );
            }
            let Some(id_token) = form_get(&pairs, "id_token") else {
                write_response(stream, 400, "text/plain; charset=utf-8", "gagal");
                return LoopbackOutcome::Fail(
                    "google tidak mengirim id_token, coba login lagi".to_string(),
                );
            };
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            match validate_id_token_claims(id_token, nonce, now) {
                Ok(_) => {
                    write_response(stream, 200, "text/plain; charset=utf-8", "ok");
                    LoopbackOutcome::Done(id_token.to_string())
                }
                Err(e) => {
                    write_response(stream, 400, "text/plain; charset=utf-8", "gagal");
                    LoopbackOutcome::Fail(e)
                }
            }
        }
        _ => {
            write_response(stream, 404, "text/plain; charset=utf-8", "tidak ada");
            LoopbackOutcome::Continue
        }
    }
}

fn run_google_login_loopback() -> Result<String, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("gagal buka listener login lokal: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("gagal baca port login lokal: {e}"))?
        .port();
    let nonce = random_hex(16);
    let state = random_hex(16);
    // Verifier PKCE: 64 hex (charset verifier valid, 43-128 char).
    // Cuma challenge-nya yang dikirim; verifier tidak pernah
    // dipakai menukar code (code memang diabaikan, lihat di atas).
    let verifier = random_hex(32);
    let challenge = pkce_challenge(&verifier);
    open_url_inner(&google_auth_url(port, &nonce, &state, &challenge))?;

    listener
        .set_nonblocking(true)
        .map_err(|e| format!("gagal siapin listener login: {e}"))?;
    let deadline = Instant::now() + LOGIN_TIMEOUT;
    loop {
        if Instant::now() >= deadline {
            return Err("login google kelamaan (5 menit), coba lagi ya".to_string());
        }
        match listener.accept() {
            Ok((mut stream, _)) => {
                let sisa = deadline.saturating_duration_since(Instant::now());
                let _ = stream.set_read_timeout(Some(sisa.min(Duration::from_secs(10))));
                let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
                match handle_loopback_conn(&mut stream, &nonce, &state) {
                    LoopbackOutcome::Continue => {}
                    LoopbackOutcome::Done(token) => return Ok(token),
                    LoopbackOutcome::Fail(e) => return Err(e),
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => return Err(format!("listener login lokal error: {e}")),
        }
    }
}

/// Login Google: bind 127.0.0.1 port acak, buka browser sistem ke
/// Google (client desktop, implicit id_token), tunggu callback
/// loopback maks 5 menit, kembalikan id_token ke frontend buat
/// ditukar ke Firebase lewat `sync_http`. Jalan di thread blocking
/// terpisah biar runtime Tauri tidak ketahan.
#[tauri::command]
async fn google_login_loopback() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(run_google_login_loopback)
        .await
        .map_err(|e| format!("proses login google gagal: {e}"))?
}

// ---------------------------------------------------------------- sinkron

#[derive(Serialize)]
struct HttpResult {
    status: u16,
    body: Value,
}

#[derive(Debug, PartialEq)]
enum Route {
    /// Cloudflare lama: GET/PUT /notes, Bearer token lama/manual.
    LegacyNotes,
    /// Identity Toolkit signInWithIdp (tukar id_token Google).
    FirebaseSignIn,
    /// Secure Token refresh (grant_type=refresh_token).
    FirebaseRefresh,
    /// Firestore dokumen users/{uid}/sync/notes, Bearer idToken.
    FirestoreNotes,
}

/// Satu-satunya pemetaan path frontend -> URL keluar. Frontend
/// cuma boleh menyebut route simbolik ini; host, project, dan API
/// key ditentukan di sini, jadi command ini bukan proxy umum.
/// Method juga dikunci per route.
fn validate_route(method: &str, path: &str) -> Result<(Route, String), String> {
    let tolak = || format!("path sinkron tidak diizinkan: {path}");
    match path {
        "/notes" => {
            if method != "GET" && method != "PUT" {
                return Err(tolak());
            }
            Ok((Route::LegacyNotes, format!("{SYNC_BASE}/notes")))
        }
        "/firebase/signInWithIdp" => {
            if method != "POST" {
                return Err(tolak());
            }
            Ok((
                Route::FirebaseSignIn,
                format!(
                    "https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key={FIREBASE_API_KEY}"
                ),
            ))
        }
        "/firebase/refresh" => {
            if method != "POST" {
                return Err(tolak());
            }
            Ok((
                Route::FirebaseRefresh,
                format!("https://securetoken.googleapis.com/v1/token?key={FIREBASE_API_KEY}"),
            ))
        }
        _ => {
            // /firestore/users/{uid}/sync/notes[?updateMask...]
            let rest = path.strip_prefix("/firestore/users/").ok_or_else(tolak)?;
            let (uid, tail) = rest.split_once('/').ok_or_else(tolak)?;
            if uid.is_empty()
                || uid.len() > 128
                || !uid
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
                return Err(tolak());
            }
            const MASK: &str =
                "sync/notes?updateMask.fieldPaths=payload&updateMask.fieldPaths=updated_at";
            let query = match tail {
                "sync/notes" if method == "GET" => "",
                MASK if method == "PATCH" => {
                    "?updateMask.fieldPaths=payload&updateMask.fieldPaths=updated_at"
                }
                _ => return Err(tolak()),
            };
            Ok((
                Route::FirestoreNotes,
                format!(
                    "https://firestore.googleapis.com/v1/projects/{FIREBASE_PROJECT}\
                     /databases/(default)/documents/users/{uid}/sync/notes{query}"
                ),
            ))
        }
    }
}

/// Body refresh dari frontend berbentuk JSON
/// `{grant_type, refresh_token}`; di sini diubah jadi
/// form-encoded yang diminta securetoken, sekalian divalidasi.
fn refresh_form_body(body: &Value) -> Result<String, String> {
    let grant = body.get("grant_type").and_then(Value::as_str).unwrap_or("");
    let refresh = body
        .get("refresh_token")
        .and_then(Value::as_str)
        .unwrap_or("");
    if grant != "refresh_token"
        || refresh.is_empty()
        || refresh.len() > 4096
        || refresh.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("body refresh sesi tidak valid".to_string());
    }
    Ok(format!(
        "grant_type=refresh_token&refresh_token={}",
        percent_encode(refresh)
    ))
}

/// Satu-satunya jalur HTTP aplikasi: route terbatas di
/// `validate_route`. Token (kalau ada) dikirim sebagai Bearer dan
/// tidak pernah ditulis ke log/pesan error. Route tukar/refresh
/// Firebase tidak boleh bawa Bearer; route data wajib bawa.
#[tauri::command]
async fn sync_http(
    method: String,
    path: String,
    token: Option<String>,
    body: Option<Value>,
) -> Result<HttpResult, String> {
    let (route, url) = validate_route(&method, &path)?;
    let token = token.as_deref().map(str::trim).filter(|t| !t.is_empty());
    match route {
        Route::FirebaseSignIn | Route::FirebaseRefresh => {
            if token.is_some() {
                return Err("route login firebase tidak boleh bawa token".to_string());
            }
        }
        Route::LegacyNotes | Route::FirestoreNotes => {
            if token.is_none() {
                return Err("sinkron butuh token".to_string());
            }
        }
    }
    if let Some(body) = &body {
        if body.to_string().len() > MAX_HTTP_BODY_BYTES {
            return Err("data sinkron kegedean buat dikirim".to_string());
        }
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("gagal siapin koneksi: {e}"))?;
    let mut req = match method.as_str() {
        "GET" => client.get(&url),
        "POST" => client.post(&url),
        "PUT" => client.put(&url),
        "PATCH" => client.patch(&url),
        _ => return Err(format!("method tidak diizinkan: {method}")),
    };
    if let Some(token) = token {
        req = req.bearer_auth(token);
    }
    match (route, body) {
        (Route::FirebaseRefresh, Some(body)) => {
            req = req
                .header("content-type", "application/x-www-form-urlencoded")
                .body(refresh_form_body(&body)?);
        }
        (_, Some(body)) => {
            req = req.json(&body);
        }
        (_, None) => {}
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
            load_data,
            save_data,
            open_url,
            sync_http,
            google_login_loopback
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

// ---------------------------------------------------------------- tes

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn route_yang_boleh() {
        assert_eq!(
            validate_route("GET", "/notes").unwrap().0,
            Route::LegacyNotes
        );
        assert_eq!(
            validate_route("PUT", "/notes").unwrap().1,
            "https://arus-sync.alvinor803.workers.dev/notes"
        );
        let (r, url) = validate_route("POST", "/firebase/signInWithIdp").unwrap();
        assert_eq!(r, Route::FirebaseSignIn);
        assert!(url
            .starts_with("https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key="));
        let (r, url) = validate_route("POST", "/firebase/refresh").unwrap();
        assert_eq!(r, Route::FirebaseRefresh);
        assert!(url.starts_with("https://securetoken.googleapis.com/v1/token?key="));
        let (r, url) = validate_route("GET", "/firestore/users/uid_ABC-123/sync/notes").unwrap();
        assert_eq!(r, Route::FirestoreNotes);
        assert_eq!(
            url,
            "https://firestore.googleapis.com/v1/projects/arusin-sync/databases/(default)\
             /documents/users/uid_ABC-123/sync/notes"
        );
        let (_, url) = validate_route(
            "PATCH",
            "/firestore/users/uid1/sync/notes?updateMask.fieldPaths=payload&updateMask.fieldPaths=updated_at",
        )
        .unwrap();
        assert!(url.ends_with(
            "/sync/notes?updateMask.fieldPaths=payload&updateMask.fieldPaths=updated_at"
        ));
    }

    #[test]
    fn route_proxy_bebas_ditolak() {
        for (method, path) in [
            ("GET", "https://evil.example/notes"),
            ("GET", "//evil.example/notes"),
            ("POST", "/notes"),
            ("DELETE", "/notes"),
            ("GET", "/auth/google/start"),
            ("GET", "/firebase/signInWithIdp"),
            ("POST", "/firebase/refresh?key=curian"),
            ("GET", "/firestore/users/../sync/notes"),
            ("GET", "/firestore/users/uid%2f..%2fadmin/sync/notes"),
            ("GET", "/firestore/users/uid/sync/bookmarks"),
            (
                "GET",
                "/firestore/users/uid/sync/notes?updateMask.fieldPaths=payload",
            ),
            ("PATCH", "/firestore/users/uid/sync/notes"),
            (
                "PATCH",
                "/firestore/users/uid/sync/notes?updateMask.fieldPaths=admin",
            ),
            ("GET", "/firestore/users//sync/notes"),
            ("GET", "/notes?x=1"),
        ] {
            assert!(
                validate_route(method, path).is_err(),
                "{method} {path} harusnya ditolak"
            );
        }
    }

    #[test]
    fn refresh_form_body_validasi_dan_encode() {
        let ok = refresh_form_body(&json!({
            "grant_type": "refresh_token",
            "refresh_token": "abc-DEF_123.~+/="
        }))
        .unwrap();
        assert_eq!(
            ok,
            "grant_type=refresh_token&refresh_token=abc-DEF_123.~%2B%2F%3D"
        );
        assert!(
            refresh_form_body(&json!({"grant_type": "password", "refresh_token": "x"})).is_err()
        );
        assert!(
            refresh_form_body(&json!({"grant_type": "refresh_token", "refresh_token": ""}))
                .is_err()
        );
        assert!(
            refresh_form_body(&json!({"grant_type": "refresh_token", "refresh_token": "a b"}))
                .is_err()
        );
    }

    fn b64url(data: &[u8]) -> String {
        const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let mut out = String::new();
        for c in data.chunks(3) {
            let n = c.len();
            let mut v: u32 = 0;
            for &b in c {
                v = (v << 8) | b as u32;
            }
            v <<= 8 * (3 - n);
            for i in 0..=n {
                out.push(T[((v >> (18 - 6 * i)) & 63) as usize] as char);
            }
        }
        out
    }

    fn jwt_palsu(claims: Value) -> String {
        format!(
            "{}.{}.{}",
            b64url(br#"{"alg":"RS256"}"#),
            b64url(claims.to_string().as_bytes()),
            b64url(b"tanda-tangan")
        )
    }

    #[test]
    fn klaim_jwt_valid_dan_yang_rusak_ditolak() {
        let now = 1_800_000_000;
        let bagus = jwt_palsu(json!({
            "nonce": "n0nce", "aud": GOOGLE_CLIENT_ID,
            "iss": "https://accounts.google.com", "exp": now + 3600,
            "sub": "123", "email": "a@b.c"
        }));
        assert!(validate_id_token_claims(&bagus, "n0nce", now).is_ok());

        let kasus = [
            // nonce beda
            (
                json!({"nonce":"lain","aud":GOOGLE_CLIENT_ID,"iss":"accounts.google.com","exp":now+3600}),
                "n0nce",
            ),
            // aud bukan client kita
            (
                json!({"nonce":"n0nce","aud":"client-lain","iss":"accounts.google.com","exp":now+3600}),
                "n0nce",
            ),
            // iss bukan google
            (
                json!({"nonce":"n0nce","aud":GOOGLE_CLIENT_ID,"iss":"https://evil.example","exp":now+3600}),
                "n0nce",
            ),
            // sudah kedaluwarsa jauh
            (
                json!({"nonce":"n0nce","aud":GOOGLE_CLIENT_ID,"iss":"accounts.google.com","exp":now-3600}),
                "n0nce",
            ),
        ];
        for (claims, nonce) in kasus {
            assert!(validate_id_token_claims(&jwt_palsu(claims), nonce, now).is_err());
        }
        assert!(validate_id_token_claims("bukan.jwt", "n0nce", now).is_err());
        assert!(validate_id_token_claims("a.!!!.c", "n0nce", now).is_err());
    }

    #[test]
    fn base64url_dan_form_parse() {
        assert_eq!(base64url_decode("aGVsbG8").unwrap(), b"hello");
        assert_eq!(base64url_decode("aGVsbG8=").unwrap(), b"hello");
        assert!(base64url_decode("a").is_err());
        assert!(base64url_decode("a+b").is_err());
        let pairs = form_parse("id_token=abc.def&state=x%20y&error=");
        assert_eq!(form_get(&pairs, "id_token"), Some("abc.def"));
        assert_eq!(form_get(&pairs, "state"), Some("x y"));
        assert_eq!(form_get(&pairs, "tidak-ada"), None);
    }

    #[test]
    fn sha256_dan_pkce_vektor_standar() {
        let hex = |d: &[u8]| d.iter().map(|b| format!("{b:02x}")).collect::<String>();
        assert_eq!(
            hex(&sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            hex(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        // Vektor contoh RFC 7636 lampiran B.
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn auth_url_loopback_terencode() {
        let url = google_auth_url(54321, "nonce1", "state1", "challenge1");
        assert!(url.starts_with("https://accounts.google.com/o/oauth2/v2/auth?"));
        assert!(url.contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2F"));
        // Hybrid, bukan id_token murni (ditolak desktop client).
        assert!(url.contains("response_type=code%20id_token"));
        assert!(url.contains("code_challenge=challenge1&code_challenge_method=S256"));
        assert!(url.contains("scope=openid%20email%20profile"));
        assert!(url.contains("nonce=nonce1&state=state1"));
        assert!(!url.contains(' ') && !url.contains('"'));
        // nonce/state acak: dua panggilan beda, 32 hex.
        let a = random_hex(16);
        assert_eq!(a.len(), 32);
        assert_ne!(a, random_hex(16));
    }
}
