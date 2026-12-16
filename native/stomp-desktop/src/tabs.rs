use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use crate::css::{
    parse_stylesheet, resolve_styles_with_state, InteractionState, Position, StyleMap, Stylesheet,
};
use crate::dom::{parse_html, DomTree, NodeData, NodeId};
use crate::layout::{layout_tree, LayoutBox};
use crate::net::{
    build_get_form_url, cleanup_cookie_jar, fetch_text_with_options, is_blocked_by_shields,
    is_http_url, normalize_user_url_with_engine, resolve_url, rewrite_css_urls,
};
use crate::pm_app::{OpenPanel, PmUiState};
use crate::settings::StompDesktopSettings;

static LIVE_TAB_MANAGERS: AtomicUsize = AtomicUsize::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TabId(pub usize);

pub struct Tab {
    pub id: TabId,
    pub url: String,
    pub base_url: String,
    pub title: String,
    pub raw_html: String,
    pub html: String,
    pub history: Vec<String>,
    pub history_index: usize,
    pub scroll_y: f32,
    pub shadow_scope: String,
    pub dom: DomTree,
    pub stylesheets: Vec<Stylesheet>,
    pub styles: StyleMap,
    pub layout: Option<LayoutBox>,
    pub hovered_node: Option<NodeId>,
    pub focused_input: Option<NodeId>,
}

impl Tab {
    pub fn can_go_back(&self) -> bool {
        self.history_index > 0
    }

    pub fn can_go_forward(&self) -> bool {
        self.history_index + 1 < self.history.len()
    }
}

/// Resolves the default `demo/public` web root relative to cwd, binary, or crate manifest.
pub fn discover_default_web_root() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = vec![
        PathBuf::from("demo/public"),
        PathBuf::from("../../demo/public"),
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../demo/public"),
    ];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("../../../../demo/public"));
            candidates.push(dir.join("../../demo/public"));
            candidates.push(dir.join("demo/public"));
        }
    }
    for cand in candidates {
        if cand.join("index.html").is_file() {
            return fs::canonicalize(&cand).ok().or(Some(cand));
        }
    }
    None
}

/// Manages browser tabs, navigation history, PowerMouse interactive UI state, and layout.
pub struct TabManager {
    pub tabs: Vec<Tab>,
    pub active_index: usize,
    next_id: usize,
    pub viewport_width: f32,
    pub viewport_height: f32,
    pub web_root: Option<PathBuf>,
    pub pm_ui: PmUiState,
}

impl Drop for TabManager {
    fn drop(&mut self) {
        if LIVE_TAB_MANAGERS.fetch_sub(1, Ordering::SeqCst) == 1 {
            cleanup_cookie_jar();
        }
    }
}

impl TabManager {
    pub fn new(viewport_width: f32, viewport_height: f32) -> Self {
        Self::with_web_root(viewport_width, viewport_height, discover_default_web_root())
    }

    pub fn with_web_root(
        viewport_width: f32,
        viewport_height: f32,
        web_root: Option<PathBuf>,
    ) -> Self {
        Self::with_settings(
            viewport_width,
            viewport_height,
            web_root,
            StompDesktopSettings::load(),
        )
    }

    pub fn with_settings(
        viewport_width: f32,
        viewport_height: f32,
        web_root: Option<PathBuf>,
        settings: StompDesktopSettings,
    ) -> Self {
        LIVE_TAB_MANAGERS.fetch_add(1, Ordering::SeqCst);
        let mut mgr = Self {
            tabs: Vec::new(),
            active_index: 0,
            next_id: 1,
            viewport_width,
            viewport_height,
            web_root,
            pm_ui: PmUiState::with_settings(settings),
        };
        mgr.new_tab(Some("stomp://home"));
        mgr
    }

    pub fn tab_count(&self) -> usize {
        self.tabs.len()
    }

    pub fn active_tab(&self) -> &Tab {
        &self.tabs[self.active_index]
    }

    pub fn active_tab_mut(&mut self) -> &mut Tab {
        &mut self.tabs[self.active_index]
    }

    pub fn active_title(&self) -> &str {
        &self.active_tab().title
    }

    pub fn new_tab(&mut self, url: Option<&str>) -> TabId {
        let id = TabId(self.next_id);
        self.next_id += 1;
        let target = url.unwrap_or("stomp://home").to_string();
        let scope = format!("viewport-{}", id.0);
        let tab = Tab {
            id,
            url: target.clone(),
            base_url: target.clone(),
            title: "powerMouse".to_string(),
            raw_html: String::new(),
            html: String::new(),
            history: vec![target.clone()],
            history_index: 0,
            scroll_y: 0.0,
            shadow_scope: scope,
            dom: DomTree::new(),
            stylesheets: Vec::new(),
            styles: StyleMap::new(),
            layout: None,
            hovered_node: None,
            focused_input: None,
        };
        self.tabs.push(tab);
        self.active_index = self.tabs.len() - 1;
        self.load_url_into_active(&target);
        id
    }

    pub fn close_tab(&mut self, index: usize) -> bool {
        if index >= self.tabs.len() {
            return false;
        }
        if self.tabs.len() == 1 {
            self.pm_ui.open_panel = OpenPanel::None;
            self.navigate("stomp://home");
            return true;
        }
        self.tabs.remove(index);
        if self.active_index >= self.tabs.len() {
            self.active_index = self.tabs.len() - 1;
        } else if index < self.active_index {
            self.active_index -= 1;
        }
        self.rehydrate_active_tab();
        true
    }

