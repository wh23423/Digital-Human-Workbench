#![windows_subsystem = "windows"]

use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use tao::dpi::LogicalSize;
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::WindowExtWindows;
use tao::window::{Icon, WindowBuilder};
use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use windows_sys::Win32::Foundation::HWND;
use windows_sys::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_USE_IMMERSIVE_DARK_MODE,
    DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
};
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use wry::{WebContext, WebViewBuilder};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const LEGACY_RUNTIME_ROOT: &str = r"E:\DigitalHumanRuntime";
const APP_URL: &str = "http://127.0.0.1:3001";
const WINDOW_TITLE: &str = "数字人工作台 · 语音与视频创作端";

#[derive(Debug)]
enum UserEvent {
    Minimize,
    ToggleMaximize,
    Close,
    StartDrag,
    Reload,
    OpenExternal(String),
    ApiReady,
    ApiTimeout,
}

const INIT_SCRIPT: &str = r#"
(() => {
  if (window.__DH_DESKTOP__) return;
  const post = (msg) => {
    try {
      window.ipc.postMessage(msg);
    } catch (_) {}
  };
  const bridge = {
    isDesktop: true,
    platform: 'windows',
    isMaximized: false,
    minimize: () => post('minimize'),
    toggleMaximize: () => post('toggle_maximize'),
    close: () => post('close'),
    startDrag: () => post('start_drag'),
    reload: () => post('reload'),
    openExternal: (url) => {
      if (typeof url === 'string' && url.trim()) {
        post('open_external:' + url.trim());
      }
    },
  };
  Object.defineProperty(window, '__DH_DESKTOP__', {
    value: bridge,
    writable: false,
    configurable: false,
  });
  const markShell = () => {
    const root = document.documentElement;
    if (root) {
      root.dataset.desktopShell = '1';
      root.dataset.windowMaximized = bridge.isMaximized ? '1' : '0';
    }
  };
  markShell();
  document.addEventListener('DOMContentLoaded', markShell, { once: true });
})();
"#;

