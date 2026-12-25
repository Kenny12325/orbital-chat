mod capture;
mod server;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    server::start();
    tauri::Builder::default()
        .manage(capture::CaptureState::default())
        .invoke_handler(tauri::generate_handler![
            capture::list_capture_sources,
            capture::start_native_capture,
            capture::stop_native_capture
        ])
        .run(tauri::generate_context!())
        .expect("erro ao iniciar o Orbital Chat");
}
