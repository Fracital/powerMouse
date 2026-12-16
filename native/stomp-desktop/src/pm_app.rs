use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use crate::net::fetch_text;
use crate::settings::{parse_json, StompDesktopSettings};

pub const STOMP_VERSION: &str = "4.2.0";
const MAX_HOME_COMMITS: usize = 4;
const COMMITS_CACHE_TTL: Duration = Duration::from_secs(60);
const GITHUB_REPO_URL: &str = "https://github.com/Fracital/powerMouse";
const GITHUB_COMMITS_API: &str =
    "https://api.github.com/repos/Fracital/powerMouse/commits?per_page=15";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitInfo {
    pub full_sha: String,
    pub short_sha: String,
    pub author: String,
    pub relative_time: String,
    pub message: String,
    pub url: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenPanel {
    None,
    Bookmarks,
    Settings,
    ProxySettings,
    Shields,
    Customize,
}

pub struct PmUiState {
    pub settings: StompDesktopSettings,
    pub settings_path: Option<PathBuf>,
    pub open_panel: OpenPanel,
    pub started_at: Instant,
    pub last_uptime_str: String,
    pub commits_cache: Vec<CommitInfo>,
    pub commits_loaded_at: Option<Instant>,
    pub commits_error: Option<String>,
    pub blocked_count: usize,
}

impl Default for PmUiState {
    fn default() -> Self {
        Self::new()
    }
}

impl PmUiState {
    pub fn new() -> Self {
        Self::with_settings(StompDesktopSettings::load())
    }

    pub fn with_settings(settings: StompDesktopSettings) -> Self {
        Self {
            settings,
            settings_path: None,
            open_panel: OpenPanel::None,
            started_at: Instant::now(),
            last_uptime_str: "up 0m".to_string(),
            commits_cache: Vec::new(),
            commits_loaded_at: None,
            commits_error: None,
            blocked_count: 0,
        }
    }

    pub fn save_settings(&self) -> Result<(), String> {
        if let Some(ref path) = self.settings_path {
            self.settings.save_to_path(path)
        } else {
            self.settings.save()
        }
    }

    pub fn uptime_string(&self) -> String {
        format_uptime(self.started_at.elapsed().as_secs())
    }

    pub fn status_line(&self) -> String {
        let shields = if self.settings.shields_enabled {
            "ON"
        } else {
            "OFF"
        };
        format!(
            "STomp {} | {} | {} | {} | {} | Shields {}",
            STOMP_VERSION,
            self.uptime_string(),
            self.settings.render_engine,
            self.settings.codec,
            self.settings.transport,
            shields
        )
    }

    pub fn check_uptime_changed(&mut self) -> bool {
        let cur = self.uptime_string();
        if cur != self.last_uptime_str {
            self.last_uptime_str = cur;
            true
        } else {
            false
        }
    }

    pub fn ensure_commits_loaded(&mut self, web_root: Option<&Path>) -> &[CommitInfo] {
        if let Some(loaded_at) = self.commits_loaded_at {
            if loaded_at.elapsed() < COMMITS_CACHE_TTL && !self.commits_cache.is_empty() {
                return &self.commits_cache;
            }
        }

        if let Some(commits) = load_commits_from_git(web_root) {
            if !commits.is_empty() {
                self.commits_cache = commits;
                self.commits_loaded_at = Some(Instant::now());
                self.commits_error = None;
                return &self.commits_cache;
            }
        }

        match load_commits_from_github() {
            Ok(commits) if !commits.is_empty() => {
                self.commits_cache = commits;
                self.commits_loaded_at = Some(Instant::now());
                self.commits_error = None;
            }
            Ok(_) => {
                self.commits_loaded_at = Some(Instant::now());
                self.commits_error = Some("No commits available.".to_string());
            }
            Err(err) => {
                self.commits_loaded_at = Some(Instant::now());
                self.commits_error = Some(err);
            }
        }
        &self.commits_cache
    }

    /// Hydrates `demo/public/index.html` with live commits, live uptime/status,
    /// active theme, quick links, and any open PowerMouse interactive panel.
    pub fn hydrate_home_html(
        &mut self,
        raw_html: &str,
        web_root: Option<&Path>,
        current_url: &str,
        current_title: &str,
    ) -> String {
        self.ensure_commits_loaded(web_root);
        let status = self.status_line();
        let uptime = self.uptime_string();
        self.last_uptime_str = uptime.clone();

        let mut html = raw_html.to_string();

        // Apply active theme attribute to <html>.
        html = apply_theme_attr(&html, &self.settings.theme);

        // Populate #logMsg with live status + uptime.
        html = replace_tag_inner_by_id(&html, "p", "logMsg", &escape_html(&status));

        // Populate #uptime and #version in .lbottom.
        html = replace_tag_inner_by_id(&html, "span", "uptime", &escape_html(&uptime));
        html = replace_tag_inner_by_id(
            &html,
            "span",
            "version",
            &format!("| STomp {}", STOMP_VERSION),
        );

        // Link commits repo and Fork button to GitHub.
        html = html.replace(
            r##"<a id="commitsRepo" href="#">"##,
            &format!(r#"<a id="commitsRepo" href="{}">"#, GITHUB_REPO_URL),
        );

        // Populate #button-container with quick links.
        let quick_links_html = build_quick_links_html();
        html = replace_tag_inner_by_id(&html, "div", "button-container", &quick_links_html);

        // Populate #commitList and #commitsNote.
        let commits_html = build_commits_list_html(&self.commits_cache);
        html = replace_tag_inner_by_id(&html, "ol", "commitList", &commits_html);
        let commits_note = if !self.commits_cache.is_empty() {
            String::new()
        } else if let Some(ref err) = self.commits_error {
            format!("Unable to load commits ({})", escape_html(err))
        } else {
            "No commits yet".to_string()
        };
        html = replace_tag_inner_by_id(&html, "p", "commitsNote", &commits_note);

        // Add data-pm-action attributes to the dock buttons on home.
        html = add_action_to_id(&html, "bookmarksTab", "pm:bookmarks");
        html = add_action_to_id(&html, "extensionsTab", "pm:shields");
        html = add_action_to_id(&html, "customizeTab", "pm:customize");
        html = add_action_to_id(&html, "settingsTab", "pm:settings");

        // Inject home layout fixes, theme extensions, and interactive overlay styles into <head>.
        let extra_css = format!(
            "<style id=\"pm-desktop-theme-css\">{}\n{}\n{}</style>",
            home_layout_css(),
            extra_theme_css(&self.settings.theme),
            overlay_panel_css(&self.settings.theme),
        );
        html = insert_before_closing_head(&html, &extra_css);

        // Render active interactive panel (Bookmarks / Settings / ProxySettings / Shields / Customize).
        let panel_html = self.render_open_panel_html(current_url, current_title);
        if !panel_html.is_empty() {
            // Avoid duplicate IDs with static hidden placeholders in demo/public/index.html
            // so DOM queries (#bookmarks, #proxySettings, #shieldsPage, #menuProxy, etc.)
            // resolve to the active visible overlay panel.
            for dup_id in [
                "bookmarks",
                "bookmarksList",
                "bookmarksClose",
                "proxySettings",
                "menuProxy",
                "shieldsPage",
                "shieldsPageTitle",
                "adblock",
            ] {
                let from = format!(r#"id="{}""#, dup_id);
                let to = format!(r#"id="{}-static""#, dup_id);
                html = html.replace(&from, &to);
            }
            html = insert_before_closing_body(&html, &panel_html);
        }

        html
    }

    /// Injects the compact PowerMouse Browser Toolbar (tabs strip + nav + omnibox + controls)
    /// and any open overlay panel into a navigated web page.
    #[allow(clippy::too_many_arguments)]
    pub fn inject_browser_chrome(
        &self,
        raw_html: &str,
        tabs: &[(usize, String, String)],
        active_idx: usize,
        current_url: &str,
        current_title: &str,
        can_back: bool,
        can_forward: bool,
    ) -> String {
        let chrome_css = format!(
            "<style id=\"pm-browser-chrome-css\">{}\n{}</style>",
            browser_chrome_css(&self.settings.theme),
            overlay_panel_css(&self.settings.theme),
        );
        let toolbar_html = self.render_browser_toolbar_html(
            tabs,
            active_idx,
            current_url,
            can_back,
            can_forward,
        );
        let panel_html = self.render_open_panel_html(current_url, current_title);

        let mut html = insert_before_closing_head(raw_html, &chrome_css);
        let injected = format!("{}{}", toolbar_html, panel_html);
        html = insert_after_opening_body(&html, &injected);
        html
    }

    fn render_browser_toolbar_html(
        &self,
        tabs: &[(usize, String, String)],
        active_idx: usize,
        current_url: &str,
        can_back: bool,
        can_forward: bool,
    ) -> String {
        let mut tabs_html = String::new();
        for (idx, title, url) in tabs {
            let active_cls = if *idx == active_idx {
                "pm-tab pm-tab-active"
            } else {
                "pm-tab"
            };
            let display_title = if title.trim().is_empty() {
                url.as_str()
            } else {
                title.as_str()
            };
            let short = truncate_str(display_title, 22);
            tabs_html.push_str(&format!(
                r#"<div class="{cls}"><button type="button" class="pm-tab-btn" data-pm-action="pm:switch-tab:{idx}">{title}</button><button type="button" class="pm-tab-close" data-pm-action="pm:close-tab:{idx}" title="Close tab">x</button></div>"#,
                cls = active_cls,
                idx = idx,
                title = escape_html(&short),
            ));
        }

        let back_cls = if can_back {
            "pm-nav-btn"
        } else {
            "pm-nav-btn pm-btn-disabled"
        };
        let fwd_cls = if can_forward {
            "pm-nav-btn"
        } else {
            "pm-nav-btn pm-btn-disabled"
        };
        let star_cls = if self.settings.is_bookmarked(current_url) {
            "pm-nav-btn pm-star-active"
        } else {
            "pm-nav-btn"
        };
        let shields_cls = if self.settings.shields_enabled {
            "pm-pill pm-pill-on"
        } else {
            "pm-pill pm-pill-off"
        };
        let shields_label = if self.settings.shields_enabled {
            "Shields ON"
        } else {
            "Shields OFF"
        };
        let uptime = self.uptime_string();

        format!(
            r#"<div id="pm-browser-chrome" class="pm-browser-chrome">
  <div class="pm-tabbar">
    <div class="pm-tabs">{tabs}</div>
    <button type="button" id="pm-new-tab" class="pm-new-tab" data-pm-action="pm:new-tab" title="New tab">+</button>
    <span id="pm-uptime-badge" class="pm-uptime-badge">{uptime}</span>
  </div>
  <div class="pm-navbar-top">
    <button type="button" class="{back_cls}" data-pm-action="pm:back" title="Back">&lt;</button>
    <button type="button" class="{fwd_cls}" data-pm-action="pm:forward" title="Forward">&gt;</button>
    <button type="button" class="pm-nav-btn" data-pm-action="pm:reload" title="Reload">R</button>
    <button type="button" class="pm-nav-btn" data-pm-action="pm:home" title="Home">Home</button>
    <form id="pm-omnibox-form" class="pm-omnibox-form" autocomplete="off">
      <input id="pm-omnibox" name="url" class="pm-omnibox-input" type="text" value="{url}" placeholder="Search or enter a web address" />
      <button type="submit" class="pm-go-btn">Go</button>
    </form>
    <button type="button" class="{star_cls}" data-pm-action="pm:toggle-bookmark" title="Bookmark">*</button>
    <button type="button" class="pm-nav-btn" data-pm-action="pm:bookmarks" title="Bookmarks">BM</button>
    <button type="button" class="{shields_cls}" data-pm-action="pm:toggle-shields" title="Toggle Shields">{shields_label}</button>
    <button type="button" class="pm-nav-btn" data-pm-action="pm:settings" title="Settings">Cfg</button>
  </div>
</div>"#,
            tabs = tabs_html,
            uptime = escape_html(&uptime),
            back_cls = back_cls,
            fwd_cls = fwd_cls,
            url = escape_html(current_url),
            star_cls = star_cls,
            shields_cls = shields_cls,
            shields_label = shields_label,
        )
    }

    pub fn render_open_panel_html(&self, current_url: &str, _current_title: &str) -> String {
        match self.open_panel {
            OpenPanel::None => String::new(),
            OpenPanel::Bookmarks => self.render_bookmarks_panel(current_url),
            OpenPanel::Settings => self.render_settings_panel(false),
            OpenPanel::ProxySettings => self.render_settings_panel(true),
            OpenPanel::Shields => self.render_shields_panel(),
            OpenPanel::Customize => self.render_customize_panel(),
        }
    }

    fn render_bookmarks_panel(&self, current_url: &str) -> String {
        let is_saved = self.settings.is_bookmarked(current_url);
        let add_label = if is_saved {
            "Remove current page"
        } else {
            "+ Add current page"
        };

        let mut list_html = String::new();
        if self.settings.bookmarks.is_empty() {
            list_html.push_str(
                r#"<div class="pm-panel-empty">No bookmarks yet. Click "+ Add current page" or star any page.</div>"#,
            );
        } else {
            for bm in &self.settings.bookmarks {
                list_html.push_str(&format!(
                    r#"<div class="pm-bm-row">
  <button type="button" class="pm-bm-open" data-pm-action="pm:open-url:{url_attr}">
    <div class="pm-bm-title">{title}</div>
    <div class="pm-bm-url">{url}</div>
  </button>
  <button type="button" class="pm-bm-del" data-pm-action="pm:remove-bookmark:{url_attr}" title="Remove">x</button>
</div>"#,
                    url_attr = escape_html(&bm.url),
                    title = escape_html(&bm.title),
                    url = escape_html(&bm.url),
                ));
            }
        }

        format!(
            r#"<div id="pm-overlay-scrim" class="pm-overlay-scrim" data-pm-action="pm:close-panels"></div>
<aside id="bookmarks" class="pm-panel pm-panel-left">
  <div class="pm-panel-head">
    <span class="pm-panel-title">Bookmarks ({count})</span>
    <button type="button" id="bookmarksClose" class="pm-panel-close" data-pm-action="pm:close-panels">x</button>
  </div>
  <div class="pm-panel-actions">
    <button type="button" class="pm-action-btn pm-action-primary" data-pm-action="pm:toggle-bookmark">{add_label}</button>
  </div>
  <div id="bookmarksList" class="pm-panel-body">{list_html}</div>
</aside>"#,
            count = self.settings.bookmarks.len(),
            add_label = add_label,
            list_html = list_html,
        )
    }

    fn render_settings_panel(&self, show_proxy_submenu: bool) -> String {
        let s = &self.settings;
        let shields_checked = if s.shields_enabled { " checked" } else { "" };
        let proxy_btn_cls = if show_proxy_submenu {
            "pm-menu-item pm-menu-item-active"
        } else {
            "pm-menu-item"
        };

        let search_btns = render_option_group(
            "pm:set-search",
            &s.search_engine,
            &[
                ("duckduckgo", "DuckDuckGo"),
                ("google", "Google"),
                ("bing", "Bing"),
                ("brave", "Brave"),
            ],
        );
        let theme_btns = render_option_group(
            "pm:set-theme",
            &s.theme,
            &[
                ("default", "Default"),
                ("light", "Light"),
                ("midnight", "Midnight"),
                ("classic", "Classic"),
            ],
        );

        let submenu_html = if show_proxy_submenu {
            let codec_btns = render_option_group(
                "pm:set-codec",
                &s.codec,
                &[("xor", "xor"), ("plain", "plain"), ("aes", "aes")],
            );
            let transport_btns = render_option_group(
                "pm:set-transport",
                &s.transport,
                &[("epoxy", "epoxy"), ("libcurl", "libcurl")],
            );
            let carrier_btns = render_option_group(
                "pm:set-carrier",
                &s.carrier,
                &[("webtransport", "WebTransport"), ("websocket", "WebSocket")],
            );
            let engine_btns = render_option_group(
                "pm:set-engine",
                &s.render_engine,
                &[("worker", "Worker"), ("iframe", "Iframe")],
            );
            format!(
                r#"<div id="proxySettings" class="pm-panel pm-panel-submenu">
  <div class="pm-panel-head">
    <span class="pm-panel-title">Proxy Settings</span>
    <button type="button" class="pm-panel-close" data-pm-action="pm:settings">x</button>
  </div>
  <div class="pm-panel-body">
    <div class="pm-setting-group">
      <div class="pm-setting-label">Codec</div>
      <div class="pm-opt-row">{codec_btns}</div>
    </div>
    <div class="pm-setting-group">
      <div class="pm-setting-label">Transport</div>
      <div class="pm-opt-row">{transport_btns}</div>
    </div>
    <div class="pm-setting-group">
      <div class="pm-setting-label">Carrier</div>
      <div class="pm-opt-row">{carrier_btns}</div>
    </div>
    <div class="pm-setting-group">
      <div class="pm-setting-label">Render Engine</div>
      <div class="pm-opt-row">{engine_btns}</div>
    </div>
    <div class="pm-setting-group">
      <div class="pm-setting-label">Wisp Relay</div>
      <div class="pm-code-box">{wisp_url}</div>
    </div>
  </div>
</div>"#,
                codec_btns = codec_btns,
                transport_btns = transport_btns,
                carrier_btns = carrier_btns,
                engine_btns = engine_btns,
                wisp_url = escape_html(&s.wisp_url),
            )
        } else {
            String::new()
        };

        format!(
            r#"<div id="pm-overlay-scrim" class="pm-overlay-scrim" data-pm-action="pm:close-panels"></div>
{submenu_html}
<div id="settingsMenu" class="pm-panel pm-panel-right">
  <div class="pm-panel-head">
    <span class="pm-panel-title">STomp Settings</span>
    <button type="button" class="pm-panel-close" data-pm-action="pm:close-panels">x</button>
  </div>
  <div class="pm-panel-body">
    <button type="button" id="menuProxy" class="{proxy_btn_cls}" data-pm-action="pm:proxy-settings">Proxy Settings &gt;</button>
    <div class="pm-setting-row" data-pm-action="pm:toggle-shields">
      <span>Shields (Ad &amp; Tracker Blocker)</span>
      <input type="checkbox" id="pm-shields-check" data-pm-action="pm:toggle-shields"{shields_checked} />
    </div>
    <div class="pm-setting-group">
      <div class="pm-setting-label">Search Engine</div>
      <div class="pm-opt-row">{search_btns}</div>
    </div>
    <div class="pm-setting-group">
      <div class="pm-setting-label">Theme</div>
      <div class="pm-opt-row">{theme_btns}</div>
    </div>
    <div class="pm-panel-footer-row">
      <button type="button" class="pm-action-btn" data-pm-action="pm:bookmarks">Bookmarks</button>
      <button type="button" class="pm-action-btn" data-pm-action="pm:shields">Shields</button>
      <button type="button" class="pm-action-btn" data-pm-action="pm:customize">Themes</button>
    </div>
    <div class="pm-setting-meta">{status}</div>
  </div>
</div>"#,
            submenu_html = submenu_html,
            proxy_btn_cls = proxy_btn_cls,
            shields_checked = shields_checked,
            search_btns = search_btns,
            theme_btns = theme_btns,
            status = escape_html(&self.status_line()),
        )
    }

    fn render_shields_panel(&self) -> String {
        let on = self.settings.shields_enabled;
        let state_text = if on { "UP (Active)" } else { "DOWN (Disabled)" };
        let toggle_label = if on {
            "Turn Shields OFF"
        } else {
            "Turn Shields ON"
        };
        let checked = if on { " checked" } else { "" };

        format!(
            r#"<div id="pm-overlay-scrim" class="pm-overlay-scrim" data-pm-action="pm:close-panels"></div>
<div id="shieldsPage" class="pm-panel pm-panel-center">
  <div class="pm-panel-head">
    <span id="shieldsPageTitle" class="pm-panel-title">PowerMouse Shields</span>
    <button type="button" id="shieldsPageClose" class="pm-panel-close" data-pm-action="pm:close-panels">x</button>
  </div>
  <div class="pm-panel-body">
    <div class="pm-setting-row" data-pm-action="pm:toggle-shields">
      <span>Shields Status: {state_text}</span>
      <input type="checkbox" id="adblock" data-pm-action="pm:toggle-shields"{checked} />
    </div>
    <div class="pm-panel-actions">
      <button type="button" class="pm-action-btn pm-action-primary" data-pm-action="pm:toggle-shields">{toggle_label}</button>
    </div>
    <div class="pm-setting-group">
      <div class="pm-setting-label">Session Protection</div>
      <div class="pm-setting-meta">Blocked requests this session: {blocked}</div>
      <div class="pm-setting-meta">Ad and tracker domain blocking: {ad_state}</div>
      <div class="pm-setting-meta">Active transport: {transport} ({carrier})</div>
      <div class="pm-setting-meta">Active codec: {codec} | Engine: {engine}</div>
    </div>
  </div>
</div>"#,
            state_text = state_text,
            checked = checked,
            toggle_label = toggle_label,
            blocked = self.blocked_count,
            ad_state = if on { "Enabled" } else { "Disabled" },
            transport = escape_html(&self.settings.transport),
            carrier = escape_html(&self.settings.carrier),
            codec = escape_html(&self.settings.codec),
            engine = escape_html(&self.settings.render_engine),
        )
    }

    fn render_customize_panel(&self) -> String {
        let s = &self.settings;
        let theme_btns = render_option_group(
            "pm:set-theme",
            &s.theme,
            &[
                ("default", "Default (Dark)"),
                ("light", "Light"),
                ("midnight", "Midnight"),
                ("classic", "Classic"),
            ],
        );
        let search_btns = render_option_group(
            "pm:set-search",
            &s.search_engine,
            &[
                ("duckduckgo", "DuckDuckGo"),
                ("google", "Google"),
                ("bing", "Bing"),
                ("brave", "Brave"),
            ],
        );

        format!(
            r#"<div id="pm-overlay-scrim" class="pm-overlay-scrim" data-pm-action="pm:close-panels"></div>
<div id="shieldsPage" class="pm-panel pm-panel-center">
  <div class="pm-panel-head">
    <span id="shieldsPageTitle" class="pm-panel-title">Customize PowerMouse</span>
    <button type="button" id="shieldsPageClose" class="pm-panel-close" data-pm-action="pm:close-panels">x</button>
  </div>
  <div class="pm-panel-body">
    <div class="pm-setting-group">
      <div class="pm-setting-label">Appearance Theme</div>
      <div class="pm-opt-row">{theme_btns}</div>
    </div>
    <div class="pm-setting-group">
      <div class="pm-setting-label">Default Search Engine</div>
      <div class="pm-opt-row">{search_btns}</div>
    </div>
    <div class="pm-setting-meta">Settings are saved automatically to ~/.config/stomp/desktop-settings.json</div>
  </div>
</div>"#,
            theme_btns = theme_btns,
            search_btns = search_btns,
        )
    }
}

pub fn format_uptime(total_secs: u64) -> String {
    let hours = total_secs / 3600;
    let mins = (total_secs % 3600) / 60;
    if hours > 0 {
        format!("up {}h {}m", hours, mins)
    } else {
        format!("up {}m", mins)
    }
}

fn load_commits_from_git(web_root: Option<&Path>) -> Option<Vec<CommitInfo>> {
    let mut candidate_dirs = Vec::new();
    if let Some(root) = web_root {
        let repo_dir = root.join("../..");
        candidate_dirs.push(repo_dir);
    }
    candidate_dirs.push(Path::new(".").to_path_buf());

    for dir in candidate_dirs {
        let output = Command::new("git")
            .arg("-C")
            .arg(&dir)
            .args([
                "log",
                "-n",
                "15",
                "--pretty=format:%H%x1f%h%x1f%an%x1f%ar%x1f%s",
            ])
            .output();
        let Ok(out) = output else {
            continue;
        };
        if !out.status.success() {
            continue;
        }
        let stdout = String::from_utf8_lossy(&out.stdout);
        let mut commits = Vec::new();
        for line in stdout.lines() {
            let parts: Vec<&str> = line.split('\x1f').collect();
            if parts.len() < 5 {
                continue;
            }
            let full_sha = parts[0].trim().to_string();
            let short_sha = parts[1].trim().to_string();
            let author = parts[2].trim().to_string();
            let relative_time = parts[3].trim().to_string();
            let message = parts[4].trim().to_string();
            if full_sha.is_empty() {
                continue;
            }
            let url = format!("{}/commit/{}", GITHUB_REPO_URL, full_sha);
            commits.push(CommitInfo {
                full_sha,
                short_sha,
                author,
                relative_time,
                message,
                url,
            });
        }
        if !commits.is_empty() {
            return Some(commits);
        }
    }
    None
}

fn load_commits_from_github() -> Result<Vec<CommitInfo>, String> {
    let (_final_url, body) = fetch_text(GITHUB_COMMITS_API)?;
    let parsed = parse_json(&body).ok_or_else(|| "Invalid JSON from GitHub API".to_string())?;
    let arr = parsed
        .as_array()
        .ok_or_else(|| "Unexpected GitHub API response format".to_string())?;
    let mut commits = Vec::new();
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let full_sha = obj
            .get("sha")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if full_sha.is_empty() {
            continue;
        }
        let short_sha = full_sha.chars().take(7).collect::<String>();
        let html_url = obj
            .get("html_url")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("{}/commit/{}", GITHUB_REPO_URL, full_sha));
        let commit_obj = obj.get("commit").and_then(|v| v.as_object());
        let message = commit_obj
            .and_then(|c| c.get("message"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .lines()
            .next()
            .unwrap_or("")
            .trim()
            .to_string();
        let author_obj = commit_obj
            .and_then(|c| c.get("author"))
            .and_then(|v| v.as_object());
        let author = author_obj
            .and_then(|a| a.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string();
        let relative_time = author_obj
            .and_then(|a| a.get("date"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .chars()
            .take(10)
            .collect::<String>();
        commits.push(CommitInfo {
            full_sha,
            short_sha,
            author,
            relative_time,
            message,
            url: html_url,
        });
    }
    Ok(commits)
}

fn build_commits_list_html(commits: &[CommitInfo]) -> String {
    let mut out = String::new();
    for commit in commits.iter().take(MAX_HOME_COMMITS) {
        out.push_str(&format!(
            r#"<li data-sha="{sha}"><a class="commit" href="{url}"><div class="commitBody"><div class="commitMsg">{msg}</div><div class="commitMeta">{author}, {when}</div></div><code class="commitSha">{sha}</code></a></li>"#,
            sha = escape_html(&commit.short_sha),
            url = escape_html(&commit.url),
            msg = escape_html(&commit.message),
            author = escape_html(&commit.author),
            when = escape_html(&commit.relative_time),
        ));
    }
    out
}

fn build_quick_links_html() -> String {
    let links = [
        ("Reddit", "https://www.reddit.com/", "btn-org"),
        ("Google", "https://www.google.com/", "btn-grn"),
        ("YouTube", "https://www.youtube.com/", "btn-red"),
        ("Discord", "https://discord.com/login", "btn-blu"),
    ];
    let mut out = String::new();
    for (label, url, cls) in links {
        out.push_str(&format!(
            r#"<a class="btn {cls}" href="{url}">{label}</a>"#,
            cls = cls,
            url = url,
            label = label,
        ));
    }
    out
}

fn render_option_group(prefix: &str, active: &str, options: &[(&str, &str)]) -> String {
    let mut out = String::new();
    for (val, label) in options {
        let cls = if *val == active {
            "pm-opt pm-opt-active"
        } else {
            "pm-opt"
        };
        out.push_str(&format!(
            r#"<button type="button" class="{cls}" data-pm-action="{prefix}:{val}">{label}</button>"#,
            cls = cls,
            prefix = prefix,
            val = val,
            label = escape_html(label),
        ));
    }
    out
}

fn apply_theme_attr(html: &str, theme: &str) -> String {
    if theme == "default" {
        return html.to_string();
    }
    let attr = format!(r#"<html data-pm-theme="{}">"#, escape_html(theme));
    if let Some(pos) = html.find("<html>") {
        let mut out = String::with_capacity(html.len() + attr.len());
        out.push_str(&html[..pos]);
        out.push_str(&attr);
        out.push_str(&html[pos + 6..]);
        out
    } else {
        html.to_string()
    }
}

fn add_action_to_id(html: &str, id: &str, action: &str) -> String {
    let needle = format!(r#"id="{}""#, id);
    if let Some(pos) = html.find(&needle) {
        let replacement = format!(r#"id="{}" data-pm-action="{}""#, id, action);
        let mut out = String::with_capacity(html.len() + replacement.len());
        out.push_str(&html[..pos]);
        out.push_str(&replacement);
        out.push_str(&html[pos + needle.len()..]);
        out
    } else {
        html.to_string()
    }
}

fn replace_tag_inner_by_id(html: &str, tag: &str, id: &str, new_inner: &str) -> String {
    let id_needle = format!(r#"id="{}""#, id);
    let Some(id_pos) = html.find(&id_needle) else {
        return html.to_string();
    };
    let Some(open_end_rel) = html[id_pos..].find('>') else {
        return html.to_string();
    };
    let content_start = id_pos + open_end_rel + 1;
    let close_tag = format!("</{}>", tag);
    let Some(close_rel) = html[content_start..].find(&close_tag) else {
        return html.to_string();
    };
    let content_end = content_start + close_rel;

    let mut out = String::with_capacity(html.len() + new_inner.len());
    out.push_str(&html[..content_start]);
    out.push_str(new_inner);
    out.push_str(&html[content_end..]);
    out
}

fn insert_before_closing_head(html: &str, snippet: &str) -> String {
    let lower = html.to_ascii_lowercase();
    if let Some(pos) = lower.find("</head>") {
        let mut out = String::with_capacity(html.len() + snippet.len());
        out.push_str(&html[..pos]);
        out.push_str(snippet);
        out.push_str(&html[pos..]);
        out
    } else {
        format!("{}{}", snippet, html)
    }
}

fn insert_after_opening_body(html: &str, snippet: &str) -> String {
    let lower = html.to_ascii_lowercase();
    if let Some(body_pos) = lower.find("<body") {
        if let Some(gt_rel) = html[body_pos..].find('>') {
            let insert_at = body_pos + gt_rel + 1;
            let mut out = String::with_capacity(html.len() + snippet.len());
            out.push_str(&html[..insert_at]);
            out.push_str(snippet);
            out.push_str(&html[insert_at..]);
            return out;
        }
    }
    format!("{}{}", snippet, html)
}

fn insert_before_closing_body(html: &str, snippet: &str) -> String {
    let lower = html.to_ascii_lowercase();
    if let Some(pos) = lower.rfind("</body>") {
        let mut out = String::with_capacity(html.len() + snippet.len());
        out.push_str(&html[..pos]);
        out.push_str(snippet);
        out.push_str(&html[pos..]);
        out
    } else {
        format!("{}{}", html, snippet)
    }
}

pub fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

fn truncate_str(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max_chars.saturating_sub(2)).collect();
        out.push_str("..");
        out
    }
}

fn theme_palette(theme: &str) -> (&'static str, &'static str, &'static str, &'static str, &'static str) {
    // (panel_bg, panel_border, panel_text, muted_text, accent)
    match theme {
        "light" => ("#f7f8fa", "#cfd5de", "#1c222b", "#5c6675", "#2563eb"),
        "midnight" => ("#0d1324", "#2a3860", "#e6eefc", "#8ea0c6", "#60a5fa"),
        "classic" => ("#1c2330", "#64748b", "#f1f5f9", "#94a3b8", "#38bdf8"),
        _ => ("#111111", "#4a4a4a", "#ffffff", "#a3a3a3", "#2a9fd6"),
    }
}

fn home_layout_css() -> &'static str {
    r#"
.commits {
  overflow: hidden;
}
#commitList {
  overflow: hidden;
  flex: 1;
  min-height: 0;
}
.lbottom {
  display: flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
  padding: 10px 14px;
}
#version {
  position: static;
  left: auto;
  right: auto;
  text-align: left;
}
"#
}

fn extra_theme_css(theme: &str) -> String {
    match theme {
        "midnight" => r#"
:root[data-pm-theme="midnight"] {
  --pm-page: #080d1a;
  --pm-ntp: #0c1224;
  --pm-text: #e6eefc;
  --pm-border: #2a3860;
  --pm-hover: #16203d;
  --pm-raised: #111a33;
  --pm-accent: #60a5fa;
  --pm-accent-text: #60a5fa;
  --pm-status: #93c5fd;
  --pm-muted: #8ea0c6;
  --pm-frame: #0b1120;
  --pm-toolbar: #0b1120;
  --pm-navbar: #060a14;
}
"#
        .to_string(),
        "classic" => r#"
:root[data-pm-theme="classic"] {
  --pm-page: #18202c;
  --pm-ntp: #1e2838;
  --pm-text: #f1f5f9;
  --pm-border: #64748b;
  --pm-hover: #283548;
  --pm-raised: #233044;
  --pm-accent: #38bdf8;
  --pm-accent-text: #38bdf8;
  --pm-status: #7dd3fc;
  --pm-muted: #94a3b8;
  --pm-frame: #131a24;
  --pm-toolbar: #131a24;
  --pm-navbar: #0f151e;
}
"#
        .to_string(),
        _ => String::new(),
    }
}

fn browser_chrome_css(theme: &str) -> String {
    let (bg, border, text, muted, accent) = theme_palette(theme);
    format!(
        r#"
body {{
  padding-top: 78px !important;
}}
#pm-browser-chrome {{
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  z-index: 9999;
  background: {bg};
  color: {text};
  border-bottom: 1px solid {border};
  font-family: sans-serif;
  font-size: 13px;
}}
.pm-tabbar {{
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px 2px 8px;
  border-bottom: 1px solid {border};
}}
.pm-tabs {{
  display: flex;
  align-items: center;
  gap: 4px;
  flex-grow: 1;
}}
.pm-tab {{
  display: flex;
  align-items: center;
  background: transparent;
  border: 1px solid {border};
  border-radius: 4px;
  padding: 2px 6px;
  gap: 6px;
}}
.pm-tab-active {{
  background: {accent};
  border-color: {accent};
  color: #ffffff;
}}
.pm-tab-btn {{
  background: transparent;
  border: 0;
  color: inherit;
  padding: 2px 4px;
  font-size: 12px;
}}
.pm-tab-close {{
  background: transparent;
  border: 0;
  color: inherit;
  padding: 0 3px;
  font-size: 12px;
}}
.pm-new-tab {{
  background: transparent;
  border: 1px solid {border};
  border-radius: 4px;
  color: {text};
  padding: 2px 8px;
  font-size: 13px;
  font-weight: bold;
}}
.pm-uptime-badge {{
  color: {muted};
  font-size: 12px;
  padding: 2px 8px;
}}
.pm-navbar-top {{
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
}}
.pm-nav-btn {{
  background: transparent;
  border: 1px solid {border};
  border-radius: 4px;
  color: {text};
  padding: 4px 8px;
  font-size: 12px;
}}
.pm-btn-disabled {{
  color: {muted};
}}
.pm-star-active {{
  background: #e8ed58;
  color: #000000;
  border-color: #e8ed58;
}}
.pm-omnibox-form {{
  display: flex;
  align-items: center;
  flex-grow: 1;
  gap: 4px;
  margin: 0;
}}
.pm-omnibox-input {{
  flex-grow: 1;
  height: 28px;
  padding: 2px 8px;
  background: #ffffff;
  color: #111111;
  border: 1px solid {border};
  border-radius: 4px;
  font-size: 13px;
}}
.pm-go-btn {{
  background: {accent};
  color: #ffffff;
  border: 1px solid {accent};
  border-radius: 4px;
  padding: 4px 10px;
  font-size: 12px;
  font-weight: bold;
}}
.pm-pill {{
  border-radius: 4px;
  padding: 4px 8px;
  font-size: 12px;
  font-weight: bold;
  border: 1px solid {border};
}}
.pm-pill-on {{
  background: #1f7a3e;
  color: #ffffff;
  border-color: #2ea043;
}}
.pm-pill-off {{
  background: #552222;
  color: #ffcccc;
  border-color: #aa4444;
}}
"#,
        bg = bg,
        border = border,
        text = text,
        muted = muted,
        accent = accent,
    )
}

fn overlay_panel_css(theme: &str) -> String {
    let (bg, border, text, muted, accent) = theme_palette(theme);
    format!(
        r#"
.pm-overlay-scrim {{
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 10000;
  background: rgba(0, 0, 0, 0.45);
}}
.pm-panel {{
  position: fixed;
  z-index: 10010;
  background: {bg};
  color: {text};
  border: 1px solid {border};
  border-radius: 8px;
  padding: 14px;
  font-family: sans-serif;
  font-size: 13px;
}}
.pm-panel-left {{
  top: 84px;
  left: 14px;
  width: 340px;
}}
.pm-panel-right {{
  top: 84px;
  right: 14px;
  width: 340px;
}}
.pm-panel-submenu {{
  top: 84px;
  right: 368px;
  width: 320px;
}}
.pm-panel-center {{
  top: 96px;
  left: 240px;
  right: 240px;
}}
.pm-panel-head {{
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding-bottom: 10px;
  margin-bottom: 10px;
  border-bottom: 1px solid {border};
}}
.pm-panel-title {{
  font-size: 15px;
  font-weight: bold;
}}
.pm-panel-close {{
  background: transparent;
  color: {text};
  border: 1px solid {border};
  border-radius: 4px;
  padding: 2px 8px;
  font-size: 13px;
}}
.pm-panel-body {{
  display: flex;
  flex-direction: column;
  gap: 10px;
}}
.pm-panel-actions {{
  margin-bottom: 10px;
}}
.pm-panel-empty {{
  color: {muted};
  padding: 8px 0;
}}
.pm-menu-item {{
  display: block;
  width: 100%;
  text-align: left;
  background: transparent;
  color: {text};
  border: 1px solid {border};
  border-radius: 5px;
  padding: 8px 10px;
  font-size: 13px;
  font-weight: bold;
}}
.pm-menu-item-active {{
  background: {accent};
  color: #ffffff;
  border-color: {accent};
}}
.pm-setting-row {{
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 8px;
  border: 1px solid {border};
  border-radius: 5px;
}}
.pm-setting-group {{
  display: flex;
  flex-direction: column;
  gap: 6px;
}}
.pm-setting-label {{
  color: {muted};
  font-size: 12px;
  font-weight: bold;
}}
.pm-opt-row {{
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}}
.pm-opt {{
  background: transparent;
  color: {text};
  border: 1px solid {border};
  border-radius: 4px;
  padding: 5px 9px;
  font-size: 12px;
}}
.pm-opt-active {{
  background: {accent};
  color: #ffffff;
  border-color: {accent};
  font-weight: bold;
}}
.pm-action-btn {{
  background: transparent;
  color: {text};
  border: 1px solid {border};
  border-radius: 4px;
  padding: 6px 10px;
  font-size: 12px;
}}
.pm-action-primary {{
  background: {accent};
  color: #ffffff;
  border-color: {accent};
  font-weight: bold;
}}
.pm-panel-footer-row {{
  display: flex;
  gap: 6px;
  margin-top: 4px;
}}
.pm-setting-meta {{
  color: {muted};
  font-size: 12px;
}}
.pm-code-box {{
  background: rgba(128, 128, 128, 0.15);
  border: 1px solid {border};
  border-radius: 4px;
  padding: 6px 8px;
  font-size: 12px;
}}
.pm-bm-row {{
  display: flex;
  align-items: center;
  gap: 6px;
  border: 1px solid {border};
  border-radius: 5px;
  padding: 6px;
}}
.pm-bm-open {{
  flex-grow: 1;
  text-align: left;
  background: transparent;
  color: {text};
  border: 0;
  padding: 0;
}}
.pm-bm-title {{
  font-weight: bold;
  font-size: 13px;
}}
.pm-bm-url {{
  color: {muted};
  font-size: 11px;
}}
.pm-bm-del {{
  background: transparent;
  color: #ff6677;
  border: 1px solid {border};
  border-radius: 4px;
  padding: 2px 7px;
  font-size: 12px;
}}
"#,
        bg = bg,
        border = border,
        text = text,
        muted = muted,
        accent = accent,
    )
}