    pub fn switch_tab(&mut self, index: usize) -> bool {
        if index >= self.tabs.len() {
            return false;
        }
        self.active_index = index;
        let url = self.tabs[index].url.clone();
        if url == "stomp://recents" {
            self.load_url_into_active(&url);
        } else {
            self.rehydrate_active_tab();
        }
        true
    }

    pub fn navigate(&mut self, url: &str) {
        let trimmed = url.trim().to_string();
        if trimmed.is_empty() {
            return;
        }
        {
            let tab = self.active_tab_mut();
            if tab.history.get(tab.history_index).map(|s| s.as_str()) != Some(trimmed.as_str()) {
                tab.history.truncate(tab.history_index + 1);
                tab.history.push(trimmed.clone());
                tab.history_index = tab.history.len() - 1;
            }
            tab.url = trimmed.clone();
            tab.scroll_y = 0.0;
        }
        self.load_url_into_active(&trimmed);
    }

    pub fn navigate_relative(&mut self, href: &str) {
        let base = self.active_tab().base_url.clone();
        let target = if is_http_url(&base) {
            resolve_url(&base, href)
        } else {
            href.trim().to_string()
        };
        self.navigate(&target);
    }

    pub fn load_html(&mut self, url: &str, html: &str) {
        {
            let tab = self.active_tab_mut();
            tab.url = url.to_string();
            tab.base_url = url.to_string();
            tab.raw_html = html.to_string();
            tab.scroll_y = 0.0;
            tab.hovered_node = None;
            tab.focused_input = None;
            if tab.history.get(tab.history_index).map(|s| s.as_str()) != Some(url) {
                tab.history.truncate(tab.history_index + 1);
                tab.history.push(url.to_string());
                tab.history_index = tab.history.len() - 1;
            }
        }
        self.rehydrate_active_tab();
    }

    pub fn back(&mut self) -> bool {
        let target = {
            let tab = self.active_tab_mut();
            if !tab.can_go_back() {
                return false;
            }
            tab.history_index -= 1;
            tab.scroll_y = 0.0;
            let url = tab.history[tab.history_index].clone();
            tab.url = url.clone();
            url
        };
        self.load_url_into_active(&target);
        true
    }

    pub fn forward(&mut self) -> bool {
        let target = {
            let tab = self.active_tab_mut();
            if !tab.can_go_forward() {
                return false;
            }
            tab.history_index += 1;
            tab.scroll_y = 0.0;
            let url = tab.history[tab.history_index].clone();
            tab.url = url.clone();
            url
        };
        self.load_url_into_active(&target);
        true
    }

    pub fn reload(&mut self) {
        let url = self.active_tab().url.clone();
        self.load_url_into_active(&url);
    }

    pub fn relayout_active(&mut self, width: f32, height: f32) {
        self.viewport_width = width;
        self.viewport_height = height;
        let tab = &mut self.tabs[self.active_index];
        restyle_and_relayout_tab(tab, width, height);
    }

    pub fn set_hover(&mut self, node: Option<NodeId>) -> bool {
        let vw = self.viewport_width;
        let vh = self.viewport_height;
        let tab = self.active_tab_mut();
        if tab.hovered_node == node {
            return false;
        }
        tab.hovered_node = node;
        restyle_and_relayout_tab(tab, vw, vh);
        true
    }

    pub fn focus_input(&mut self, node: Option<NodeId>) -> bool {
        let vw = self.viewport_width;
        let vh = self.viewport_height;
        let tab = self.active_tab_mut();
        if tab.focused_input == node {
            return false;
        }
        tab.focused_input = node;
        restyle_and_relayout_tab(tab, vw, vh);
        true
    }

    pub fn handle_input_char(&mut self, ch: char) -> bool {
        let vw = self.viewport_width;
        let vh = self.viewport_height;
        let tab = self.active_tab_mut();
        let Some(input_id) = tab.focused_input else {
            return false;
        };
        let mut val = tab
            .dom
            .element(input_id)
            .and_then(|el| el.attr("value"))
            .unwrap_or("")
            .to_string();
        val.push(ch);
        tab.dom.set_element_attr(input_id, "value", val);
        restyle_and_relayout_tab(tab, vw, vh);
        true
    }

    pub fn handle_input_backspace(&mut self) -> bool {
        let vw = self.viewport_width;
        let vh = self.viewport_height;
        let tab = self.active_tab_mut();
        let Some(input_id) = tab.focused_input else {
            return false;
        };
        let mut val = tab
            .dom
            .element(input_id)
            .and_then(|el| el.attr("value"))
            .unwrap_or("")
            .to_string();
        if val.pop().is_none() {
            return false;
        }
        tab.dom.set_element_attr(input_id, "value", val);
        restyle_and_relayout_tab(tab, vw, vh);
        true
    }

    pub fn submit_focused_form(&mut self) -> Option<String> {
        let focused = self.active_tab().focused_input?;
        if let Some(form_id) = self.active_tab().dom.find_ancestor_tag(focused, "form") {
            return self.submit_form_with_action(form_id);
        }
        let val = self
            .active_tab()
            .dom
            .element(focused)
            .and_then(|el| el.attr("value"))
            .unwrap_or("")
            .trim()
            .to_string();
        if val.is_empty() {
            return None;
        }
        let target = normalize_user_url_with_engine(&val, &self.pm_ui.settings);
        if target.is_empty() {
            return None;
        }
        self.pm_ui.open_panel = OpenPanel::None;
        self.navigate(&target);
        Some(target)
    }