const LOADING_HTML: &str = r#"<!doctype html>
<html lang="zh-CN" data-desktop-shell="1">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>数字人工作台 · 正在启动</title>
  <style>
    * { box-sizing: border-box; user-select: none; }
    html, body {
      margin: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: #040812;
      color: #eef6ff;
      font-family: 'Microsoft YaHei', 'PingFang SC', system-ui, sans-serif;
    }
    .bg {
      position: fixed;
      inset: 0;
      background:
        radial-gradient(780px 520px at 15% 15%, rgba(14, 165, 233, 0.22), transparent 62%),
        radial-gradient(680px 480px at 85% 20%, rgba(6, 182, 212, 0.16), transparent 60%),
        radial-gradient(720px 520px at 65% 92%, rgba(20, 184, 166, 0.14), transparent 64%),
        linear-gradient(180deg, #040812 0%, #060d1c 55%, #040812 100%);
    }
    .bar {
      position: fixed;
      top: 0; left: 0; right: 0;
      height: 38px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 8px 0 14px;
      background: rgba(6, 14, 28, 0.78);
      border-bottom: 1px solid rgba(148, 210, 255, 0.14);
      backdrop-filter: blur(20px);
      z-index: 10;
    }
    .bar-left {
      display: flex;
      align-items: center;
      gap: 9px;
      font-size: 12px;
      font-weight: 600;
      color: #dbeafe;
    }
    .badge {
      width: 20px; height: 20px; border-radius: 6px;
      display: grid; place-items: center;
      font-size: 10px; font-weight: 800; color: #ecfeff;
      background: linear-gradient(135deg, #0ea5e9, #06b6d4);
      box-shadow: 0 2px 10px rgba(14, 165, 233, 0.45);
    }
    .bar-btns { display: flex; gap: 4px; }
    .bar-btn {
      width: 30px; height: 26px; border: 1px solid transparent;
      border-radius: 7px; background: transparent; color: #94b8db;
      display: grid; place-items: center; cursor: pointer;
      transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
    }
    .bar-btn:hover {
      background: rgba(56, 189, 248, 0.14);
      border-color: rgba(125, 211, 252, 0.28);
      color: #f0f9ff;
    }
    .bar-btn.close:hover {
      background: rgba(239, 68, 68, 0.24);
      border-color: rgba(248, 113, 113, 0.45);
      color: #fecaca;
    }
    .stage {
      position: relative;
      z-index: 1;
      height: 100%;
      display: grid;
      place-items: center;
      padding-top: 38px;
    }
    .card {
      width: 420px;
      max-width: calc(100vw - 48px);
      padding: 28px 30px;
      border-radius: 18px;
      background: linear-gradient(145deg, rgba(16, 32, 56, 0.72), rgba(7, 15, 29, 0.62));
      border: 1px solid rgba(148, 210, 255, 0.2);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18), 0 24px 56px rgba(0, 0, 0, 0.5);
      text-align: center;
    }
    .logo {
      width: 52px; height: 52px; margin: 0 auto 16px;
      border-radius: 14px;
      display: grid; place-items: center;
      font-size: 19px; font-weight: 800; color: #ecfeff;
      background: linear-gradient(135deg, #0ea5e9, #06b6d4);
      box-shadow: 0 8px 28px rgba(14, 165, 233, 0.45), inset 0 1px 0 rgba(255,255,255,0.45);
    }
    h1 { margin: 0 0 6px; font-size: 17px; font-weight: 700; }
    .sub { margin: 0 0 22px; font-size: 12px; color: #8ea9c7; }
    .track {
      height: 4px; border-radius: 999px;
      background: rgba(148, 210, 255, 0.14);
      overflow: hidden;
    }
    .fill {
      width: 42%; height: 100%; border-radius: 999px;
      background: linear-gradient(90deg, #0ea5e9, #22d3ee, #14b8a6);
      box-shadow: 0 0 14px rgba(34, 211, 238, 0.7);
      animation: slide 1.4s ease-in-out infinite;
    }
    @keyframes slide {
      0% { transform: translateX(-110%); }
      100% { transform: translateX(260%); }
    }
    #err {
      display: none;
      margin-top: 16px;
      padding: 10px 12px;
      border-radius: 10px;
      font-size: 12px;
      color: #fecaca;
      background: rgba(127, 29, 29, 0.35);
      border: 1px solid rgba(248, 113, 113, 0.35);
      line-height: 1.5;
    }
  </style>
</head>
<body>
  <div class="bg"></div>
  <div class="bar" id="drag-bar">
    <div class="bar-left">
      <span class="badge">DH</span>
      <span>数字人工作台 · 语音与视频创作端</span>
    </div>
    <div class="bar-btns">
      <button class="bar-btn" type="button" onclick="window.__DH_DESKTOP__?.minimize()" aria-label="最小化">
        <svg width="11" height="11" viewBox="0 0 12 12"><path d="M2 6h8" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>
      </button>
      <button class="bar-btn close" type="button" onclick="window.__DH_DESKTOP__?.close()" aria-label="关闭">
        <svg width="11" height="11" viewBox="0 0 12 12"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>
      </button>
    </div>
  </div>
  <div class="stage">
    <div class="card">
      <div class="logo">DH</div>
      <h1>正在启动数字人工作台</h1>
      <p class="sub" id="status-text">正在初始化本地 API 与渲染引擎 (127.0.0.1:3001)…</p>
      <div class="track"><div class="fill"></div></div>
      <div id="err">本地服务启动超时，请检查程序目录下 runtime\logs\api.log（或 %LOCALAPPDATA%\DigitalHumanWorkbench\logs\api.log）后重试。</div>
    </div>
  </div>
  <script>
    const bar = document.getElementById('drag-bar');
    bar.addEventListener('mousedown', (e) => {
      if (e.button === 0 && !e.target.closest('button')) {
        window.__DH_DESKTOP__?.startDrag();
      }
    });
    bar.addEventListener('dblclick', (e) => {
      if (!e.target.closest('button')) {
        window.__DH_DESKTOP__?.toggleMaximize();
      }
    });
  </script>
</body>
</html>"#;

fn find_repo_root() -> PathBuf {
    if let Ok(exe_path) = env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            for candidate in [
                exe_dir.to_path_buf(),
                exe_dir.join(".."),
                exe_dir.join("../.."),
            ] {
                if candidate.join("apps/api/dist/index.js").exists() {
                    return candidate;
                }
            }
            return exe_dir.to_path_buf();
        }
    }
    env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn is_dir_writable(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".dh_write_probe");
    if fs::write(&probe, b"ok").is_ok() {
        let _ = fs::remove_file(&probe);
        true
    } else {
        false
    }
}

fn resolve_runtime_root(repo_root: &Path) -> PathBuf {
    if let Ok(custom) = env::var("RUNTIME_ROOT") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if is_dir_writable(&p) {
                return p;
            }
        }
    }
    let portable_runtime = repo_root.join("runtime");
    if is_dir_writable(&portable_runtime) {
        return portable_runtime;
    }
    let legacy = PathBuf::from(LEGACY_RUNTIME_ROOT);
    if legacy.exists() && is_dir_writable(&legacy) {
        return legacy;
    }
    if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
        let fallback = PathBuf::from(local_app_data)
            .join("DigitalHumanWorkbench")
            .join("runtime");
        if is_dir_writable(&fallback) {
            return fallback;
        }
    }
    env::temp_dir().join("DigitalHumanWorkbench")
}

