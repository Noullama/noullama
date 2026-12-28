use crate::{lifecycle::shutdown_app, runtime::AppState};
use std::sync::atomic::Ordering;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Emitter, Manager,
};

pub fn request_exit(app: &tauri::AppHandle, code: i32) {
    let state = app.state::<AppState>().inner().clone();
    if state.app.exiting.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        shutdown_app(&state).await;
        app.exit(code);
    });
}

#[tauri::command]
pub fn quit_app(app: tauri::AppHandle) -> Result<(), String> {
    if !app
        .state::<AppState>()
        .app
        .quit_confirmation
        .swap(false, Ordering::SeqCst)
    {
        return Err("Request the quit confirmation before exiting.".into());
    }
    request_exit(&app, 0);
    Ok(())
}

#[tauri::command]
pub async fn request_quit(app: tauri::AppHandle) {
    let state = app.state::<AppState>().inner().clone();
    // Confirmation switched off in Settings: quit at once, no dialog.
    let confirm = state.settings.lock().await.confirm_quit;
    if !confirm {
        state.app.quit_confirmation.store(false, Ordering::SeqCst);
        request_exit(&app, 0);
        return;
    }
    state
        .app
        .quit_confirmation
        .store(true, Ordering::SeqCst);
    // Tells the window at once, so the prompt does not wait for the next
    // snapshot poll. The poll still shows it if the event is missed.
    let _ = app.emit("quit-requested", ());
    // No window to confirm in: the user asked to quit from the tray, so do.
    if !open_window(&app) {
        request_exit(&app, 0);
    }
}

#[tauri::command]
pub fn cancel_quit(state: tauri::State<'_, AppState>) {
    state.app.quit_confirmation.store(false, Ordering::SeqCst);
}

fn open_window(app: &tauri::AppHandle) -> bool {
    let state = app.state::<AppState>();
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        state.app.ui_exited.store(false, Ordering::SeqCst);
        return true;
    }
    // The window was destroyed by "Exit application UI": rebuild it from
    // the same config the app started with. Only clear `ui_exited` once a
    // window exists again, so a failed rebuild keeps absorbing the
    // last-window exit instead of quitting the app.
    let windows = &app.config().app.windows;
    let rebuilt = windows
        .iter()
        .find(|config| config.label == "main")
        .and_then(|config| tauri::WebviewWindowBuilder::from_config(app, config).ok())
        .map(|builder| builder.build());
    let failure = match &rebuilt {
        Some(Ok(_)) => {
            state.app.ui_exited.store(false, Ordering::SeqCst);
            None
        }
        Some(Err(error)) => Some(format!("Could not reopen the application window: {error}")),
        None => Some("Could not reopen the application window: no main window config.".into()),
    };
    if let Some(message) = failure {
        let state = state.inner().clone();
        tauri::async_runtime::spawn(async move {
            state.log(message).await;
        });
        return false;
    }
    true
}

/// Closes the desktop window for good while the app itself — models,
/// API, downloads and the browser interface — keeps running in the tray.
/// On Linux the WebKit web process is terminated explicitly first:
/// destroying the window only drops the GTK widget, and the pooled web
/// process would otherwise linger for the next window. `destroy` skips the
/// close-requested handler, so no quit prompt and no hide-to-tray; the
/// last-window exit request it causes is absorbed via
/// `AppControl::ui_exited` in main.rs.
fn exit_application_ui(app: &tauri::AppHandle) {
    let state = app.state::<AppState>().inner().clone();
    state.app.ui_exited.store(true, Ordering::SeqCst);
    if let Some(window) = app.get_webview_window("main") {
        #[cfg(target_os = "linux")]
        let _ = window.with_webview(|webview| {
            use webkit2gtk::WebViewExt;
            webview.inner().terminate_web_process();
        });
        let _ = window.destroy();
    }
    tauri::async_runtime::spawn(async move {
        state
            .log("Application UI closed. Models, API and browser interface keep running.".into())
            .await;
    });
}

#[cfg(target_os = "linux")]
pub fn tray_host_available() -> bool {
    use dbus::blocking::stdintf::org_freedesktop_dbus::Properties;
    let Ok(connection) = dbus::blocking::Connection::new_session() else {
        return false;
    };
    let proxy = connection.with_proxy(
        "org.kde.StatusNotifierWatcher",
        "/StatusNotifierWatcher",
        std::time::Duration::from_millis(300),
    );
    proxy
        .get::<bool>(
            "org.kde.StatusNotifierWatcher",
            "IsStatusNotifierHostRegistered",
        )
        .unwrap_or(false)
}

#[cfg(not(target_os = "linux"))]
pub fn tray_host_available() -> bool {
    true
}

pub fn install_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(target_os = "linux")]
    {
        // The backend loads these at runtime and panics if neither is present.
        // Probe first so machines without the tray library retain normal close.
        let available = ["libayatana-appindicator3.so.1", "libappindicator3.so.1"]
            .iter()
            .any(|library| {
                // SAFETY: these are the same fixed system library names used by
                // tray-icon's AppIndicator backend; no symbols escape this scope.
                unsafe { libloading::Library::new(library).is_ok() }
            });
        if !available {
            return Err(
                "AppIndicator library is unavailable; closing the window will quit Noullama."
                    .into(),
            );
        }
    }
    let open = MenuItem::with_id(app, "open", "Open Noullama", true, None::<&str>)?;
    let exit_ui = MenuItem::with_id(app, "exit-ui", "Exit application UI", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Noullama", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &exit_ui, &quit])?;
    let icon = app
        .default_window_icon()
        .ok_or("Tray icon is unavailable")?
        .clone();
    TrayIconBuilder::with_id("noullama")
        .icon(icon)
        .tooltip("Noullama")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => {
                open_window(app);
            }
            "exit-ui" => exit_application_ui(app),
            "quit" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move { request_quit(app).await; });
            }
            _ => {}
        })
        .build(app)?;
    app.state::<AppState>()
        .app
        .tray_created
        .store(true, Ordering::SeqCst);
    Ok(())
}

pub fn handle_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
        let state = window.state::<AppState>();
        if state.app.tray_created.load(Ordering::SeqCst)
            && !state.app.exiting.load(Ordering::SeqCst)
            && tray_host_available()
            && window.hide().is_ok()
        {
            api.prevent_close();
        } else if !state.app.exiting.load(Ordering::SeqCst) {
            api.prevent_close();
            let app = window.app_handle().clone();
            tauri::async_runtime::spawn(async move { request_quit(app).await; });
        }
    }
}

pub fn install_signal_handler(app: tauri::AppHandle) {
    #[cfg(unix)]
    {
        // Register before starting any listeners, rather than waiting for a
        // background future to be polled after GTK/tray initialization.
        let signals = tauri::async_runtime::block_on(async {
            use tokio::signal::unix::{signal, SignalKind};
            Ok::<_, std::io::Error>((
                signal(SignalKind::terminate())?,
                signal(SignalKind::interrupt())?,
            ))
        });
        if let Ok((mut terminate, mut interrupt)) = signals {
            tauri::async_runtime::spawn(async move {
                tokio::select! {
                    _ = interrupt.recv() => {},
                    _ = terminate.recv() => {},
                }
                request_exit(&app, 0);
            });
            return;
        }
    }
    tauri::async_runtime::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            request_exit(&app, 0);
        }
    });
}
