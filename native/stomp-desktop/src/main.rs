use std::env;
use std::fs;
use std::path::PathBuf;
use std::process;

use stomp_desktop::css::Color;
#[cfg(feature = "gui")]
use stomp_desktop::layout::hit_test;
use stomp_desktop::paint::{build_display_list, write_png, AssetCache, Canvas};
use stomp_desktop::tabs::{discover_default_web_root, TabManager};

/// Zero native desktop chrome: the entire window is 100% pure rendered web viewport.
const CHROME_HEIGHT: f32 = 0.0;

fn render_web_viewport(
    tabs: &mut TabManager,
    assets: &mut AssetCache,
    width: u32,
    height: u32,
) -> Canvas {
    let wf = width as f32;
    let hf = (height as f32 - CHROME_HEIGHT).max(64.0);

    if (tabs.viewport_width - wf).abs() > 0.5 || (tabs.viewport_height - hf).abs() > 0.5 {
        tabs.relayout_active(wf, hf);
    }

    let mut canvas = Canvas::new(width, height, Color::WHITE);
    let tab = tabs.active_tab();
    assets.set_base_url(Some(tab.base_url.clone()));
    if let Some(ref layout) = tab.layout {
        let dl = build_display_list(layout, 0.0, -tab.scroll_y);
        canvas.paint_display_list_with_assets(&dl, &tab.dom, assets);
    }
    canvas
}

#[derive(Debug)]
struct CliOptions {
    headless_screenshot: Option<String>,
    width: u32,
    height: u32,
    web_root: Option<PathBuf>,
    html_file: Option<String>,
    url: Option<String>,
}

fn parse_cli_args() -> CliOptions {
    let mut opts = CliOptions {
        headless_screenshot: None,
        width: 1280,
        height: 800,
        web_root: None,
        html_file: None,
        url: None,
    };

    let args: Vec<String> = env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--headless-screenshot" => {
                if let Some(val) = args.get(i + 1) {
                    opts.headless_screenshot = Some(val.clone());
                    i += 2;
                    continue;
                }
            }
            "--width" => {
                if let Some(val) = args.get(i + 1).and_then(|s| s.parse::<u32>().ok()) {
                    opts.width = val.clamp(320, 4096);
                    i += 2;
                    continue;
                }
            }
            "--height" => {
                if let Some(val) = args.get(i + 1).and_then(|s| s.parse::<u32>().ok()) {
                    opts.height = val.clamp(240, 4096);
                    i += 2;
                    continue;
                }
            }
            "--web-root" => {
                if let Some(val) = args.get(i + 1) {
                    opts.web_root = Some(PathBuf::from(val));
                    i += 2;
                    continue;
                }
            }
            "--html" => {
                if let Some(val) = args.get(i + 1) {
                    opts.html_file = Some(val.clone());
                    i += 2;
                    continue;
                }
            }
            "--url" => {
                if let Some(val) = args.get(i + 1) {
                    opts.url = Some(val.clone());
                    i += 2;
                    continue;
                }
            }
            "--help" | "-h" => {
                println!(
                    "Usage: stomp-desktop [--web-root DIR] [--headless-screenshot PATH.png] [--width W] [--height H] [--html FILE] [--url URL]"
                );
                process::exit(0);
            }
            _ => {}
        }
        i += 1;
    }

    opts
}

fn build_initial_session(opts: &CliOptions) -> (TabManager, AssetCache) {
    let web_root = opts.web_root.clone().or_else(discover_default_web_root);
    let assets = AssetCache::new(web_root.clone());
    let mut mgr = TabManager::with_web_root(opts.width as f32, opts.height as f32, web_root);

    if let Some(ref html_path) = opts.html_file {
        match fs::read_to_string(html_path) {
            Ok(html) => {
                let file_url = format!("file://{}", html_path);
                mgr.load_html(&file_url, &html);
            }
            Err(err) => {
                eprintln!("Failed to load HTML file {}: {}", html_path, err);
                process::exit(1);
            }
        }
    } else if let Some(ref url) = opts.url {
        mgr.navigate(url);
    }

    (mgr, assets)
}

#[cfg(feature = "gui")]
enum WebClickAction {
    Back,
    Home,
    Recents,
    FocusInput(stomp_desktop::dom::NodeId),
    SubmitForm(stomp_desktop::dom::NodeId),
    Navigate(String),
}