fn resolve_node_exe(repo_root: &Path) -> PathBuf {
    let bundled = repo_root.join("runtime-node").join("node.exe");
    if bundled.exists() {
        return bundled;
    }
    PathBuf::from("node")
}

fn is_port_open(addr: SocketAddr) -> bool {
    TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok()
}

fn fetch_local_health_body(addr: SocketAddr) -> Option<String> {
    use std::io::Read;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(400)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(600)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let req = b"GET /health HTTP/1.1\r\nHost: 127.0.0.1:3001\r\nConnection: close\r\n\r\n";
    stream.write_all(req).ok()?;
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    Some(buf)
}

fn terminate_stale_workbench_api_on_port(port: u16, log_path: &Path) -> bool {
    let ps_cmd = format!(
        "$conns = Get-NetTCPConnection -LocalPort {port} -State Listen -ErrorAction SilentlyContinue; \
         foreach ($c in $conns) {{ \
           $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue; \
           if ($p -and $p.ProcessName -eq 'node' -and ($p.Path -like '*DigitalHumanWorkbench*' -or $p.Path -like '*runtime-node*')) {{ \
             Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; \
             Write-Output ('KILLED:' + $p.Id) \
           }} \
         }}"
    );
    if let Ok(output) = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &ps_cmd])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        let stdout = String::from_utf8_lossy(&output.stdout);
        if stdout.contains("KILLED:") {
            log_line(log_path, &format!("[launcher] terminated stale API process: {}", stdout.trim()));
            thread::sleep(Duration::from_millis(450));
            return true;
        }
    }
    false
}

fn log_line(log_path: &Path, msg: &str) {
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = writeln!(f, "{msg}");
    }
}

fn normalize_proxy_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("socks://") || lower.starts_with("socks5://") || lower.starts_with("socks4://") {
        return None;
    }
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return Some(trimmed.to_string());
    }
    Some(format!("http://{trimmed}"))
}