    pub fn submit_form_node(&mut self, form_node: NodeId) -> Option<String> {
        self.submit_form_with_action(form_node)
    }

    /// Submits a `<form>`: uses real GET query building for `<form action="...">`
    /// on websites, and falls back to omnibox URL/search normalization for `#mainForm` / `#pm-omnibox`.
    pub fn submit_form_with_action(&mut self, form_node: NodeId) -> Option<String> {
        let (is_omnibox_form, action, base_url, fields, first_input_val) = {
            let tab = self.active_tab();
            let form_el = tab.dom.element(form_node)?;
            let form_id = form_el.id.as_deref().unwrap_or("");
            let action = form_el.attr("action").unwrap_or("").trim().to_string();
            let has_pm_omnibox = form_id == "mainForm"
                || form_id == "pm-omnibox-form"
                || form_id == "omni"
                || (action.is_empty()
                    && !is_http_url(&tab.base_url));

            let mut fields: Vec<(String, String)> = Vec::new();
            let mut first_input_val = String::new();
            collect_form_fields(&tab.dom, form_node, &mut fields, &mut first_input_val);
            (
                has_pm_omnibox,
                action,
                tab.base_url.clone(),
                fields,
                first_input_val,
            )
        };

        let target = if is_omnibox_form {
            let raw = fields
                .iter()
                .find(|(k, _)| k == "url")
                .map(|(_, v)| v.as_str())
                .unwrap_or(first_input_val.as_str())
                .trim();
            if raw.is_empty() {
                return None;
            }
            normalize_user_url_with_engine(raw, &self.pm_ui.settings)
        } else {
            build_get_form_url(&base_url, &action, &fields)
        };

        if target.is_empty() {
            return None;
        }
        self.pm_ui.open_panel = OpenPanel::None;
        self.navigate(&target);
        Some(target)
    }

