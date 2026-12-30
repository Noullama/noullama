//! Browser interface: password config, static assets and the command bridge.
//!
//! The desktop app can serve its own built frontend at
//! `http://127.0.0.1:<api port>/` so the same interface works in a regular
//! browser. Containment, in order:
//! - loopback listener and Host/Origin checks (api.rs) apply to these routes
//!   exactly as to the local API;
//! - the interface is off until a username/password is set in the desktop
//!   app, and every web request then needs HTTP Basic auth (the kind a
//!   password manager fills); the password is stored as an Argon2id hash
//!   (legacy stretched SHA-256 hashes verify once, then upgrade in place);
//! - the bridge is deny-by-default: only allow-listed commands run, and
//!   desktop-only actions (file picker, revealing files, opening folders,
//!   quitting, installing updates, changing this password) are refused;
//! - static assets resolve only from the bundled frontend, never arbitrary
//!   paths on disk.

use crate::runtime::AppState;
use argon2::{
    password_hash::SaltString, Argon2, PasswordHash, PasswordHasher, PasswordVerifier,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    io::Write,
    path::{Path, PathBuf},
};
use tokio::sync::Mutex;

const FILE: &str = "web-ui.json";
const ITERATIONS: u32 = 100_000;
pub const META: &str = "<meta name=\"noullama-web-ui\" content=\"1\"/>";

#[derive(Clone, Default, Serialize, Deserialize)]
struct WebConfig {
    enabled: bool,
    username: String,
    // Legacy stretched-SHA-256 salt (hex). Empty for Argon2id hashes, whose
    // PHC string in `hash` carries its own salt and parameters.
    salt: String,
    hash: String,
}

pub struct WebStore {
    path: PathBuf,
    config: Mutex<WebConfig>,
    dist: Mutex<Option<PathBuf>>,
}

