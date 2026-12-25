// Captura nativa de tela/janela, fora do getDisplayMedia do HTML.
// O Rust captura os quadros (xcap: DXGI/GDI no Windows) e emite JPEGs para o
// frontend, que desenha num <canvas> e usa canvas.captureStream() como trilha
// WebRTC. Funciona, mas JPEG quadro a quadro é pesado para 1080p60: o teto
// prático fica em ~30 FPS e consome CPU. O passo seguinte para 60 FPS de
// verdade é codificar H.264 nativo (Media Foundation no Windows) e entregar
// a trilha pronta ao WebRTC — ver README, seção "Captura nativa".
use std::{
    io::Cursor,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use xcap::{Monitor, Window};

#[derive(Serialize, Clone)]
pub struct CaptureSource {
    pub id: String, // "monitor:<id>" ou "window:<id>"
    pub kind: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub thumbnail: String, // JPEG base64 reduzido, para o seletor estilo Discord
}

#[derive(Default)]
pub struct CaptureState {
    running: Arc<AtomicBool>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
}

fn jpeg_base64(img: &image::RgbaImage, quality: u8) -> Option<String> {
    let rgb = image::DynamicImage::ImageRgba8(img.clone()).to_rgb8();
    let mut buf = Cursor::new(Vec::new());
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, quality)
        .encode_image(&rgb)
        .ok()?;
    Some(STANDARD.encode(buf.into_inner()))
}

fn thumbnail(img: &image::RgbaImage) -> String {
    let small = image::DynamicImage::ImageRgba8(img.clone())
        .thumbnail(320, 180)
        .to_rgba8();
    jpeg_base64(&small, 60).unwrap_or_default()
}

/// Lista telas e janelas capturáveis, com miniatura — alimenta o seletor
/// próprio do Orbital, no estilo do seletor do Discord.
#[tauri::command]
pub fn list_capture_sources() -> Result<Vec<CaptureSource>, String> {
    let mut sources = Vec::new();
    for monitor in Monitor::all().map_err(|e| e.to_string())? {
        let thumb = monitor.capture_image().map(|img| thumbnail(&img)).unwrap_or_default();
        sources.push(CaptureSource {
            id: format!("monitor:{}", monitor.id().map_err(|e| e.to_string())?),
            kind: "monitor".into(),
            name: monitor.name().unwrap_or_else(|_| "Tela".into()),
            width: monitor.width().unwrap_or(0),
            height: monitor.height().unwrap_or(0),
            thumbnail: thumb,
        });
    }
    for window in Window::all().map_err(|e| e.to_string())? {
        if window.is_minimized().unwrap_or(false) {
            continue;
        }
        let title = window.title().unwrap_or_default();
        if title.trim().is_empty() {
            continue;
        }
        let thumb = window.capture_image().map(|img| thumbnail(&img)).unwrap_or_default();
        sources.push(CaptureSource {
            id: format!("window:{}", window.id().map_err(|e| e.to_string())?),
            kind: "window".into(),
            name: title,
            width: window.width().unwrap_or(0),
            height: window.height().unwrap_or(0),
            thumbnail: thumb,
        });
    }
    Ok(sources)
}

fn capture_once(kind: &str, id: u32) -> Option<image::RgbaImage> {
    if kind == "monitor" {
        Monitor::all().ok()?.into_iter().find(|m| m.id().ok() == Some(id))?.capture_image().ok()
    } else {
        Window::all().ok()?.into_iter().find(|w| w.id().ok() == Some(id))?.capture_image().ok()
    }
}

/// Começa a capturar a fonte escolhida e emite eventos "native-frame"
/// { jpeg, width, height } para o frontend desenhar no canvas.
#[tauri::command]
pub fn start_native_capture(
    app: AppHandle,
    state: State<'_, CaptureState>,
    source_id: String,
    fps: u32,
) -> Result<(), String> {
    stop_worker(&state);
    let (kind, raw) = source_id.split_once(':').ok_or("fonte inválida")?;
    let kind = kind.to_string();
    let id: u32 = raw.parse().map_err(|_| "fonte inválida")?;
    let fps = fps.clamp(5, 60);
    let running = state.running.clone();
    running.store(true, Ordering::SeqCst);
    let worker = std::thread::spawn(move || {
        let frame_time = Duration::from_millis(1000 / fps as u64);
        while running.load(Ordering::SeqCst) {
            let started = Instant::now();
            if let Some(img) = capture_once(&kind, id) {
                if let Some(jpeg) = jpeg_base64(&img, 72) {
                    let _ = app.emit(
                        "native-frame",
                        serde_json::json!({ "jpeg": jpeg, "width": img.width(), "height": img.height() }),
                    );
                }
            }
            if let Some(rest) = frame_time.checked_sub(started.elapsed()) {
                std::thread::sleep(rest);
            }
        }
    });
    *state.worker.lock().unwrap() = Some(worker);
    Ok(())
}

fn stop_worker(state: &CaptureState) {
    state.running.store(false, Ordering::SeqCst);
    if let Some(worker) = state.worker.lock().unwrap().take() {
        let _ = worker.join();
    }
}

#[tauri::command]
pub fn stop_native_capture(state: State<'_, CaptureState>) {
    stop_worker(&state);
}