/// Detect active Windows system proxy from HKCU Internet Settings.
/// Returns (http_proxy, https_proxy) when ProxyEnable == 1.
fn detect_windows_system_proxy() -> Option<(Option<String>, Option<String>)> {
    let output = Command::new("reg")
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut enabled = false;
    let mut server_raw: Option<String> = None;

    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("ProxyEnable") {
            let parts: Vec<&str> = trimmed.split_whitespace().collect();
            if let Some(val) = parts.last() {
                enabled = *val == "0x1" || *val == "1";
            }
        } else if trimmed.starts_with("ProxyServer") {
            // Format: ProxyServer    REG_SZ    127.0.0.1:7890
            if let Some(pos) = trimmed.find("REG_SZ") {
                let val = trimmed[pos + "REG_SZ".len()..].trim();
                if !val.is_empty() {
                    server_raw = Some(val.to_string());
                }
            }
        }
    }

    if !enabled {
        return None;
    }
    let raw = server_raw?;
    if raw.contains('=') {
        let mut http_p: Option<String> = None;
        let mut https_p: Option<String> = None;
        for segment in raw.split(';') {
            let seg = segment.trim();
            if let Some((scheme, addr)) = seg.split_once('=') {
                match scheme.trim().to_ascii_lowercase().as_str() {
                    "http" => http_p = normalize_proxy_url(addr),
                    "https" => https_p = normalize_proxy_url(addr),
                    _ => {}
                }
            }
        }
        if https_p.is_none() {
            https_p = http_p.clone();
        }
        if http_p.is_none() && https_p.is_none() {
            return None;
        }
        Some((http_p, https_p))
    } else {
        let url = normalize_proxy_url(&raw)?;
        Some((Some(url.clone()), Some(url)))
    }
}

fn spawn_hidden_node(
    repo_root: &Path,
    runtime_root: &Path,
    script_rel: &str,
    log_path: &Path,
) -> Option<Child> {
    let script_path = repo_root.join(script_rel);
    if !script_path.exists() {
        return None;
    }
    let stdout_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
        .ok()?;
    let stderr_file = stdout_file.try_clone().ok()?;
    let node_exe = resolve_node_exe(repo_root);
    let mut cmd = Command::new(node_exe);
    cmd.arg(script_path)
        .current_dir(repo_root)
        .env("RUNTIME_ROOT", runtime_root)
        .env("NODE_USE_ENV_PROXY", "1")
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file))
        .creation_flags(CREATE_NO_WINDOW);

    // Ensure local loopback traffic never goes through proxy
    let existing_no_proxy = env::var("NO_PROXY")
        .or_else(|_| env::var("no_proxy"))
        .unwrap_or_default();
    let local_bypass = "127.0.0.1,localhost,::1";
    let no_proxy = if existing_no_proxy.trim().is_empty() {
        local_bypass.to_string()
    } else if existing_no_proxy.contains("127.0.0.1") {
        existing_no_proxy
    } else {
        format!("{local_bypass},{existing_no_proxy}")
    };
    cmd.env("NO_PROXY", &no_proxy);

    // Inherit explicit proxy env vars if already set; otherwise read Windows system proxy
    let has_env_proxy = env::var("HTTPS_PROXY")
        .or_else(|_| env::var("https_proxy"))
        .or_else(|_| env::var("HTTP_PROXY"))
        .or_else(|_| env::var("http_proxy"))
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    if !has_env_proxy {
        if let Some((http_p, https_p)) = detect_windows_system_proxy() {
            if let Some(ref p) = http_p {
                cmd.env("HTTP_PROXY", p);
            }
            if let Some(ref p) = https_p {
                cmd.env("HTTPS_PROXY", p);
            }
            log_line(
                log_path,
                &format!(
                    "[launcher] Using Windows system proxy: http={:?}, https={:?}",
                    http_p, https_p
                ),
            );
        }
    }

    let ffmpeg_dir = repo_root.join("runtime-ffmpeg");
    if ffmpeg_dir.is_dir() {
        let ffmpeg_exe = ffmpeg_dir.join("ffmpeg.exe");
        let ffprobe_exe = ffmpeg_dir.join("ffprobe.exe");
        if ffmpeg_exe.exists() {
            cmd.env("FFMPEG_PATH", &ffmpeg_exe);
        }
        if ffprobe_exe.exists() {
            cmd.env("FFPROBE_PATH", &ffprobe_exe);
        }
        let existing_path = env::var("PATH").unwrap_or_default();
        let new_path = if existing_path.is_empty() {
            ffmpeg_dir.to_string_lossy().into_owned()
        } else {
            format!("{};{}", ffmpeg_dir.to_string_lossy(), existing_path)
        };
        cmd.env("PATH", new_path);
    }

    cmd.spawn().ok()
}

fn cleanup_children(children: &mut Vec<Child>) {
    for child in children.iter_mut() {
        let pid = child.id();
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .status();
        let _ = child.kill();
        let _ = child.wait();
    }
    children.clear();
}

