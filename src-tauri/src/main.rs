mod menu;
use serde_json::Value;
use std::{path::PathBuf, sync::Mutex};
use tauri::{Emitter, Manager};

// A single queue covers cold starts and OpenURL events sent to a running app.
// Pass links through to the broker unchanged, never reinterpret them as paths.
struct OpenFiles(Mutex<Vec<String>>);

#[tauri::command]
fn take_open_files(state: tauri::State<'_, OpenFiles>) -> Vec<String> {
    std::mem::take(&mut *state.0.lock().unwrap())
}

#[tauri::command]
fn copy_text(text: String) -> Result<(), String> {
    arboard::Clipboard::new()
        .and_then(|mut clipboard| clipboard.set_text(text))
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn workspace(request: Value) -> Result<Value, String> {
    let bin = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .with_file_name("rowbin");
    rowbin_transport::request(&bin, request)
        .await
        .map_err(|e| format!("{e:#}"))
}

fn main() {
    let paths = std::env::args_os()
        .skip(1)
        .filter_map(|arg| arg.into_string().ok())
        .filter(|arg| arg.starts_with("rowbin://") || PathBuf::from(arg).is_file())
        .collect();
    let app = tauri::Builder::default()
        .menu(menu::build)
        .on_menu_event(|app, event| {
            let _ = app.emit("rowbin-menu", event.id().as_ref());
        })
        .manage(OpenFiles(Mutex::new(paths)))
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            workspace,
            take_open_files,
            copy_text
        ])
        .build(tauri::generate_context!())
        .expect("Cannot initialize Rowbin");
    app.run(|app, event| {
        // macOS Quit bypasses a webview close request. Route it through the
        // same asynchronous flush as the title-bar close button.
        if let tauri::RunEvent::ExitRequested { ref api, .. } = event
            && let Some(window) = app.get_webview_window("main")
        {
            api.prevent_exit();
            let _ = window.close();
        }
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = event {
            let state = app.state::<OpenFiles>();
            state
                .0
                .lock()
                .unwrap()
                .extend(urls.into_iter().filter_map(|url| match url.scheme() {
                    "file" => url.to_file_path().ok()?.into_os_string().into_string().ok(),
                    "rowbin" => Some(url.to_string()),
                    _ => None,
                }));
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            let _ = app.emit("rowbin-open", ());
        }
    });
}
