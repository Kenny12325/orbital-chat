// Orbital Chat para Windows: uma janela Win32 com o WebView2, que já vem no Windows 10/11.
// Nada de navegador embutido, por isso o .exe tem poucas centenas de KB.
#![windows_subsystem = "windows"]

use std::{cell::RefCell, sync::mpsc};

use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
use windows::{
    core::{w, Interface, Result, BOOL, HSTRING, PCWSTR, PWSTR},
    Win32::{
        Foundation::{E_POINTER, HWND, LPARAM, LRESULT, RECT, WPARAM},
        Graphics::Gdi::{CreateSolidBrush, GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST},
        System::{
            Com::{CoInitializeEx, CoTaskMemFree, COINIT_APARTMENTTHREADED},
            LibraryLoader::GetModuleHandleW,
        },
        UI::{
            HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2},
            WindowsAndMessaging::*,
        },
    },
};

/// Endereço do servidor, definido na compilação.
const URL: &str = match option_env!("ORBITAL_URL") {
    Some(url) => url,
    None => "http://localhost:3000/",
};

/// Corta serviços do navegador que uma janela só de chamada não usa.
const BROWSER_ARGS: &str = "--autoplay-policy=no-user-gesture-required \
    --renderer-process-limit=1 --disable-background-networking --disable-component-update \
    --disable-domain-reliability --disable-sync --no-pings \
    --disable-features=msSmartScreenProtection,Translate,OptimizationHints,MediaRouter,SpareRendererForSitePerProcess";

thread_local! {
    static CONTROLLER: RefCell<Option<ICoreWebView2Controller>> = const { RefCell::new(None) };
    /// Posição da janela antes da tela cheia.
    static WINDOWED: RefCell<Option<RECT>> = const { RefCell::new(None) };
}

fn main() {
    if let Err(err) = run() {
        let text = HSTRING::from(format!(
            "Não consegui abrir o Orbital Chat.\n\nSe o WebView2 não estiver instalado, baixe em:\n\
             https://go.microsoft.com/fwlink/p/?LinkId=2124703\n\n{err:?}"
        ));
        unsafe { MessageBoxW(None, &text, w!("Orbital Chat"), MB_ICONERROR) };
    }
}

fn run() -> webview2_com::Result<()> {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().map_err(Error::WindowsError)?;
        let hwnd = create_window().map_err(Error::WindowsError)?;
        let controller = create_webview(hwnd)?;
        setup(hwnd, &controller).map_err(Error::WindowsError)?;
        CONTROLLER.set(Some(controller));
        fit(hwnd);

        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    Ok(())
}

unsafe fn create_window() -> Result<HWND> {
    let instance = GetModuleHandleW(None)?.into();
    let class = WNDCLASSW {
        lpfnWndProc: Some(window_proc),
        hInstance: instance,
        hCursor: LoadCursorW(None, IDC_ARROW)?,
        hbrBackground: CreateSolidBrush(windows::Win32::Foundation::COLORREF(0x22_1f_1e)),
        lpszClassName: w!("OrbitalChat"),
        ..Default::default()
    };
    RegisterClassW(&class);
    CreateWindowExW(
        WINDOW_EX_STYLE::default(),
        w!("OrbitalChat"),
        w!("Orbital Chat"),
        WS_OVERLAPPEDWINDOW | WS_VISIBLE,
        CW_USEDEFAULT,
        CW_USEDEFAULT,
        1100,
        720,
        None,
        None,
        Some(instance),
        None,
    )
}

unsafe fn create_webview(hwnd: HWND) -> webview2_com::Result<ICoreWebView2Controller> {
    // Sem isto o WebView2 tenta gravar ao lado do .exe.
    let data = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into()) + "\\OrbitalChat";
    let options = CoreWebView2EnvironmentOptions::default();
    options.set_additional_browser_arguments(BROWSER_ARGS.into());
    let options: ICoreWebView2EnvironmentOptions = options.into();

    let (tx, rx) = mpsc::channel();
    CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| {
            CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &HSTRING::from(data), &options, &handler)
                .map_err(Error::WindowsError)
        }),
        Box::new(move |code, env| {
            code?;
            let _ = tx.send(env);
            Ok(())
        }),
    )?;
    let missing = || Error::WindowsError(E_POINTER.into());
    let env = rx.recv().ok().flatten().ok_or_else(missing)?;

    let (tx, rx) = mpsc::channel();
    CreateCoreWebView2ControllerCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| env.CreateCoreWebView2Controller(hwnd, &handler).map_err(Error::WindowsError)),
        Box::new(move |code, controller| {
            code?;
            let _ = tx.send(controller);
            Ok(())
        }),
    )?;
    rx.recv().ok().flatten().ok_or_else(missing)
}