fn to_wide_null(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

fn open_external_url(url: &str) {
    let trimmed = url.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return;
    }
    // Reject control characters and whitespace to avoid shell/protocol confusion
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return;
    }
    let op = to_wide_null("open");
    let target = to_wide_null(trimmed);
    unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        );
    }
}

fn apply_win11_window_style(hwnd: isize) {
    unsafe {
        let hwnd = hwnd as HWND;
        let dark: i32 = 1;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
            &dark as *const _ as *const _,
            std::mem::size_of::<i32>() as u32,
        );

        let corner: i32 = DWMWCP_ROUND;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE as u32,
            &corner as *const _ as *const _,
            std::mem::size_of::<i32>() as u32,
        );

        // Glacial deep blue outer border (#1e4568 -> BGR 0x0068451E) matching glass-header stroke
        let border_color: u32 = 0x0068_451E;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR as u32,
            &border_color as *const _ as *const _,
            std::mem::size_of::<u32>() as u32,
        );
    }
}

/// Generate a crisp 64x64 glacial cyan rounded-square icon with "DH" monogram
/// so taskbar / Alt+Tab matches the `.brand-mark` badge in the UI.
fn build_brand_icon() -> Option<Icon> {
    const SIZE: usize = 64;
    let mut rgba = vec![0u8; SIZE * SIZE * 4];
    let radius = 15.0f32;
    let half = (SIZE as f32 - 1.0) / 2.0;

    for y in 0..SIZE {
        for x in 0..SIZE {
            let fx = x as f32;
            let fy = y as f32;
            let qx = (fx - half).abs() - (half - radius);
            let qy = (fy - half).abs() - (half - radius);
            let dist = (qx.max(0.0).hypot(qy.max(0.0))) + qx.max(qy).min(0.0) - radius;
            let alpha = (0.5 - dist).clamp(0.0, 1.0);
            if alpha <= 0.0 {
                continue;
            }

            let t = ((fx + fy) / (2.0 * SIZE as f32)).clamp(0.0, 1.0);
            let mut r = 14.0 + (6.0 - 14.0) * t;
            let mut g = 165.0 + (182.0 - 165.0) * t;
            let mut b = 233.0 + (212.0 - 233.0) * t;

            // Subtle top specular highlight
            if fy < 16.0 {
                let hi = (1.0 - fy / 16.0) * 0.22;
                r += (255.0 - r) * hi;
                g += (255.0 - g) * hi;
                b += (255.0 - b) * hi;
            }

            // Crisp geometric "DH" glyph in center
            let in_glyph = {
                // 'D' on left (x: 14..30, y: 20..44)
                let d_stem = (14..=18).contains(&x) && (20..=44).contains(&y);
                let d_top = (14..=25).contains(&x) && (20..=24).contains(&y);
                let d_bot = (14..=25).contains(&x) && (40..=44).contains(&y);
                let d_arc = {
                    let dx = fx - 24.0;
                    let dy = fy - 32.0;
                    let d = (dx * dx / (6.5 * 6.5) + dy * dy / (12.0 * 12.0)).sqrt();
                    dx >= 0.0 && (0.62..=1.02).contains(&d)
                };
                // 'H' on right (x: 34..50, y: 20..44)
                let h_left = (34..=38).contains(&x) && (20..=44).contains(&y);
                let h_right = (46..=50).contains(&x) && (20..=44).contains(&y);
                let h_bar = (34..=50).contains(&x) && (30..=34).contains(&y);
                d_stem || d_top || d_bot || d_arc || h_left || h_right || h_bar
            };

            if in_glyph {
                r = 236.0;
                g = 254.0;
                b = 255.0;
            }

            let idx = (y * SIZE + x) * 4;
            rgba[idx] = r.round().clamp(0.0, 255.0) as u8;
            rgba[idx + 1] = g.round().clamp(0.0, 255.0) as u8;
            rgba[idx + 2] = b.round().clamp(0.0, 255.0) as u8;
            rgba[idx + 3] = (alpha * 255.0).round() as u8;
        }
    }

    Icon::from_rgba(rgba, SIZE as u32, SIZE as u32).ok()
}