impl WebStore {
    pub fn new(data_dir: &Path) -> Self {
        let path = data_dir.join(FILE);
        let config = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<WebConfig>(&bytes).ok())
            .map(|mut config| {
                if config.hash.is_empty() {
                    config.enabled = false;
                }
                config
            })
            .unwrap_or_default();
        // Filesystem fallback for asset serving when no desktop host is
        // attached (tests, and running the backend pointed at a build).
        // Production serves the assets embedded by Tauri instead.
        let dist = std::env::var_os("NOULLAMA_WEB_DIST").map(PathBuf::from);
        Self {
            path,
            config: Mutex::new(config),
            dist: Mutex::new(dist),
        }
    }

    pub async fn enabled(&self) -> bool {
        let config = self.config.lock().await;
        config.enabled && !config.hash.is_empty()
    }
    /// (enabled, password set, username) for the snapshot; never the hash.
    pub async fn view(&self) -> (bool, bool, String) {
        let config = self.config.lock().await;
        (
            config.enabled && !config.hash.is_empty(),
            !config.hash.is_empty(),
            config.username.clone(),
        )
    }
    pub async fn dist_dir(&self) -> Option<PathBuf> {
        self.dist.lock().await.clone().or_else(|| {
            let cwd = std::env::current_dir().ok()?.join("dist");
            cwd.is_dir().then_some(cwd)
        })
    }
    #[cfg(test)]
    pub async fn set_dist_dir(&self, dir: PathBuf) {
        *self.dist.lock().await = Some(dir);
    }

    pub async fn set_password(&self, username: &str, password: &str) -> Result<(), String> {
        let username = username.trim();
        if username.is_empty() || username.chars().count() > 64 || username.contains([':', '\n', '\r']) {
            return Err("Choose a username up to 64 characters, without a colon.".into());
        }
        if password.is_empty() {
            return Err("Choose a password.".into());
        }
        if password.chars().count() > 256 {
            return Err("Choose a password of at most 256 characters.".into());
        }
        let hash = argon_hash(password.as_bytes())?;
        let mut config = self.config.lock().await;
        let mut candidate = config.clone();
        candidate.username = username.to_owned();
        candidate.salt.clear();
        candidate.hash = hash;
        // Save before assigning: a failed save must not leave different
        // credentials in memory than on disk.
        self.save(&candidate)?;
        *config = candidate;
        Ok(())
    }
    pub async fn clear_password(&self) -> Result<(), String> {
        let mut config = self.config.lock().await;
        // Only the password goes: keep the username so setting a new
        // password later does not silently fall back to the default name.
        let mut candidate = config.clone();
        candidate.enabled = false;
        candidate.salt.clear();
        candidate.hash.clear();
        self.save(&candidate)?;
        *config = candidate;
        Ok(())
    }
    pub async fn set_enabled(&self, enabled: bool) -> Result<(), String> {
        let mut config = self.config.lock().await;
        if enabled && config.hash.is_empty() {
            return Err("Set a password before turning on the browser interface.".into());
        }
        let mut candidate = config.clone();
        candidate.enabled = enabled;
        self.save(&candidate)?;
        *config = candidate;
        Ok(())
    }
    pub async fn verify(&self, username: &str, password: &str) -> bool {
        // Clone under the lock, then do the (slow) hashing unlocked so
        // snapshots and setters are not stalled behind every login attempt.
        let (stored_username, hash, salt) = {
            let config = self.config.lock().await;
            if config.hash.is_empty() {
                return false;
            }
            (
                config.username.clone(),
                config.hash.clone(),
                config.salt.clone(),
            )
        };
        if !constant_time_eq(username.as_bytes(), stored_username.as_bytes()) {
            return false;
        }
        if hash.starts_with("$argon2id$") {
            return argon_verify(password.as_bytes(), &hash);
        }
        // Legacy stretched SHA-256: verify once, then upgrade in place so
        // the stored hash becomes Argon2id without asking the user again.
        let Some(salt) = unhex(&salt) else {
            return false;
        };
        let candidate = hex(&stretch(&salt, password.as_bytes()));
        if !constant_time_eq(candidate.as_bytes(), hash.as_bytes()) {
            return false;
        }
        if let Ok(upgraded) = argon_hash(password.as_bytes()) {
            let mut config = self.config.lock().await;
            // A concurrent setter may have replaced the hash meanwhile;
            // only upgrade if it is still the legacy one just verified.
            if config.hash == hash {
                let mut candidate = config.clone();
                candidate.hash = upgraded;
                candidate.salt.clear();
                if self.save(&candidate).is_ok() {
                    *config = candidate;
                }
            }
        }
        true
    }

    fn save(&self, config: &WebConfig) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(config).map_err(|e| e.to_string())?;
        let temporary = self
            .path
            .with_extension(format!("json.{}.tmp", uuid::Uuid::new_v4()));
        let write = (|| -> Result<(), String> {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options
                .open(&temporary)
                .map_err(|e| format!("Cannot write {}: {e}", self.path.display()))?;
            file.write_all(&bytes)
                .and_then(|()| file.sync_all())
                .map_err(|e| e.to_string())?;
            drop(file);
            std::fs::rename(&temporary, &self.path).map_err(|e| e.to_string())
        })();
        if write.is_err() {
            let _ = std::fs::remove_file(&temporary);
        }
        write
    }
}

fn argon_hash(password: &[u8]) -> Result<String, String> {
    // PHC salts are unpadded standard-alphabet base64; our uuid bytes are
    // CSPRNG output (Uuid::new_v4 uses getrandom).
    let encoded = STANDARD
        .encode(uuid::Uuid::new_v4().into_bytes())
        .trim_end_matches('=')
        .to_owned();
    let salt = SaltString::from_b64(&encoded)
        .map_err(|e| format!("Could not hash the browser password: {e}"))?;
    Argon2::default()
        .hash_password(password, &salt)
        .map(|hash| hash.to_string())
        .map_err(|e| format!("Could not hash the browser password: {e}"))
}
fn argon_verify(password: &[u8], stored: &str) -> bool {
    PasswordHash::new(stored)
        .map(|parsed| Argon2::default().verify_password(password, &parsed).is_ok())
        .unwrap_or(false)
}

/// Legacy password stretch, kept only to verify hashes stored before the
/// switch to Argon2id (see `verify`, which upgrades them in place).
fn stretch(salt: &[u8], password: &[u8]) -> [u8; 32] {
    let mut state = Sha256::new();
    state.update(salt);
    state.update(password);
    let mut digest: [u8; 32] = state.finalize().into();
    for _ in 1..ITERATIONS {
        let mut hasher = Sha256::new();
        hasher.update(digest);
        hasher.update(salt);
        digest = hasher.finalize().into();
    }
    digest
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}
fn unhex(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok())
        .collect()
}
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let mut diff = a.len() ^ b.len();
    for i in 0..a.len().max(b.len()) {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= (x ^ y) as usize;
    }
    diff == 0
}