    /// Handles clicks on PowerMouse UI actions (`pm:*`) and raw `demo/public/index.html` element IDs.
    pub fn handle_ui_action(&mut self, action_id: &str) -> bool {
        let act = action_id.trim();
        if act.is_empty() {
            return false;
        }

        if let Some(rest) = act.strip_prefix("pm:switch-tab:") {
            if let Ok(idx) = rest.parse::<usize>() {
                self.pm_ui.open_panel = OpenPanel::None;
                return self.switch_tab(idx);
            }
            return false;
        }
        if let Some(rest) = act.strip_prefix("pm:close-tab:") {
            if let Ok(idx) = rest.parse::<usize>() {
                return self.close_tab(idx);
            }
            return false;
        }
        if let Some(val) = act.strip_prefix("pm:set-codec:") {
            if self.pm_ui.settings.set_codec(val) {
                let _ = self.pm_ui.save_settings();
                self.rehydrate_active_tab();
            }
            return true;
        }
        if let Some(val) = act.strip_prefix("pm:set-transport:") {
            if self.pm_ui.settings.set_transport(val) {
                let _ = self.pm_ui.save_settings();
                self.rehydrate_active_tab();
            }
            return true;
        }
        if let Some(val) = act.strip_prefix("pm:set-carrier:") {
            if self.pm_ui.settings.set_carrier(val) {
                let _ = self.pm_ui.save_settings();
                self.rehydrate_active_tab();
            }
            return true;
        }
        if let Some(val) = act.strip_prefix("pm:set-engine:") {
            if self.pm_ui.settings.set_render_engine(val) {
                let _ = self.pm_ui.save_settings();
                self.rehydrate_active_tab();
            }
            return true;
        }
        if let Some(val) = act.strip_prefix("pm:set-search:") {
            if self.pm_ui.settings.set_search_engine(val) {
                let _ = self.pm_ui.save_settings();
                self.rehydrate_active_tab();
            }
            return true;
        }
        if let Some(val) = act.strip_prefix("pm:set-theme:") {
            if self.pm_ui.settings.set_theme(val) {
                let _ = self.pm_ui.save_settings();
                self.rehydrate_active_tab();
            }
            return true;
        }
        if let Some(url) = act.strip_prefix("pm:open-url:") {
            self.pm_ui.open_panel = OpenPanel::None;
            self.navigate(url);
            return true;
        }
        if let Some(url) = act.strip_prefix("pm:remove-bookmark:") {
            if self.pm_ui.settings.remove_bookmark(url) {
                let _ = self.pm_ui.save_settings();
                self.rehydrate_active_tab();
            }
            return true;
        }

        match act {
            "pm:bookmarks" | "bookmarksTab" | "toolSaved" => {
                self.pm_ui.open_panel = if self.pm_ui.open_panel == OpenPanel::Bookmarks {
                    OpenPanel::None
                } else {
                    OpenPanel::Bookmarks
                };
                self.rehydrate_active_tab();
                true
            }
            "pm:settings" | "settingsTab" | "toolMenu" | "menuSettings" => {
                self.pm_ui.open_panel = match self.pm_ui.open_panel {
                    OpenPanel::Settings | OpenPanel::ProxySettings => OpenPanel::None,
                    _ => OpenPanel::Settings,
                };
                self.rehydrate_active_tab();
                true
            }
            "pm:proxy-settings" | "menuProxy" | "proxyConnectionBtn" => {
                self.pm_ui.open_panel = if self.pm_ui.open_panel == OpenPanel::ProxySettings {
                    OpenPanel::Settings
                } else {
                    OpenPanel::ProxySettings
                };
                self.rehydrate_active_tab();
                true
            }
            "pm:shields" | "extensionsTab" | "toolShields" | "menuExtensions"
            | "toolExtensions" => {
                self.pm_ui.open_panel = if self.pm_ui.open_panel == OpenPanel::Shields {
                    OpenPanel::None
                } else {
                    OpenPanel::Shields
                };
                self.rehydrate_active_tab();
                true
            }
            "pm:customize" | "customizeTab" => {
                self.pm_ui.open_panel = if self.pm_ui.open_panel == OpenPanel::Customize {
                    OpenPanel::None
                } else {
                    OpenPanel::Customize
                };
                self.rehydrate_active_tab();
                true
            }
            "pm:close-panels" | "bookmarksClose" | "shieldsPageClose" => {
                if self.pm_ui.open_panel != OpenPanel::None {
                    self.pm_ui.open_panel = OpenPanel::None;
                    self.rehydrate_active_tab();
                    true
                } else {
                    false
                }
            }
            "pm:back" | "back" | "toolBack" => {
                self.pm_ui.open_panel = OpenPanel::None;
                self.back()
            }
            "pm:forward" | "forward" | "toolForward" => {
                self.pm_ui.open_panel = OpenPanel::None;
                self.forward()
            }
            "pm:reload" | "toolReload" => {
                self.pm_ui.open_panel = OpenPanel::None;
                self.reload();
                true
            }
            "pm:home" | "home" => {
                self.pm_ui.open_panel = OpenPanel::None;
                self.navigate("stomp://home");
                true
            }
            "pm:recents" | "recents" => {
                self.pm_ui.open_panel = OpenPanel::None;
                if self.active_tab().url == "stomp://recents" {
                    self.back();
                } else {
                    self.navigate("stomp://recents");
                }
                true
            }
            "pm:new-tab" | "newTab" => {
                self.pm_ui.open_panel = OpenPanel::None;
                self.new_tab(Some("stomp://home"));
                true
            }
            "pm:toggle-bookmark" | "toolStar" => {
                let (title, url) = {
                    let tab = self.active_tab();
                    (tab.title.clone(), tab.url.clone())
                };
                self.pm_ui.settings.toggle_bookmark(&title, &url);
                let _ = self.pm_ui.save_settings();
                self.rehydrate_active_tab();
                true
            }
            "pm:toggle-shields" | "adblock" => {
                self.pm_ui.settings.shields_enabled = !self.pm_ui.settings.shields_enabled;
                let _ = self.pm_ui.save_settings();
                self.rehydrate_active_tab();
                true
            }
            "pm:toggle-worker-mode" | "workerMode" => {
                let next = if self.pm_ui.settings.render_engine == "worker" {
                    "iframe"
                } else {
                    "worker"
                };
                self.pm_ui.settings.set_render_engine(next);
                let _ = self.pm_ui.save_settings();
                self.rehydrate_active_tab();
                true
            }
            _ => false,
        }
    }

    /// Expands the ProxySettings submenu when hovering its trigger inside Settings.
    pub fn handle_hover_action(&mut self, element_id: Option<&str>) -> bool {
        let Some(id) = element_id else {
            return false;
        };
        if self.pm_ui.open_panel == OpenPanel::Settings
            && matches!(id, "menuProxy" | "pm-proxy-trigger" | "proxySettings")
        {
            self.pm_ui.open_panel = OpenPanel::ProxySettings;
            self.rehydrate_active_tab();
            return true;
        }
        false
    }

    /// Refreshes the uptime display if the formatted uptime string has changed.
    pub fn tick_uptime(&mut self) -> bool {
        if self.pm_ui.check_uptime_changed() {
            self.rehydrate_active_tab();
            true
        } else {
            false
        }
    }

    pub fn max_scroll_y(&self) -> f32 {
        let vh = self.viewport_height;
        let content_h = self
            .active_tab()
            .layout
            .as_ref()
            .map(compute_content_height)
            .unwrap_or(vh);
        (content_h - vh).max(0.0)
    }

    pub fn scroll(&mut self, delta_y: f32) {
        let max_scroll = self.max_scroll_y();
        let tab = self.active_tab_mut();
        tab.scroll_y = (tab.scroll_y + delta_y).clamp(0.0, max_scroll);
    }

    fn tab_summaries(&self) -> Vec<(usize, String, String)> {
        self.tabs
            .iter()
            .enumerate()
            .map(|(i, t)| (i, t.title.clone(), t.url.clone()))
            .collect()
    }