fn find_chrome_exe() -> Option<PathBuf> {
    let mut candidates = vec![
        PathBuf::from(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
        PathBuf::from(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
        PathBuf::from(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
        PathBuf::from(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
    ];
    if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
        candidates.push(
            PathBuf::from(local_app_data)
                .join("Google")
                .join("Chrome")
                .join("Application")
                .join("chrome.exe"),
        );
    }
    candidates.into_iter().find(|p| p.exists())
}

fn launch_fallback_browser(profile_dir: &Path, children: &mut Vec<Child>) {
    if let Some(browser_exe) = find_chrome_exe() {
        let mut app_cmd = Command::new(browser_exe);
        app_cmd
            .arg(format!("--app={APP_URL}"))
            .arg(format!("--user-data-dir={}", profile_dir.display()))
            .arg("--window-size=1440,920")
            .arg("--no-first-run")
            .arg("--no-default-browser-check");

        if let Ok(mut app_proc) = app_cmd.spawn() {
            let _ = app_proc.wait();
            cleanup_children(children);
            return;
        }
    }
    open_external_url(APP_URL);
}

fn main() {
    let repo_root = find_repo_root();
    let runtime_root = resolve_runtime_root(&repo_root);
    let logs_dir = runtime_root.join("logs");
    let webview_profile_dir = runtime_root.join("webview2-profile");
    let chrome_profile_dir = runtime_root.join("chrome-app-profile");
    let _ = fs::create_dir_all(&logs_dir);
    let _ = fs::create_dir_all(&webview_profile_dir);
    let launcher_log = logs_dir.join("launcher.log");
    log_line(&launcher_log, "--- launcher start ---");

    let api_addr: SocketAddr = "127.0.0.1:3001".parse().unwrap();
    let mut children: Vec<Child> = Vec::new();
    let mut api_already_running = is_port_open(api_addr);
    if api_already_running {
        // Guard against reusing an outdated or mismatched portable API process
        let is_current = fetch_local_health_body(api_addr)
            .map(|body| body.contains("\"version\":\"1.0.5\"") && body.contains("\"instanceId\""))
            .unwrap_or(false);
        if !is_current {
            log_line(
                &launcher_log,
                "[launcher] detected stale API instance on 127.0.0.1:3001, attempting clean replacement",
            );
            if terminate_stale_workbench_api_on_port(3001, &launcher_log) {
                api_already_running = is_port_open(api_addr);
            }
        }
    }
    log_line(
        &launcher_log,
        &format!(
            "repo_root={} runtime_root={} node={} api_already_running={api_already_running}",
            repo_root.display(),
            runtime_root.display(),
            resolve_node_exe(&repo_root).display()
        ),
    );

    if !api_already_running {
        if let Some(api_child) = spawn_hidden_node(
            &repo_root,
            &runtime_root,
            "apps/api/dist/index.js",
            &logs_dir.join("api.log"),
        ) {
            children.push(api_child);
        }
        if let Some(worker_child) = spawn_hidden_node(
            &repo_root,
            &runtime_root,
            "apps/render-worker/dist/index.js",
            &logs_dir.join("worker.log"),
        ) {
            children.push(worker_child);
        }
    }

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let mut window_builder = WindowBuilder::new()
        .with_title(WINDOW_TITLE)
        .with_decorations(false)
        .with_resizable(true)
        .with_inner_size(LogicalSize::new(1440.0, 920.0))
        .with_min_inner_size(LogicalSize::new(980.0, 640.0));

    if let Some(icon) = build_brand_icon() {
        window_builder = window_builder.with_window_icon(Some(icon));
    }

    let window = match window_builder.build(&event_loop) {
        Ok(w) => {
            log_line(&launcher_log, &format!("window created hwnd={}", w.hwnd()));
            w
        }
        Err(err) => {
            log_line(&launcher_log, &format!("window build failed: {err}"));
            launch_fallback_browser(&chrome_profile_dir, &mut children);
            return;
        }
    };

    apply_win11_window_style(window.hwnd());

    let mut web_context = WebContext::new(Some(webview_profile_dir));
    let ipc_proxy = event_loop.create_proxy();

    let mut webview_builder = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_background_color((4, 8, 18, 255))
        .with_initialization_script(INIT_SCRIPT)
        .with_devtools(true)
        .with_ipc_handler(move |req| {
            let body = req.body().trim();
            let ev = if body == "minimize" {
                Some(UserEvent::Minimize)
            } else if body == "toggle_maximize" {
                Some(UserEvent::ToggleMaximize)
            } else if body == "close" {
                Some(UserEvent::Close)
            } else if body == "start_drag" {
                Some(UserEvent::StartDrag)
            } else if body == "reload" {
                Some(UserEvent::Reload)
            } else if let Some(url) = body.strip_prefix("open_external:") {
                Some(UserEvent::OpenExternal(url.to_string()))
            } else {
                None
            };
            if let Some(ev) = ev {
                let _ = ipc_proxy.send_event(ev);
            }
        })
        .with_new_window_req_handler(|url, _features| {
            if url.starts_with(APP_URL) {
                wry::NewWindowResponse::Allow
            } else {
                open_external_url(&url);
                wry::NewWindowResponse::Deny
            }
        });

    webview_builder = if api_already_running {
        webview_builder.with_url(APP_URL)
    } else {
        webview_builder.with_html(LOADING_HTML)
    };

    let webview = match webview_builder.build(&window) {
        Ok(wv) => {
            log_line(&launcher_log, "webview2 created successfully");
            wv
        }
        Err(err) => {
            log_line(&launcher_log, &format!("webview2 build failed: {err}"));
            drop(window);
            launch_fallback_browser(&chrome_profile_dir, &mut children);
            return;
        }
    };

    if !api_already_running {
        let ready_proxy = proxy.clone();
        thread::spawn(move || {
            let start = Instant::now();
            while start.elapsed() < Duration::from_secs(25) {
                if is_port_open(api_addr) {
                    let _ = ready_proxy.send_event(UserEvent::ApiReady);
                    return;
                }
                thread::sleep(Duration::from_millis(200));
            }
            let _ = ready_proxy.send_event(UserEvent::ApiTimeout);
        });
    }

    let mut last_maximized = window.is_maximized();

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::NewEvents(StartCause::Init) => {}
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                log_line(&launcher_log, "CloseRequested");
                cleanup_children(&mut children);
                *control_flow = ControlFlow::Exit;
            }
            Event::WindowEvent {
                event: WindowEvent::Resized(_) | WindowEvent::Moved(_),
                ..
            } => {
                let maximized = window.is_maximized();
                if maximized != last_maximized {
                    last_maximized = maximized;
                    let js = format!(
                        "if(window.__DH_DESKTOP__){{window.__DH_DESKTOP__.isMaximized={0};document.documentElement.dataset.windowMaximized='{1}';window.dispatchEvent(new CustomEvent('dh-window-state',{{detail:{{isMaximized:{0}}}}}));}}",
                        if maximized { "true" } else { "false" },
                        if maximized { "1" } else { "0" }
                    );
                    let _ = webview.evaluate_script(&js);
                }
            }
            Event::UserEvent(user_event) => match user_event {
                UserEvent::Minimize => window.set_minimized(true),
                UserEvent::ToggleMaximize => window.set_maximized(!window.is_maximized()),
                UserEvent::Close => {
                    log_line(&launcher_log, "IPC close");
                    cleanup_children(&mut children);
                    *control_flow = ControlFlow::Exit;
                }
                UserEvent::StartDrag => {
                    let _ = window.drag_window();
                }
                UserEvent::Reload => {
                    let _ = webview.load_url(APP_URL);
                }
                UserEvent::OpenExternal(url) => open_external_url(&url),
                UserEvent::ApiReady => {
                    let _ = webview.load_url(APP_URL);
                }
                UserEvent::ApiTimeout => {
                    let _ = webview.evaluate_script(
                        "const el = document.getElementById('err'); if (el) el.style.display = 'block';",
                    );
                }
            },
            _ => {}
        }
    });
}