#[cfg(feature = "gui")]
fn hit_test_viewport(tabs: &TabManager, x: f32, y: f32) -> Option<stomp_desktop::dom::NodeId> {
    let tab = tabs.active_tab();
    let layout = tab.layout.as_ref()?;
    // Try fixed viewport coordinates first (for bottom Android navbar), then scrolled coordinates.
    hit_test(layout, x, y).or_else(|| hit_test(layout, x, y + tab.scroll_y))
}

#[cfg(feature = "gui")]
fn resolve_web_click(tabs: &TabManager, x: f32, y: f32) -> Option<WebClickAction> {
    let tab = tabs.active_tab();
    let hit = hit_test_viewport(tabs, x, y);
    let mut cur = hit;
    while let Some(node_id) = cur {
        if let Some(el) = tab.dom.element(node_id) {
            if let Some(id) = el.id.as_deref() {
                match id {
                    "back" | "toolBack" => return Some(WebClickAction::Back),
                    "home" => return Some(WebClickAction::Home),
                    "recents" => return Some(WebClickAction::Recents),
                    _ => {}
                }
            }
            if el.tag == "input" {
                return Some(WebClickAction::FocusInput(node_id));
            }
            if el.tag == "button" {
                let is_submit = el
                    .attr("type")
                    .map(|t| t.eq_ignore_ascii_case("submit"))
                    .unwrap_or(true);
                if is_submit {
                    if let Some(form_id) = tab.dom.find_ancestor_tag(node_id, "form") {
                        return Some(WebClickAction::SubmitForm(form_id));
                    }
                }
            }
            if el.tag == "a" {
                if let Some(href) = el.attr("href") {
                    if !href.is_empty() && href != "#" {
                        return Some(WebClickAction::Navigate(href.to_string()));
                    }
                }
            }
        }
        cur = tab.dom.get(node_id).parent;
    }
    None
}

#[cfg(feature = "gui")]
mod gui {
    use std::num::NonZeroU32;
    use std::rc::Rc;