    fn rehydrate_active_tab(&mut self) {
        let active_idx = self.active_index;
        let tab_list = self.tab_summaries();
        let web_root = self.web_root.clone();
        let vw = self.viewport_width;
        let vh = self.viewport_height;
        let shields_enabled = self.pm_ui.settings.shields_enabled;

        let (url, title, raw_html, can_back, can_forward) = {
            let tab = &self.tabs[active_idx];
            (
                tab.url.clone(),
                tab.title.clone(),
                tab.raw_html.clone(),
                tab.can_go_back(),
                tab.can_go_forward(),
            )
        };

        let hydrated = if is_home_url(&url) {
            self.pm_ui
                .hydrate_home_html(&raw_html, web_root.as_deref(), &url, &title)
        } else {
            self.pm_ui.inject_browser_chrome(
                &raw_html,
                &tab_list,
                active_idx,
                &url,
                &title,
                can_back,
                can_forward,
            )
        };

        let tab = &mut self.tabs[active_idx];
        tab.html = hydrated;
        tab.hovered_node = None;
        tab.focused_input = None;
        let blocked = rebuild_tab_render_state(tab, web_root.as_deref(), vw, vh, shields_enabled);
        self.pm_ui.blocked_count += blocked;
    }

    fn load_url_into_active(&mut self, url: &str) {
        let active_idx = self.active_index;
        let tab_list = self.tab_summaries();
        let web_root = self.web_root.clone();
        let shields_enabled = self.pm_ui.settings.shields_enabled;

        if shields_enabled && is_http_url(url) && is_blocked_by_shields(url) {
            self.pm_ui.blocked_count += 1;
        }

        let (final_url, raw_html) = resolve_page_html(
            url,
            web_root.as_deref(),
            active_idx,
            &tab_list,
            shields_enabled,
        );

        {
            let tab = &mut self.tabs[active_idx];
            tab.url = final_url.clone();
            tab.base_url = final_url.clone();
            tab.raw_html = raw_html;
        }

        self.rehydrate_active_tab();

        let title = self.tabs[active_idx].title.clone();
        if is_http_url(&final_url) {
            self.pm_ui.settings.record_history(&title, &final_url);
            let _ = self.pm_ui.save_settings();
        }
    }
}

fn is_home_url(url: &str) -> bool {
    matches!(url, "stomp://home" | "/" | "about:blank" | "")
}

fn collect_form_fields(
    dom: &DomTree,
    node: NodeId,
    fields: &mut Vec<(String, String)>,
    first_input_val: &mut String,
) {
    if let NodeData::Element(ref el) = dom.get(node).data {
        if el.tag == "input" {
            let input_type = el.attr("type").unwrap_or("text").to_ascii_lowercase();
            let skip = matches!(
                input_type.as_str(),
                "submit" | "button" | "reset" | "image" | "file"
            );
            if !skip {
                let checked_ok = if matches!(input_type.as_str(), "checkbox" | "radio") {
                    el.attr("checked").is_some()
                } else {
                    true
                };
                if checked_ok {
                    let val = el.attr("value").unwrap_or("").to_string();
                    if first_input_val.is_empty() && !val.trim().is_empty() {
                        *first_input_val = val.clone();
                    }
                    if let Some(name) = el.attr("name").filter(|n| !n.is_empty()) {
                        fields.push((name.to_string(), val));
                    }
                }
            }
        } else if el.tag == "textarea" {
            let val = el
                .attr("value")
                .map(|s| s.to_string())
                .unwrap_or_else(|| dom.text_content(node));
            if first_input_val.is_empty() && !val.trim().is_empty() {
                *first_input_val = val.clone();
            }
            if let Some(name) = el.attr("name").filter(|n| !n.is_empty()) {
                fields.push((name.to_string(), val));
            }
        }
    }
    for &child in &dom.get(node).children {
        collect_form_fields(dom, child, fields, first_input_val);
    }
}

fn build_interaction_state(
    dom: &DomTree,
    hovered_node: Option<NodeId>,
    focused_input: Option<NodeId>,
) -> InteractionState {
    let mut hovered = HashSet::new();
    let mut cur = hovered_node;
    while let Some(id) = cur {
        hovered.insert(id);
        cur = dom.get(id).parent;
    }
    InteractionState {
        hovered,
        focused: focused_input,
    }
}

fn restyle_and_relayout_tab(tab: &mut Tab, viewport_width: f32, viewport_height: f32) {
    let state = build_interaction_state(&tab.dom, tab.hovered_node, tab.focused_input);
    let styles = resolve_styles_with_state(
        &tab.dom,
        &tab.stylesheets,
        Some(&tab.shadow_scope),
        viewport_width,
        viewport_height,
        &state,
    );
    let layout = layout_tree(&tab.dom, &styles, viewport_width, viewport_height);
    tab.styles = styles;
    tab.layout = Some(layout);
}