// Desktop-only configuration for the browser interface.
#[tauri::command]
pub async fn set_web_password(
    username: String,
    password: String,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    state.web.set_password(&username, &password).await?;
    state
        .log(format!(
            "Browser interface password set for user \"{}\".",
            username.trim()
        ))
        .await;
    Ok(())
}
#[tauri::command]
pub async fn set_web_enabled(
    enabled: bool,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    state.web.set_enabled(enabled).await?;
    state
        .log(format!(
            "Browser interface {}.",
            if enabled { "turned on" } else { "turned off" }
        ))
        .await;
    Ok(())
}
#[tauri::command]
pub async fn clear_web_password(state: tauri::State<'_, AppState>) -> Result<(), String> {
    state.web.clear_password().await?;
    state.log("Browser interface password removed.".into()).await;
    Ok(())
}

/// The frontend asset for a URL path, with its MIME type. Only bundled (or,
/// without a desktop host, `dist/`) files are served; `..` segments are
/// refused before any lookup so dev-mode filesystem reads cannot escape.
pub async fn asset(state: &AppState, raw_path: &str) -> Option<(Vec<u8>, String)> {
    let key = clean_path(raw_path)?;
    let key = if key.is_empty() { "index.html" } else { key.as_str() };
    if let Some(handle) = state.app_handle() {
        if let Some(found) = handle.asset_resolver().get(key.to_owned()) {
            let mut bytes = found.bytes;
            if key == "index.html" {
                bytes = inject_meta(bytes);
            }
            return Some((bytes, found.mime_type));
        }
        // Resolver miss (e.g. `tauri dev` before the first frontend build):
        // fall through to the dist/ filesystem fallback below instead of
        // 404ing assets the packaged resolver would have had.
    }
    let root = state.web.dist_dir().await?;
    let file = root.join(key);
    let canonical = file.canonicalize().ok()?;
    let root = root.canonicalize().ok()?;
    if !canonical.starts_with(&root) || !canonical.is_file() {
        return None;
    }
    let mut bytes = std::fs::read(&canonical).ok()?;
    if key == "index.html" {
        bytes = inject_meta(bytes);
    }
    Some((bytes, mime_type(key).to_owned()))
}

fn clean_path(raw: &str) -> Option<String> {
    let mut parts = Vec::new();
    for part in raw.trim_start_matches('/').split('/') {
        if part.is_empty() {
            continue;
        }
        if part == "." || part == ".." || part.contains('\\') || part.contains('\0') {
            return None;
        }
        parts.push(part.to_owned());
    }
    Some(parts.join("/"))
}
fn inject_meta(mut bytes: Vec<u8>) -> Vec<u8> {
    let head = b"</head>";
    if let Some(at) = bytes.windows(head.len()).position(|w| w == head) {
        let mut out = Vec::with_capacity(bytes.len() + META.len());
        out.extend_from_slice(&bytes[..at]);
        out.extend_from_slice(META.as_bytes());
        out.extend_from_slice(&bytes[at..]);
        bytes = out;
    } else {
        let mut out = META.as_bytes().to_vec();
        out.extend_from_slice(&bytes);
        bytes = out;
    }
    bytes
}
fn mime_type(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or_default() {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "md" => "text/markdown; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

pub type BridgeError = (StatusCode, String);
fn fail(status: StatusCode, message: impl Into<String>) -> BridgeError {
    (status, message.into())
}
fn bad(message: impl Into<String>) -> BridgeError {
    fail(StatusCode::BAD_REQUEST, message)
}
fn done<T: Serialize>(result: Result<T, String>) -> Result<Value, BridgeError> {
    result
        .map(|value| serde_json::to_value(value).unwrap_or(Value::Null))
        .map_err(|error| fail(StatusCode::INTERNAL_SERVER_ERROR, error))
}
fn field<'a>(args: &'a Value, names: &[&str]) -> Result<&'a Value, BridgeError> {
    for name in names {
        if let Some(value) = args.get(name) {
            return Ok(value);
        }
    }
    Err(bad(format!("Missing argument \"{}\".", names[0])))
}
fn string(args: &Value, names: &[&str]) -> Result<String, BridgeError> {
    field(args, names)?
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| bad(format!("Argument \"{}\" must be text.", names[0])))
}
fn opt_string(args: &Value, names: &[&str]) -> Result<Option<String>, BridgeError> {
    match args.get(names[0]).or_else(|| names.get(1).and_then(|n| args.get(n))) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(bad(format!("Argument \"{}\" must be text.", names[0]))),
    }
}
fn boolean(args: &Value, names: &[&str]) -> Result<bool, BridgeError> {
    field(args, names)?
        .as_bool()
        .ok_or_else(|| bad(format!("Argument \"{}\" must be true or false.", names[0])))
}
fn number<T: serde::de::DeserializeOwned>(args: &Value, names: &[&str]) -> Result<T, BridgeError> {
    T::deserialize(field(args, names)?.clone())
        .map_err(|_| bad(format!("Argument \"{}\" has the wrong type.", names[0])))
}
fn opt_number<T: serde::de::DeserializeOwned>(
    args: &Value,
    names: &[&str],
) -> Result<Option<T>, BridgeError> {
    match args.get(names[0]).or_else(|| names.get(1).and_then(|n| args.get(n))) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => T::deserialize(value.clone())
            .map(Some)
            .map_err(|_| bad(format!("Argument \"{}\" has the wrong type.", names[0]))),
    }
}
fn strings(args: &Value, names: &[&str]) -> Result<Vec<String>, BridgeError> {
    serde_json::from_value(field(args, names)?.clone())
        .map_err(|_| bad(format!("Argument \"{}\" must be a list of text.", names[0])))
}
fn typed<T: serde::de::DeserializeOwned>(value: &Value, what: &str) -> Result<T, BridgeError> {
    T::deserialize(value.clone()).map_err(|e| bad(format!("Invalid {what}: {e}")))
}
fn object(args: &Value, names: &[&str]) -> Result<serde_json::Map<String, Value>, BridgeError> {
    match field(args, names)? {
        Value::Object(map) => Ok(map.clone()),
        _ => Err(bad(format!("Argument \"{}\" must be an object.", names[0]))),
    }
}
const DESKTOP_ONLY: &str =
    "That action is in the desktop app only, not the browser interface.";