unsafe fn setup(hwnd: HWND, controller: &ICoreWebView2Controller) -> Result<()> {
    let webview = controller.CoreWebView2()?;
    let settings = webview.Settings()?;
    settings.SetAreDefaultContextMenusEnabled(false)?;
    settings.SetIsStatusBarEnabled(false)?;

    let mut token = 0;
    // Microfone liberado sem perguntar, só para a página do próprio Orbital.
    webview.add_PermissionRequested(
        &PermissionRequestedEventHandler::create(Box::new(|_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
            args.PermissionKind(&mut kind)?;
            let mut uri = PWSTR::null();
            args.Uri(&mut uri)?;
            let ours = uri.to_string().is_ok_and(|u| u.starts_with(URL));
            CoTaskMemFree(Some(uri.0 as _));
            if ours && kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
                args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
            }
            Ok(())
        })),
        &mut token,
    )?;
    webview.add_ContainsFullScreenElementChanged(
        &ContainsFullScreenElementChangedEventHandler::create(Box::new(move |webview, _| {
            let mut full = BOOL::default();
            if let Some(webview) = webview {
                webview.ContainsFullScreenElement(&mut full)?;
            }
            fullscreen(hwnd, full.as_bool())
        })),
        &mut token,
    )?;
    webview.Navigate(&HSTRING::from(URL))
}

unsafe fn fullscreen(hwnd: HWND, on: bool) -> Result<()> {
    let area = if on {
        let mut before = RECT::default();
        GetWindowRect(hwnd, &mut before)?;
        WINDOWED.set(Some(before));
        let mut info = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
        let _ = GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &mut info);
        info.rcMonitor
    } else {
        match WINDOWED.take() {
            Some(before) => before,
            None => return Ok(()),
        }
    };
    let style = if on { WS_POPUP | WS_VISIBLE } else { WS_OVERLAPPEDWINDOW | WS_VISIBLE };
    SetWindowLongPtrW(hwnd, GWL_STYLE, style.0 as isize);
    let (w, h) = (area.right - area.left, area.bottom - area.top);
    SetWindowPos(hwnd, None, area.left, area.top, w, h, SWP_FRAMECHANGED | SWP_NOZORDER)
}

unsafe fn fit(hwnd: HWND) {
    CONTROLLER.with_borrow(|controller| {
        let Some(controller) = controller else { return };
        let mut area = RECT::default();
        if GetClientRect(hwnd, &mut area).is_ok() {
            let _ = controller.SetBounds(area);
        }
    });
}

/// Minimizado (ex.: jogando), o WebView2 devolve ao Windows a memória que não está usando.
unsafe fn save_memory(minimized: bool) {
    CONTROLLER.with_borrow(|controller| {
        let Some(controller) = controller else { return };
        let _ = controller.SetIsVisible(!minimized);
        if let Ok(webview) = controller.CoreWebView2().and_then(|w| w.cast::<ICoreWebView2_19>()) {
            let _ = webview.SetMemoryUsageTargetLevel(if minimized {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
            } else {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
            });
        }
    });
}

extern "system" fn window_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    unsafe {
        match msg {
            WM_SIZE => {
                let minimized = wparam.0 as u32 == SIZE_MINIMIZED;
                save_memory(minimized);
                if !minimized {
                    fit(hwnd);
                }
            }
            WM_MOVE => CONTROLLER.with_borrow(|c| {
                if let Some(c) = c {
                    let _ = c.NotifyParentWindowPositionChanged();
                }
            }),
            WM_SETFOCUS => CONTROLLER.with_borrow(|c| {
                if let Some(c) = c {
                    let _ = c.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
                }
            }),
            WM_DESTROY => {
                // fecha a chamada na hora, sem deixar processo do navegador para trás
                if let Some(c) = CONTROLLER.take() {
                    let _ = c.Close();
                }
                PostQuitMessage(0);
            }
            _ => return DefWindowProcW(hwnd, msg, wparam, lparam),
        }
        LRESULT(0)
    }
}