fn rebuild_tab_render_state(
    tab: &mut Tab,
    web_root: Option<&Path>,
    viewport_width: f32,
    viewport_height: f32,
    shields_enabled: bool,
) -> usize {
    let mut blocked_count = 0usize;
    let dom = parse_html(&tab.html);
    let title = dom.title().unwrap_or_else(|| tab.url.clone());

    if let Some(base_href) = dom.base_href() {
        tab.base_url = resolve_url(&tab.url, &base_href);
    } else {
        tab.base_url = tab.url.clone();
    }

    let mut sheets: Vec<Stylesheet> = Vec::new();
    // Load external <link rel="stylesheet" href="..."> files via HTTP(S) or local web_root.
    let remote_page = is_http_url(&tab.base_url);
    for href in dom.extract_stylesheet_links() {
        if remote_page || is_http_url(&href) {
            let resolved_href = resolve_url(&tab.base_url, &href);
            if shields_enabled && is_blocked_by_shields(&resolved_href) {
                blocked_count += 1;
                continue;
            }
            if let Ok((sheet_final_url, css_text)) =
                fetch_text_with_options(&resolved_href, shields_enabled)
            {
                let rewritten = rewrite_css_urls(&css_text, &sheet_final_url);
                sheets.push(parse_stylesheet(&rewritten, Some(tab.shadow_scope.clone())));
            }
        } else if let Some(root) = web_root {
            let trimmed = href.split('?').next().unwrap_or(&href);
            let rel = trimmed.trim_start_matches('/');
            let css_path = root.join(rel);
            if let Ok(css_text) = fs::read_to_string(&css_path) {
                sheets.push(parse_stylesheet(&css_text, Some(tab.shadow_scope.clone())));
            }
        }
    }

    for (scope, css_text) in dom.extract_styles() {
        let effective_scope = scope.or_else(|| Some(tab.shadow_scope.clone()));
        let rewritten = if remote_page {
            rewrite_css_urls(&css_text, &tab.base_url)
        } else {
            css_text
        };
        sheets.push(parse_stylesheet(&rewritten, effective_scope));
    }

    tab.title = title;
    tab.dom = dom;
    tab.stylesheets = sheets;
    restyle_and_relayout_tab(tab, viewport_width, viewport_height);
    blocked_count
}

fn resolve_page_html(
    url: &str,
    web_root: Option<&Path>,
    active_idx: usize,
    tabs: &[(usize, String, String)],
    shields_enabled: bool,
) -> (String, String) {
    if is_http_url(url) {
        return match fetch_text_with_options(url, shields_enabled) {
            Ok((final_url, html)) => (final_url, html),
            Err(err) => (url.to_string(), error_page_html(url, &err)),
        };
    }

    if let Some(path) = url.strip_prefix("file://") {
        let html = match fs::read_to_string(path) {
            Ok(content) => content,
            Err(err) => error_page_html(url, &format!("Failed to read {}: {}", path, err)),
        };
        return (url.to_string(), html);
    }

    let html = match url {
        "stomp://home" | "/" | "about:blank" | "" => {
            if let Some(root) = web_root {
                let index_path = root.join("index.html");
                if let Ok(html) = fs::read_to_string(&index_path) {
                    return (url.to_string(), html);
                }
            }
            fallback_home_html()
        }
        "stomp://recents" => recents_overview_html(tabs, active_idx),
        "stomp://engine" => engine_status_html(),
        "stomp://about" => about_page_html(),
        other => {
            if let Some(root) = web_root {
                let rel = other.trim_start_matches('/');
                let candidate = root.join(rel);
                if candidate.is_file() {
                    if let Ok(content) = fs::read_to_string(&candidate) {
                        return (url.to_string(), content);
                    }
                }
            }
            if other.ends_with(".html") || other.ends_with(".htm") {
                if let Ok(content) = fs::read_to_string(other) {
                    return (url.to_string(), content);
                }
            }
            error_page_html(
                other,
                "Built-in routes: stomp://home, stomp://recents, stomp://engine, stomp://about, http(s)://..., or file:///path/to/page.html",
            )
        }
    };
    (url.to_string(), html)
}

const ANDROID_NAVBAR_HTML: &str = r#"
<nav class="navbar" aria-label="Navigation">
  <button id="back" class="navbtn" title="Back" aria-label="Back">
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <path d="M30 10 L14 24 L30 38" fill="none" stroke="currentColor" stroke-width="4"/>
    </svg>
  </button>
  <button id="home" class="navbtn" title="Home" aria-label="Home">
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <path d="M8 24 L24 10 L40 24 M12 21 V38 H21 V29 H27 V38 H36 V21" fill="none" stroke="currentColor" stroke-width="4"/>
    </svg>
  </button>
  <button id="recents" class="navbtn" title="Tabs" aria-label="Tabs">
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <rect x="10" y="14" width="24" height="22" rx="2" fill="none" stroke="currentColor" stroke-width="4"/>
      <path d="M18 10 H38 V30" fill="none" stroke="currentColor" stroke-width="4"/>
    </svg>
  </button>
</nav>
"#;

const ANDROID_NAVBAR_CSS: &str = r#"
.navbar {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  height: 48px;
  z-index: 20;
  display: flex;
  justify-content: center;
  align-items: stretch;
  gap: 56px;
  background: #000;
}
.navbtn {
  width: 72px;
  padding: 0;
  margin: 0;
  border: 0;
  background: transparent;
  color: #ddd;
}
.navbtn svg {
  width: 28px;
  height: 28px;
  display: block;
  margin: auto;
}
"#;