    use softbuffer::{Context, Surface};
    use winit::application::ApplicationHandler;
    use winit::dpi::LogicalSize;
    use winit::event::{ElementState, MouseButton, MouseScrollDelta, WindowEvent};
    use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop};
    use winit::keyboard::{Key, ModifiersState, NamedKey};
    use winit::window::{Window, WindowId};

    use super::{hit_test_viewport, render_web_viewport, resolve_web_click, WebClickAction};
    use stomp_desktop::paint::AssetCache;
    use stomp_desktop::tabs::TabManager;

    struct WebViewportApp {
        tabs: TabManager,
        assets: AssetCache,
        width: u32,
        height: u32,
        cursor_pos: (f32, f32),
        modifiers: ModifiersState,
        window: Option<Rc<Window>>,
        surface: Option<Surface<Rc<Window>, Rc<Window>>>,
    }

    impl WebViewportApp {
        fn new(tabs: TabManager, assets: AssetCache, width: u32, height: u32) -> Self {
            Self {
                tabs,
                assets,
                width,
                height,
                cursor_pos: (0.0, 0.0),
                modifiers: ModifiersState::empty(),
                window: None,
                surface: None,
            }
        }

        fn request_redraw(&self) {
            if let Some(ref w) = self.window {
                w.request_redraw();
            }
        }
    }

    impl ApplicationHandler for WebViewportApp {
        fn resumed(&mut self, event_loop: &ActiveEventLoop) {
            if self.window.is_some() {
                return;
            }
            let title = self.tabs.active_tab().title.clone();
            let attrs = Window::default_attributes()
                .with_title(title)
                .with_transparent(false)
                .with_inner_size(LogicalSize::new(self.width as f64, self.height as f64));
            let window = Rc::new(
                event_loop
                    .create_window(attrs)
                    .expect("failed to create native window"),
            );
            let context =
                Context::new(window.clone()).expect("failed to create softbuffer context");
            let surface = Surface::new(&context, window.clone())
                .expect("failed to create softbuffer surface");

            let size = window.inner_size();
            self.width = size.width.max(320);
            self.height = size.height.max(240);
            self.window = Some(window);
            self.surface = Some(surface);
            self.request_redraw();
        }

        fn window_event(
            &mut self,
            event_loop: &ActiveEventLoop,
            _window_id: WindowId,
            event: WindowEvent,
        ) {
            match event {
                WindowEvent::CloseRequested => event_loop.exit(),
                WindowEvent::Resized(new_size) => {
                    self.width = new_size.width.max(320);
                    self.height = new_size.height.max(240);
                    self.request_redraw();
                }
                WindowEvent::ModifiersChanged(mods) => {
                    self.modifiers = mods.state();
                }
                WindowEvent::CursorMoved { position, .. } => {
                    self.cursor_pos = (position.x as f32, position.y as f32);
                    let hit = hit_test_viewport(&self.tabs, self.cursor_pos.0, self.cursor_pos.1);
                    if self.tabs.set_hover(hit) {
                        self.request_redraw();
                    }
                }
                WindowEvent::MouseInput {
                    state: ElementState::Pressed,
                    button: MouseButton::Left,
                    ..
                } => {
                    let (x, y) = self.cursor_pos;
                    if let Some(action) = resolve_web_click(&self.tabs, x, y) {
                        match action {
                            WebClickAction::Back => {
                                self.tabs.back();
                            }
                            WebClickAction::Home => {
                                self.tabs.navigate("stomp://home");
                            }
                            WebClickAction::Recents => {
                                if self.tabs.active_tab().url == "stomp://recents" {
                                    self.tabs.back();
                                } else {
                                    self.tabs.navigate("stomp://recents");
                                }
                            }
                            WebClickAction::FocusInput(input_id) => {
                                self.tabs.focus_input(Some(input_id));
                            }
                            WebClickAction::SubmitForm(form_id) => {
                                self.tabs.submit_form_node(form_id);
                            }
                            WebClickAction::Navigate(href) => {
                                self.tabs.navigate_relative(&href);
                            }
                        }
                        if let Some(ref w) = self.window {
                            w.set_title(&self.tabs.active_tab().title);
                        }
                        self.request_redraw();
                    } else if self.tabs.focus_input(None) {
                        self.request_redraw();
                    }
                }
                WindowEvent::MouseWheel { delta, .. } => {
                    let dy = match delta {
                        MouseScrollDelta::LineDelta(_, y) => -y * 36.0,
                        MouseScrollDelta::PixelDelta(pos) => -(pos.y as f32),
                    };
                    self.tabs.scroll(dy);
                    self.request_redraw();
                }
                WindowEvent::KeyboardInput { event, .. }
                    if event.state == ElementState::Pressed =>
                {
                    let ctrl = self.modifiers.control_key() || self.modifiers.super_key();
                    let alt = self.modifiers.alt_key();

                    if ctrl {
                        if let Key::Character(c) = &event.logical_key {
                            if c.eq_ignore_ascii_case("r") {
                                self.tabs.reload();
                                self.request_redraw();
                                return;
                            }
                        }
                    }

                    if alt {
                        if self.tabs.active_tab().focused_input.is_some() && !ctrl && !alt {
                        match &event.logical_key {
                            Key::Named(NamedKey::Enter) => {
                                if self.tabs.submit_focused_form().is_some() {
                                    if let Some(ref w) = self.window {
                                        w.set_title(&self.tabs.active_tab().title);
                                    }
                                    self.request_redraw();
                                }
                                return;
                            }
                            Key::Named(NamedKey::Backspace) => {
                                if self.tabs.handle_input_backspace() {
                                    self.request_redraw();
                                }
                                return;
                            }
                            Key::Named(NamedKey::Escape) => {
                                if self.tabs.focus_input(None) {
                                    self.request_redraw();
                                }
                                return;
                            }
                            Key::Named(NamedKey::Space) => {
                                if self.tabs.handle_input_char(' ') {
                                    self.request_redraw();
                                }
                                return;
                            }
                            Key::Character(text) => {
                                let mut changed = false;
                                for ch in text.chars() {
                                    if !ch.is_control() && self.tabs.handle_input_char(ch) {
                                        changed = true;
                                    }
                                }
                                if changed {
                                    self.request_redraw();
                                }
                                return;
                            }
                            _ => {}
                        }
                    }

                    match event.logical_key {
                            Key::Named(NamedKey::ArrowLeft) => {
                                if self.tabs.back() {
                                    self.request_redraw();
                                }
                                return;
                            }
                            Key::Named(NamedKey::ArrowRight) => {
                                if self.tabs.forward() {
                                    self.request_redraw();
                                }
                                return;
                            }
                            _ => {}
                        }
                    }

                    if self.tabs.active_tab().focused_input.is_some() && !ctrl && !alt {
                        match &event.logical_key {
                            Key::Named(NamedKey::Enter) => {
                                if self.tabs.submit_focused_form().is_some() {
                                    if let Some(ref w) = self.window {
                                        w.set_title(&self.tabs.active_tab().title);
                                    }
                                    self.request_redraw();
                                }
                                return;
                            }
                            Key::Named(NamedKey::Backspace) => {
                                if self.tabs.handle_input_backspace() {
                                    self.request_redraw();
                                }
                                return;
                            }
                            Key::Named(NamedKey::Escape) => {
                                if self.tabs.focus_input(None) {
                                    self.request_redraw();
                                }
                                return;
                            }
                            Key::Named(NamedKey::Space) => {
                                if self.tabs.handle_input_char(' ') {
                                    self.request_redraw();
                                }
                                return;
                            }
                            Key::Character(text) => {
                                let mut changed = false;
                                for ch in text.chars() {
                                    if !ch.is_control() && self.tabs.handle_input_char(ch) {
                                        changed = true;
                                    }
                                }
                                if changed {
                                    self.request_redraw();
                                }
                                return;
                            }
                            _ => {}
                        }
                    }

                    match event.logical_key {
                        Key::Named(NamedKey::ArrowDown) => {
                            self.tabs.scroll(48.0);
                            self.request_redraw();
                        }
                        Key::Named(NamedKey::ArrowUp) => {
                            self.tabs.scroll(-48.0);
                            self.request_redraw();
                        }
                        Key::Named(NamedKey::PageDown) => {
                            self.tabs.scroll(240.0);
                            self.request_redraw();
                        }
                        Key::Named(NamedKey::PageUp) => {
                            self.tabs.scroll(-240.0);
                            self.request_redraw();
                        }
                        Key::Named(NamedKey::F5) => {
                            self.tabs.reload();
                            self.request_redraw();
                        }
                        _ => {}
                    }
                }
                WindowEvent::RedrawRequested => {
                    let canvas = render_web_viewport(
                        &mut self.tabs,
                        &mut self.assets,
                        self.width,
                        self.height,
                    );
                    if let Some(ref mut surface) = self.surface {
                        if let (Some(w), Some(h)) =
                            (NonZeroU32::new(self.width), NonZeroU32::new(self.height))
                        {
                            let _ = surface.resize(w, h);
                            if let Ok(mut buffer) = surface.buffer_mut() {
                                canvas.write_argb_u32(&mut buffer);
                                let _ = buffer.present();
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }

    pub fn run_window(tabs: TabManager, assets: AssetCache, width: u32, height: u32) {
        let event_loop = EventLoop::new().expect("failed to create event loop");
        event_loop.set_control_flow(ControlFlow::Wait);
        let mut app = WebViewportApp::new(tabs, assets, width, height);
        event_loop.run_app(&mut app).expect("event loop error");
    }
}

fn main() {
    let opts = parse_cli_args();
    let (mut tabs, mut assets) = build_initial_session(&opts);

    if let Some(ref out_path) = opts.headless_screenshot {
        let canvas = render_web_viewport(&mut tabs, &mut assets, opts.width, opts.height);
        if let Err(err) = write_png(out_path, &canvas) {
            eprintln!("Failed to write PNG screenshot to {}: {}", out_path, err);
            process::exit(1);
        }
        println!(
            "Rendered {}x{} pure web viewport (title={}, url={}, web_root={:?}) -> {}",
            opts.width,
            opts.height,
            tabs.active_tab().title,
            tabs.active_tab().url,
            tabs.web_root,
            out_path
        );
        return;
    }

    #[cfg(feature = "gui")]
    {
        gui::run_window(tabs, assets, opts.width, opts.height);
    }

    #[cfg(not(feature = "gui"))]
    {
        eprintln!(
            "Built without the `gui` feature. Pass --headless-screenshot <path.png> to render headlessly."
        );
        process::exit(1);
    }
}