/// Removes the web-configuration fields from a bridge snapshot. The
/// Settings-tab panel that changes them is desktop-only, so a browser
/// session never receives them — and the commands that change them are
/// not in the allow-list below, so tampering with the page cannot bring
/// the capability back either.
fn strip_web_ui_fields(snapshot: &str) -> String {
    // Fail closed: snapshots are always JSON, so anything else is not
    // sent to a browser session at all.
    let Ok(mut value) = serde_json::from_str::<Value>(snapshot) else {
        return "{}".to_owned();
    };
    if let Value::Object(map) = &mut value {
        map.remove("web_ui_enabled");
        map.remove("web_password_set");
        map.remove("web_username");
    }
    value.to_string()
}

/// Runs one allow-listed command for a browser session. Arguments are
/// validated before the desktop host is required, so malformed calls fail
/// the same way with or without a window attached.
pub async fn dispatch(state: &AppState, command: &str, args: Value) -> Result<Value, BridgeError> {
    use tauri::Manager;
    let host = |state: &AppState| -> Result<tauri::AppHandle, BridgeError> {
        state.app_handle().ok_or_else(|| {
            fail(
                StatusCode::SERVICE_UNAVAILABLE,
                "The browser interface needs the desktop app host.",
            )
        })
    };
    match command {
        "snapshot" => {
            let handle = host(state)?;
            let inner = handle.state::<AppState>();
            done(
                crate::runtime::snapshot(inner)
                    .await
                    .map(|raw| strip_web_ui_fields(&raw)),
            )
        }
        "update_state" => {
            let handle = host(state)?;
            let updates = handle.state::<crate::updates::Updates>();
            done(crate::updates::update_state(handle.clone(), updates).await)
        }
        "set_update_prefs" => {
            let include = boolean(&args, &["includePrereleases", "include_prereleases"])?;
            let check = boolean(&args, &["checkOnLaunch", "check_on_launch"])?;
            let handle = host(state)?;
            let updates = handle.state::<crate::updates::Updates>();
            done(
                crate::updates::set_update_prefs(include, check, handle.clone(), updates).await,
            )
        }
        "probe_runtime" => {
            let path = string(&args, &["path"])?;
            let library = string(&args, &["libraryPath", "library_path"])?;
            done(crate::runtime::probe_runtime(path, library).await)
        }
        "list_presets" => {
            let handle = host(state)?;
            done(crate::presets::list_presets(handle.state::<AppState>()).await)
        }
        "save_preset" => {
            let preset = typed(field(&args, &["preset"])?, "preset")?;
            let handle = host(state)?;
            done(crate::presets::save_preset(preset, handle.state::<AppState>()).await)
        }
        "delete_preset" => {
            let id = string(&args, &["id"])?;
            let handle = host(state)?;
            done(crate::presets::delete_preset(id, handle.state::<AppState>()).await)
        }
        "save_settings" => {
            let settings = object(&args, &["settings"])?;
            let handle = host(state)?;
            done(crate::runtime::save_settings(settings, handle.state::<AppState>()).await)
        }
        "load_fit" => {
            let settings = object(&args, &["settings"])?;
            let replace = opt_string(&args, &["replace"])?;
            let handle = host(state)?;
            done(crate::runtime::load_fit(settings, replace, handle.state::<AppState>()).await)
        }
        "decide" => {
            let payload = field(&args, &["payload"])?.clone();
            let model = opt_string(&args, &["model"])?;
            let handle = host(state)?;
            done(crate::runtime::decide(payload, model, handle.state::<AppState>()).await)
        }
        "start_runtime" => {
            let slot: Option<u32> = opt_number(&args, &["slot"])?;
            let replace = opt_string(&args, &["replace"])?;
            let handle = host(state)?;
            done(crate::runtime::start_runtime(slot, replace, handle.state::<AppState>()).await)
        }
        "unload_model" => {
            let id = string(&args, &["id"])?;
            let handle = host(state)?;
            done(crate::runtime::unload_model(id, handle.state::<AppState>()).await)
        }
        "dismiss_load_error" => {
            let id = string(&args, &["id"])?;
            let handle = host(state)?;
            done(crate::runtime::dismiss_load_error(id, handle.state::<AppState>()).await)
        }
        "crowded_load_warning" => {
            let replace = opt_string(&args, &["replace"])?;
            let handle = host(state)?;
            done(
                crate::runtime::crowded_load_warning(replace, handle.state::<AppState>()).await,
            )
        }
        "model_memory" => {
            let handle = host(state)?;
            done(crate::runtime::model_memory(handle.state::<AppState>()).await)
        }
        "runtime_devices" => {
            let model_path = opt_string(&args, &["modelPath", "model_path"])?;
            let handle = host(state)?;
            done(crate::devices::runtime_devices(model_path, handle.state::<AppState>()).await)
        }
        "set_model_aliases" => {
            let path = string(&args, &["path"])?;
            let aliases = strings(&args, &["aliases"])?;
            let handle = host(state)?;
            done(crate::runtime::set_model_aliases(path, aliases, handle.state::<AppState>()).await)
        }
        "set_model_decision_mode" => {
            let path = string(&args, &["path"])?;
            let mode = string(&args, &["mode"])?;
            let handle = host(state)?;
            done(crate::runtime::set_model_decision_mode(path, mode, handle.state::<AppState>()).await)
        }
        "set_model_runtime_device" => {
            let path = string(&args, &["path"])?;
            let runtime_path = string(&args, &["runtimePath", "runtime_path"])?;
            let selection = typed(field(&args, &["selection"])?, "selection")?;
            let handle = host(state)?;
            done(crate::library::set_model_runtime_device(path, runtime_path, selection, handle.state::<AppState>()).await)
        }
        "set_instance_suffix" => {
            let id = string(&args, &["id"])?;
            let suffix = string(&args, &["suffix"])?;
            let handle = host(state)?;
            done(crate::runtime::set_instance_suffix(id, suffix, handle.state::<AppState>()).await)
        }
        "set_instance_aliases" => {
            let id = string(&args, &["id"])?;
            let aliases = strings(&args, &["aliases"])?;
            let handle = host(state)?;
            done(crate::runtime::set_instance_aliases(id, aliases, handle.state::<AppState>()).await)
        }
        "set_fall_through" => {
            let on = boolean(&args, &["on"])?;
            let handle = host(state)?;
            done(crate::runtime::set_fall_through(on, handle.state::<AppState>()).await)
        }
        "set_any_available_when_busy" => {
            let mode = string(&args, &["mode"])?;
            let handle = host(state)?;
            done(crate::runtime::set_any_available_when_busy(mode, handle.state::<AppState>()).await)
        }
        "set_any_available_wait_ms" => {
            let ms = number(&args, &["ms"])?;
            let handle = host(state)?;
            done(crate::runtime::set_any_available_wait_ms(ms, handle.state::<AppState>()).await)
        }
        "set_memory_preference" => {
            let key = string(&args, &["key"])?;
            let value = boolean(&args, &["value"])?;
            let handle = host(state)?;
            done(crate::runtime::set_memory_preference(key, value, handle.state::<AppState>()).await)
        }
        "set_instance_keep_context" => {
            let id = string(&args, &["id"])?;
            let on = boolean(&args, &["on"])?;
            let handle = host(state)?;
            done(crate::context::set_instance_keep_context(id, on, handle.state::<AppState>()).await)
        }
        "clear_context" => {
            let id = string(&args, &["id"])?;
            let handle = host(state)?;
            done(crate::context::clear_context(id, handle.state::<AppState>()).await)
        }
        "save_library" => {
            let entries: Vec<crate::library::Entry> = typed(field(&args, &["entries"])?, "entries")?;
            let revision = number(&args, &["revision"])?;
            let handle = host(state)?;
            done(crate::library::save_library(entries, revision, handle.state::<AppState>()).await)
        }
        "reload_library" => {
            let handle = host(state)?;
            done(crate::library::reload_library(handle.state::<AppState>()).await)
        }
        "record_sha256" => {
            let path = string(&args, &["path"])?;
            let slot: crate::library::Slot = typed(field(&args, &["slot"])?, "slot")?;
            let handle = host(state)?;
            done(crate::library::record_sha256(path, slot, handle.state::<AppState>()).await)
        }
        "set_sha256_check" => {
            let mode = string(&args, &["mode"])?;
            let handle = host(state)?;
            done(crate::library::set_sha256_check(mode, handle.state::<AppState>()).await)
        }
        "set_require_api_key" => {
            let on = boolean(&args, &["on"])?;
            let handle = host(state)?;
            done(crate::api_keys::set_require_api_key(on, handle.state::<AppState>()).await)
        }
        "list_api_keys" => {
            let handle = host(state)?;
            done(crate::api_keys::list_api_keys(handle.state::<AppState>()).await)
        }
        "create_api_key" => {
            let name = string(&args, &["name"])?;
            let expires: Option<u64> = opt_number(&args, &["expires"])?;
            let models: Option<Vec<crate::api_keys::ModelSelection>> = match args.get("models") {
                None | Some(Value::Null) => None,
                Some(value) => Some(typed(value, "models")?),
            };
            let handle = host(state)?;
            done(crate::api_keys::create_api_key(name, expires, models, handle.state::<AppState>()).await)
        }
        "delete_api_key" => {
            let id = string(&args, &["id"])?;
            let handle = host(state)?;
            done(crate::api_keys::delete_api_key(id, handle.state::<AppState>()).await)
        }
        "hf_session" => {
            let handle = host(state)?;
            done(crate::hub::hf_session(handle.state::<AppState>()).await)
        }
        "set_hf_token" => {
            let token = string(&args, &["token"])?;
            let handle = host(state)?;
            done(crate::hub::set_hf_token(token, handle.state::<AppState>()).await)
        }
        "set_download_transport" => {
            let mode = string(&args, &["mode"])?;
            let handle = host(state)?;
            done(crate::hub::set_download_transport(mode, handle.state::<AppState>()).await)
        }
        "search_models" => {
            let query = string(&args, &["query"])?;
            let context_size = number(&args, &["contextSize", "context_size"])?;
            let gpu_layers = number(&args, &["gpuLayers", "gpu_layers"])?;
            let handle = host(state)?;
            done(crate::hub::search_models(query, context_size, gpu_layers, handle.state::<AppState>()).await)
        }
        "browse_models" => {
            let context_size = number(&args, &["contextSize", "context_size"])?;
            let gpu_layers = number(&args, &["gpuLayers", "gpu_layers"])?;
            let handle = host(state)?;
            done(crate::hub::browse_models(context_size, gpu_layers, handle.state::<AppState>()).await)
        }
        "inspect_model" => {
            let repo = string(&args, &["repo"])?;
            let context_size: Option<u32> = opt_number(&args, &["contextSize", "context_size"])?;
            let gpu_layers: Option<i32> = opt_number(&args, &["gpuLayers", "gpu_layers"])?;
            let handle = host(state)?;
            done(crate::hub::inspect_model(repo, context_size, gpu_layers, handle.state::<AppState>()).await)
        }
        "author_avatar" => {
            let author = string(&args, &["author"])?;
            let pixels: Option<u32> = opt_number(&args, &["pixels"])?;
            let handle = host(state)?;
            done(crate::hub::author_avatar(author, pixels, handle.state::<AppState>()).await)
        }
        "download_model" => {
            let repo = string(&args, &["repo"])?;
            let filename = string(&args, &["filename"])?;
            let transport = opt_string(&args, &["transport"])?;
            let handle = host(state)?;
            done(crate::hub::download_model(repo, filename, transport, handle.state::<AppState>()).await)
        }
        "local_models" => {
            let handle = host(state)?;
            done(crate::hub::local_models(handle.state::<AppState>()).await)
        }
        "model_mtp" => {
            let path = string(&args, &["path"])?;
            let handle = host(state)?;
            done(crate::hub::model_mtp(path, handle.state::<AppState>()).await)
        }
        "model_repo" => {
            let path = string(&args, &["path"])?;
            let handle = host(state)?;
            done(crate::hub::model_repo(path, handle.state::<AppState>()).await)
        }
        "cancel_download" => {
            let id = string(&args, &["id"])?;
            let handle = host(state)?;
            done(crate::hub::cancel_download(id, handle.state::<AppState>()).await)
        }
        "dismiss_download" => {
            let id = string(&args, &["id"])?;
            let handle = host(state)?;
            done(crate::hub::dismiss_download(id, handle.state::<AppState>()).await)
        }
        "discover_runtimes" => {
            let handle = host(state)?;
            done(crate::runtimes::discover_runtimes(handle.state::<AppState>()).await)
        }
        "runtime_releases" => {
            let backend = string(&args, &["backend"])?;
            let handle = host(state)?;
            done(crate::runtimes::runtime_releases(backend, handle.state::<AppState>()).await)
        }
        "download_runtimes" => {
            let plan_id = string(&args, &["planId", "plan_id"])?;
            let handle = host(state)?;
            done(crate::runtimes::download_runtimes(plan_id, handle.state::<AppState>()).await)
        }
        "download_cpu_runtime" => {
            let handle = host(state)?;
            done(crate::runtimes::download_cpu_runtime(handle.state::<AppState>()).await)
        }
        "update_runtime_now" => {
            let handle = host(state)?;
            done(crate::runtime_updates::update_runtime_now(handle.state::<AppState>()).await)
        }
        "set_auto_update_runtime" => {
            let value = boolean(&args, &["value"])?;
            let handle = host(state)?;
            done(crate::runtime_updates::set_auto_update_runtime(value, handle.state::<AppState>()).await)
        }
        _ => Err(fail(StatusCode::FORBIDDEN, DESKTOP_ONLY)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_state() -> (AppState, PathBuf) {
        let path = std::env::temp_dir().join(format!("noullama-web-{}", uuid::Uuid::new_v4()));
        (AppState::new(path.clone()).unwrap(), path)
    }

    #[tokio::test]
    async fn password_is_argon2id_hashed_and_rechecked() {
        let (state, path) = temp_state();
        assert!(!state.web.enabled().await);
        assert!(state.web.set_password("andrew", "").await.is_err());
        // Any non-empty password is accepted, however short.
        state.web.set_password("andrew", "short").await.unwrap();
        assert!(state.web.verify("andrew", "short").await);
        state.web.set_password("andrew", "correct horse").await.unwrap();
        assert!(state.web.verify("andrew", "correct horse").await);
        assert!(!state.web.verify("andrew", "wrong horse").await);
        assert!(!state.web.verify("other", "correct horse").await);
        // Not stored in plain text, and the file is owner-only.
        let text = std::fs::read_to_string(path.join(FILE)).unwrap();
        assert!(!text.contains("correct horse"));
        assert!(text.contains("$argon2id$"), "stored hash is Argon2id: {text}");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(path.join(FILE)).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        // Survives a relaunch; enabling without a password is refused.
        let relaunched = AppState::new(path.clone()).unwrap();
        assert!(relaunched.web.verify("andrew", "correct horse").await);
        assert!(!relaunched.web.enabled().await);
        relaunched.web.set_enabled(true).await.unwrap();
        assert!(relaunched.web.enabled().await);
        relaunched.web.clear_password().await.unwrap();
        assert!(relaunched.web.set_enabled(true).await.is_err());
        // Removing the password keeps the username (in memory and on disk),
        // so a later password reset does not change who the user signs in as.
        assert_eq!(relaunched.web.view().await, (false, false, "andrew".to_string()));
        assert!(!relaunched.web.verify("andrew", "correct horse").await);
        let after_clear = AppState::new(path.clone()).unwrap();
        assert_eq!(after_clear.web.view().await, (false, false, "andrew".to_string()));
        std::fs::remove_dir_all(path).unwrap();
    }

    #[tokio::test]
    async fn legacy_stretched_hash_verifies_once_then_upgrades() {
        let path = std::env::temp_dir().join(format!("noullama-web-legacy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).unwrap();
        let salt = [7u8; 16];
        let legacy = json!({
            "enabled": true,
            "username": "andrew",
            "salt": hex(&salt),
            "hash": hex(&stretch(&salt, b"correct horse")),
        });
        std::fs::write(path.join(FILE), legacy.to_string()).unwrap();
        let state = AppState::new(path.clone()).unwrap();
        assert!(state.web.enabled().await);
        assert!(!state.web.verify("andrew", "wrong horse").await);
        assert!(state.web.verify("andrew", "correct horse").await);
        // The successful legacy check rewrote the file as Argon2id.
        let text = std::fs::read_to_string(path.join(FILE)).unwrap();
        assert!(text.contains("$argon2id$"), "upgraded hash: {text}");
        assert!(state.web.verify("andrew", "correct horse").await);
        assert!(!state.web.verify("andrew", "wrong horse").await);
        std::fs::remove_dir_all(path).unwrap();
    }

    #[test]
    fn bridge_snapshot_strips_web_config_fields() {
        let raw = r#"{"settings":{},"web_ui_enabled":true,"web_password_set":true,"web_username":"andrew","api_port":11435}"#;
        let stripped = strip_web_ui_fields(raw);
        let value: Value = serde_json::from_str(&stripped).unwrap();
        assert!(value.get("web_ui_enabled").is_none());
        assert!(value.get("web_password_set").is_none());
        assert!(value.get("web_username").is_none());
        assert_eq!(value["api_port"], 11435);
        // Non-JSON fails closed rather than passing through unstripped.
        assert_eq!(strip_web_ui_fields("not json"), "{}");
    }

    #[tokio::test]
    async fn bridge_denies_desktop_only_and_unknown_commands() {
        let (state, path) = temp_state();
        for command in [
            "pick_model_file",
            "pick_image_files",
            "reveal_model_file",
            "open_models_file",
            "open_backups_folder",
            "quit_app",
            "request_quit",
            "set_confirm_quit",
            "stop_runtime",
            "install_update",
            "check_for_update",
            "set_web_password",
            "set_web_enabled",
            "clear_web_password",
            "something_else",
        ] {
            let (status, message) = dispatch(&state, command, json!({})).await.unwrap_err();
            assert_eq!(status, StatusCode::FORBIDDEN, "{command}");
            assert!(message.contains("desktop app"), "{command}: {message}");
        }
        // Bad arguments are 400 before any host is needed.
        let (status, _) = dispatch(&state, "decide", json!({})).await.unwrap_err();
        assert_eq!(status, StatusCode::BAD_REQUEST);
        std::fs::remove_dir_all(path).unwrap();
    }

    #[tokio::test]
    async fn assets_never_escape_the_frontend_root() {
        let (state, path) = temp_state();
        let dist = path.join("dist-test");
        std::fs::create_dir_all(dist.join("assets")).unwrap();
        std::fs::write(dist.join("index.html"), "<html><head></head>").unwrap();
        std::fs::write(dist.join("assets/app.js"), "js").unwrap();
        std::fs::write(path.join("secret.txt"), "secret").unwrap();
        state.web.set_dist_dir(dist.clone()).await;
        let (bytes, mime) = asset(&state, "assets/app.js").await.unwrap();
        assert_eq!(bytes, b"js");
        assert!(mime.starts_with("text/javascript"));
        let (bytes, _) = asset(&state, "").await.unwrap();
        assert!(String::from_utf8_lossy(&bytes).contains(META));
        for escape in ["../secret.txt", "..\\secret.txt", "assets/../../secret.txt"] {
            assert!(asset(&state, escape).await.is_none(), "{escape}");
        }
        std::fs::remove_dir_all(path).unwrap();
    }
}