fn fallback_home_html() -> String {
    format!(
        r#"<!DOCTYPE html>
<html>
<head>
  <title>powerMouse</title>
  <style>
    body {{ background: #000; color: #fff; margin: 0; padding: 16px 24px; }}
    .head {{ border: 1px solid #b6b6b6; border-radius: 5px; padding: 14px 20px; margin-bottom: 16px; }}
    .listing {{ border: 1px solid #b6b6b6; border-radius: 5px; padding: 24px; height: calc(100vh - 180px); }}
    {nav_css}
  </style>
</head>
<body>
  <div class="head"><h1>powerMouse</h1></div>
  <div class="listing">
    <form id="mainForm"><input name="url" type="text" placeholder="Search or enter a web address" /><button type="submit">Go</button></form>
    <div id="button-container"></div>
    <p id="logMsg">Starting...</p>
    <ol class="commitList" id="commitList"></ol>
    <p class="commitsNote" id="commitsNote"></p>
    <div class="lbottom">Uptime: <span id="uptime">...</span><span id="version"></span></div>
  </div>
  {nav_html}
</body>
</html>"#,
        nav_css = ANDROID_NAVBAR_CSS,
        nav_html = ANDROID_NAVBAR_HTML,
    )
}

fn recents_overview_html(tabs: &[(usize, String, String)], active_idx: usize) -> String {
    let mut cards = String::new();
    for (idx, title, url) in tabs {
        let badge = if *idx == active_idx { "ACTIVE" } else { "SESSION" };
        cards.push_str(&format!(
            r#"<a class="card" href="{url}" data-pm-action="pm:switch-tab:{idx}"><div class="card-top"><span class="card-title">{title}</span><span class="card-badge">{badge}</span></div><div class="card-url">{url}</div></a>"#,
            idx = idx,
            title = title,
            url = url,
            badge = badge,
        ));
    }
    format!(
        r#"<!DOCTYPE html>
<html>
<head>
  <title>Recents - powerMouse</title>
  <style>
    body {{ background: #120d1a; color: #fff; margin: 0; padding: 28px 36px 72px 36px; }}
    .wrap {{ max-width: 960px; margin: 0 auto; }}
    h1 {{ font-size: 24px; margin-bottom: 18px; }}
    .cards {{ display: flex; flex-direction: row; gap: 16px; }}
    .card {{ flex-grow: 1; display: block; background: #1c1528; border: 1px solid #4a3f66; border-radius: 10px; padding: 18px; color: #fff; }}
    .card-top {{ display: flex; justify-content: space-between; margin-bottom: 8px; }}
    .card-title {{ font-weight: bold; font-size: 16px; }}
    .card-badge {{ color: #9ad1f5; font-size: 13px; font-weight: bold; }}
    .card-url {{ color: #9a9a9a; font-size: 13px; }}
    {nav_css}
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Recent Pages ({count})</h1>
    <div class="cards">{cards}</div>
  </div>
  {nav_html}
</body>
</html>"#,
        count = tabs.len(),
        cards = cards,
        nav_css = ANDROID_NAVBAR_CSS,
        nav_html = ANDROID_NAVBAR_HTML,
    )
}

fn engine_status_html() -> String {
    format!(
        r#"<!DOCTYPE html>
<html>
<head>
  <title>Stomp Engine Status</title>
  <style>
    body {{ background: #000; color: #fff; margin: 0; padding: 28px 36px 72px 36px; }}
    .panel {{ max-width: 920px; margin: 0 auto; border: 1px solid #b6b6b6; border-radius: 5px; padding: 24px; }}
    .row {{ display: flex; justify-content: space-between; padding: 10px 0; border-bottom: 1px solid #2b2b2b; }}
    .k {{ color: #9a9a9a; font-weight: bold; }}
    .v {{ color: #7ed38a; font-weight: bold; }}
    {nav_css}
  </style>
</head>
<body>
  <div class="panel">
    <h1>Stomp Rendering Engine Diagnostics</h1>
    <div class="row"><div class="k">Shell Chrome</div><div class="v">0px (100% Web Viewport + Android Holo Navbar)</div></div>
    <div class="row"><div class="k">CSS Engine</div><div class="v">Custom Properties + var() + calc() + @media + Shadow Scoping</div></div>
    <div class="row"><div class="k">Layout Engine</div><div class="v">ConstraintSpace + Block/Flex/Absolute/Fixed Positioning</div></div>
    <div class="row"><div class="k">Rasterizer</div><div class="v">PNG Assets + Inline SVG + Linear Gradients + 8x16 Font</div></div>
  </div>
  {nav_html}
</body>
</html>"#,
        nav_css = ANDROID_NAVBAR_CSS,
        nav_html = ANDROID_NAVBAR_HTML,
    )
}

fn about_page_html() -> String {
    format!(
        r#"<!DOCTYPE html>
<html>
<head>
  <title>About powerMouse</title>
  <style>
    body {{ background: #000; color: #fff; margin: 0; padding: 28px 36px 72px 36px; }}
    .panel {{ max-width: 820px; margin: 0 auto; border: 1px solid #b6b6b6; border-radius: 5px; padding: 24px; }}
    p {{ color: #d0d0d0; line-height: 1.6; }}
    {nav_css}
  </style>
</head>
<body>
  <div class="panel">
    <h1>powerMouse Desktop</h1>
    <p>Renders the powerMouse web interface directly at full viewport with the early-Android Holo navigation bar in the DOM.</p>
  </div>
  {nav_html}
</body>
</html>"#,
        nav_css = ANDROID_NAVBAR_CSS,
        nav_html = ANDROID_NAVBAR_HTML,
    )
}

fn error_page_html(url: &str, message: &str) -> String {
    format!(
        r#"<!DOCTYPE html>
<html>
<head>
  <title>Navigation Notice</title>
  <style>
    body {{ background: #000; color: #fff; margin: 0; padding: 36px 36px 72px 36px; }}
    .box {{ max-width: 760px; margin: 0 auto; border: 1px solid #cc0000; border-radius: 5px; padding: 24px; }}
    h1 {{ color: #ff6677; margin-top: 0; }}
    p {{ color: #d0d0d0; }}
    {nav_css}
  </style>
</head>
<body>
  <div class="box">
    <h1>Cannot open {url}</h1>
    <p>{message}</p>
  </div>
  {nav_html}
</body>
</html>"#,
        url = url,
        message = message,
        nav_css = ANDROID_NAVBAR_CSS,
        nav_html = ANDROID_NAVBAR_HTML,
    )
}

fn compute_content_height(layout: &LayoutBox) -> f32 {
    if layout.style.position == Position::Fixed {
        return 0.0;
    }
    let mbox = layout.dimensions.margin_box();
    let mut max_bottom = (mbox.y + mbox.height).max(0.0);
    if layout.style.overflow_hidden {
        return max_bottom;
    }
    for child in &layout.children {
        max_bottom = max_bottom.max(compute_content_height(child));
    }
    max_bottom
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::net::{build_get_form_url, is_blocked_by_shields};
    use crate::pm_app::format_uptime;

    #[test]
    fn uptime_formatting_and_shields_blocking() {
        assert_eq!(format_uptime(0), "up 0m");
        assert_eq!(format_uptime(720), "up 12m");
        assert_eq!(format_uptime(2 * 3600 + 14 * 60), "up 2h 14m");

        assert!(is_blocked_by_shields("https://doubleclick.net/ad.js"));
        assert!(is_blocked_by_shields("https://ads.doubleclick.net/pixel"));
        assert!(!is_blocked_by_shields("https://example.com/index.html"));

        let built = build_get_form_url(
            "https://en.wikipedia.org/wiki/Main_Page",
            "/w/index.php",
            &[("search".to_string(), "Rust language".to_string())],
        );
        assert_eq!(
            built,
            "https://en.wikipedia.org/w/index.php?search=Rust+language"
        );
    }

    #[test]
    fn home_hydration_panels_hover_and_browser_chrome() {
        let web_root = discover_default_web_root();
        let tmp_settings = std::env::temp_dir().join(format!(
            "stomp-desktop-tabs-test-{}.json",
            std::process::id()
        ));
        let mut mgr = TabManager::with_settings(
            1280.0,
            800.0,
            web_root,
            StompDesktopSettings::default(),
        );
        mgr.pm_ui.settings_path = Some(tmp_settings.clone());

        // Home page hydrates live status and real commits.
        let log_node = mgr.active_tab().dom.query_selector("#logMsg").expect("#logMsg");
        let log_text = mgr.active_tab().dom.text_content(log_node);
        assert!(log_text.contains("STomp 4.2.0"), "log_text={}", log_text);
        assert!(log_text.contains("up 0m"), "log_text={}", log_text);
        assert!(log_text.contains("Shields ON"), "log_text={}", log_text);

        let commits = mgr.active_tab().dom.query_selector_all("#commitList li");
        assert!(!commits.is_empty(), "expected live commits in #commitList");

        // Open Settings, hover menuProxy to expand ProxySettings, toggle codec/transport/shields.
        assert!(mgr.handle_ui_action("settingsTab"));
        assert_eq!(mgr.pm_ui.open_panel, OpenPanel::Settings);
        assert!(mgr.active_tab().dom.query_selector("#settingsMenu").is_some());

        assert!(mgr.handle_hover_action(Some("menuProxy")));
        assert_eq!(mgr.pm_ui.open_panel, OpenPanel::ProxySettings);
        assert!(mgr.active_tab().dom.query_selector("#proxySettings").is_some());

        assert!(mgr.handle_ui_action("pm:set-codec:aes"));
        assert_eq!(mgr.pm_ui.settings.codec, "aes");
        assert!(mgr.handle_ui_action("pm:set-transport:libcurl"));
        assert_eq!(mgr.pm_ui.settings.transport, "libcurl");
        assert!(mgr.handle_ui_action("pm:toggle-shields"));
        assert!(!mgr.pm_ui.settings.shields_enabled);

        // Close panels and navigate to a non-home page to verify browser toolbar injection.
        assert!(mgr.handle_ui_action("pm:close-panels"));
        assert_eq!(mgr.pm_ui.open_panel, OpenPanel::None);

        mgr.load_html(
            "https://example.com/search",
            r#"<!doctype html><html><head><title>Example</title></head><body><form id="f" action="/results"><input name="q" value="hello world" /></form></body></html>"#,
        );
        assert_eq!(mgr.active_title(), "Example");
        assert!(mgr.active_tab().dom.query_selector("#pm-browser-chrome").is_some());
        assert!(mgr.active_tab().dom.query_selector("#pm-omnibox").is_some());
        assert!(mgr.active_tab().dom.query_selector("#pm-uptime-badge").is_some());

        // Test GET form submission query building on non-home page.
        let form_id = mgr.active_tab().dom.query_selector("#f").unwrap();
        let (action, base_url, fields) = {
            let tab = mgr.active_tab();
            let mut fields = Vec::new();
            let mut first = String::new();
            collect_form_fields(&tab.dom, form_id, &mut fields, &mut first);
            (
                tab.dom.element(form_id).unwrap().attr("action").unwrap().to_string(),
                tab.base_url.clone(),
                fields,
            )
        };
        assert_eq!(
            build_get_form_url(&base_url, &action, &fields),
            "https://example.com/results?q=hello+world"
        );
        let _ = fs::remove_file(&tmp_settings);
    }
}
