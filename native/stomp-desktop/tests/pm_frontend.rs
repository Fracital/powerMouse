use std::fs;
use std::process::Command;

use stomp_desktop::css::Display;
use stomp_desktop::pm_app::OpenPanel;
use stomp_desktop::settings::StompDesktopSettings;
use stomp_desktop::tabs::{discover_default_web_root, TabManager};

#[test]
fn home_loads_live_commits_and_uptime() {
    let web_root = discover_default_web_root().expect("demo/public should exist");
    let mgr = TabManager::with_web_root(1280.0, 800.0, Some(web_root));

    assert_eq!(mgr.active_tab().url, "stomp://home");
    assert_eq!(mgr.active_title(), "powerMouse");

    let dom = &mgr.active_tab().dom;

    // Live commits populated in #commitList.
    let commit_items = dom.query_selector_all("#commitList li");
    assert!(
        !commit_items.is_empty(),
        "expected live commits populated in #commitList"
    );
    let commit_links = dom.query_selector_all("#commitList a");
    assert!(
        !commit_links.is_empty(),
        "expected clickable commit links in #commitList"
    );
    let first_href = dom
        .element(commit_links[0])
        .and_then(|el| el.attr("href"))
        .unwrap_or("");
    assert!(
        first_href.starts_with("https://github.com/Fracital/powerMouse/commit/"),
        "expected GitHub commit URL, got {}",
        first_href
    );

    // Live uptime and status populated in #logMsg and #uptime.
    let log_msg = dom.find_by_id("logMsg").expect("expected #logMsg");
    let log_text = dom.text_content(log_msg);
    assert!(
        log_text.contains("STomp") && log_text.contains("up "),
        "expected live status and uptime in #logMsg, got: {}",
        log_text
    );

    let uptime_node = dom.find_by_id("uptime").expect("expected #uptime");
    let uptime_text = dom.text_content(uptime_node);
    assert!(
        uptime_text.starts_with("up "),
        "expected formatted uptime in #uptime, got: {}",
        uptime_text
    );
}

#[test]
fn settings_panel_toggles_persist_and_hover_expands_proxy_settings() {
    let web_root = discover_default_web_root().expect("demo/public should exist");
    let tmp_settings = std::env::temp_dir().join(format!(
        "stomp-pm-frontend-settings-{}.json",
        std::process::id()
    ));
    let _ = fs::remove_file(&tmp_settings);

    let mut mgr = TabManager::with_web_root(1280.0, 800.0, Some(web_root));
    mgr.pm_ui.settings = StompDesktopSettings::default();
    mgr.pm_ui.settings_path = Some(tmp_settings.clone());

    // Open Settings panel via raw index.html control ID.
    assert!(mgr.handle_ui_action("settingsTab"));
    assert_eq!(mgr.pm_ui.open_panel, OpenPanel::Settings);
    let settings_menu = mgr
        .active_tab()
        .dom
        .find_by_id("settingsMenu")
        .expect("expected #settingsMenu when settings open");
    assert_ne!(
        mgr.active_tab().styles[&settings_menu].display,
        Display::None,
        "#settingsMenu should be visible when open"
    );

    // Hovering the proxy trigger expands ProxySettings submenu smoothly without clicking.
    assert!(mgr.handle_hover_action(Some("menuProxy")));
    assert_eq!(mgr.pm_ui.open_panel, OpenPanel::ProxySettings);
    let proxy_panel = mgr
        .active_tab()
        .dom
        .find_by_id("proxySettings")
        .expect("expected #proxySettings when hovered");
    assert_ne!(
        mgr.active_tab().styles[&proxy_panel].display,
        Display::None,
        "#proxySettings should be visible after hover"
    );

    // Toggle codec, transport, search engine, shields, and theme.
    assert!(mgr.handle_ui_action("pm:set-codec:aes"));
    assert!(mgr.handle_ui_action("pm:set-transport:libcurl"));
    assert!(mgr.handle_ui_action("pm:set-search:brave"));
    let shields_before = mgr.pm_ui.settings.shields_enabled;
    assert!(mgr.handle_ui_action("pm:toggle-shields"));
    assert!(mgr.handle_ui_action("pm:set-theme:light"));

    // Verify settings persisted to disk cleanly.
    let reloaded = StompDesktopSettings::load_from_path(&tmp_settings);
    assert_eq!(reloaded.codec, "aes");
    assert_eq!(reloaded.transport, "libcurl");
    assert_eq!(reloaded.search_engine, "brave");
    assert_eq!(reloaded.shields_enabled, !shields_before);
    assert_eq!(reloaded.theme, "light");

    // Closing panels returns to OpenPanel::None.
    assert!(mgr.handle_ui_action("pm:close-panels"));
    assert_eq!(mgr.pm_ui.open_panel, OpenPanel::None);

    let _ = fs::remove_file(&tmp_settings);
}

#[test]
fn omnibox_navigation_shows_browser_toolbar_and_tabs() {
    let web_root = discover_default_web_root().expect("demo/public should exist");
    let tmp_settings = std::env::temp_dir().join(format!(
        "stomp-pm-frontend-nav-{}.json",
        std::process::id()
    ));
    let _ = fs::remove_file(&tmp_settings);

    let mut mgr = TabManager::with_web_root(1280.0, 800.0, Some(web_root));
    mgr.pm_ui.settings = StompDesktopSettings::default();
    mgr.pm_ui.settings_path = Some(tmp_settings.clone());

    // Type a destination into #mainForm input[name="url"] and submit via submit_form_with_action.
    let input_id = mgr
        .active_tab()
        .dom
        .query_selector("input[name=\"url\"]")
        .expect("expected homepage URL input");
    let form_id = mgr
        .active_tab()
        .dom
        .find_ancestor_tag(input_id, "form")
        .expect("expected parent #mainForm");

    assert!(mgr.focus_input(Some(input_id)));
    for ch in "stomp://engine".chars() {
        assert!(mgr.handle_input_char(ch));
    }
    let navigated = mgr
        .submit_form_with_action(form_id)
        .expect("submitting #mainForm should navigate");
    assert_eq!(navigated, "stomp://engine");
    assert_eq!(mgr.active_tab().url, "stomp://engine");

    // Navigated page must have the injected PowerMouse browser toolbar and omnibox visible.
    let chrome = mgr
        .active_tab()
        .dom
        .find_by_id("pm-browser-chrome")
        .expect("expected #pm-browser-chrome on navigated page");
    assert_ne!(mgr.active_tab().styles[&chrome].display, Display::None);

    let omnibox = mgr
        .active_tab()
        .dom
        .find_by_id("pm-omnibox")
        .expect("expected #pm-omnibox on navigated page");
    assert_eq!(
        mgr.active_tab().dom.element(omnibox).and_then(|e| e.attr("value")),
        Some("stomp://engine")
    );

    // Open a second tab, verify tab count and tab switching via UI actions.
    assert!(mgr.handle_ui_action("pm:new-tab"));
    assert_eq!(mgr.tab_count(), 2);
    assert_eq!(mgr.active_index, 1);

    assert!(mgr.handle_ui_action("pm:switch-tab:0"));
    assert_eq!(mgr.active_index, 0);
    assert_eq!(mgr.active_tab().url, "stomp://engine");

    // Bookmark current page and open bookmarks sidebar.
    assert!(mgr.handle_ui_action("pm:toggle-bookmark"));
    assert!(mgr
        .pm_ui
        .settings
        .bookmarks
        .iter()
        .any(|b| b.url == "stomp://engine"));
    assert!(mgr.handle_ui_action("pm:bookmarks"));
    assert_eq!(mgr.pm_ui.open_panel, OpenPanel::Bookmarks);

    let _ = fs::remove_file(&tmp_settings);
}

#[test]
fn headless_screenshot_writes_valid_png() {
    let web_root = discover_default_web_root().expect("demo/public should exist");
    let bin = env!("CARGO_BIN_EXE_stomp-desktop");
    let out_png = std::env::temp_dir().join(format!(
        "stomp-pm-headless-{}.png",
        std::process::id()
    ));
    let _ = fs::remove_file(&out_png);

    let status = Command::new(bin)
        .arg("--web-root")
        .arg(&web_root)
        .arg("--headless-screenshot")
        .arg(&out_png)
        .arg("--width")
        .arg("1280")
        .arg("--height")
        .arg("800")
        .status()
        .expect("failed to execute stomp-desktop binary");

    assert!(status.success(), "stomp-desktop --headless-screenshot failed");
    let bytes = fs::read(&out_png).expect("screenshot PNG should exist");
    assert!(
        bytes.len() > 10_000,
        "expected non-empty PNG screenshot, got {} bytes",
        bytes.len()
    );
    assert_eq!(
        &bytes[..8],
        &[137, 80, 78, 71, 13, 10, 26, 10],
        "expected valid PNG header"
    );

    let _ = fs::remove_file(&out_png);
}

#[test]
fn home_commits_and_footer_do_not_overlap_quick_links() {
    let web_root = discover_default_web_root().expect("demo/public should exist");
    let mgr = TabManager::with_web_root(1280.0, 800.0, Some(web_root));
    let tab = mgr.active_tab();
    let layout = tab.layout.as_ref().expect("expected layout tree");

    fn find_box<'a>(
        root: &'a stomp_desktop::layout::LayoutBox,
        target: stomp_desktop::dom::NodeId,
    ) -> Option<&'a stomp_desktop::layout::LayoutBox> {
        if root.node == target {
            return Some(root);
        }
        for child in &root.children {
            if let Some(found) = find_box(child, target) {
                return Some(found);
            }
        }
        None
    }

    let listing_id = tab
        .dom
        .query_selector(".listing")
        .expect("expected .listing");
    let commits_id = tab
        .dom
        .query_selector(".commits")
        .expect("expected .commits");
    let buttons_id = tab
        .dom
        .find_by_id("button-container")
        .expect("expected #button-container");
    let footer_id = tab
        .dom
        .query_selector(".lbottom")
        .expect("expected .lbottom");

    let listing_rect = find_box(layout, listing_id)
        .expect(".listing box")
        .dimensions
        .border_box();
    let commits_rect = find_box(layout, commits_id)
        .expect(".commits box")
        .dimensions
        .border_box();
    let buttons_rect = find_box(layout, buttons_id)
        .expect("#button-container box")
        .dimensions
        .border_box();
    let footer_rect = find_box(layout, footer_id)
        .expect(".lbottom box")
        .dimensions
        .border_box();

    assert!(
        commits_rect.y + commits_rect.height <= buttons_rect.y + 1.0,
        ".commits bottom ({}) should not overlap #button-container top ({})",
        commits_rect.y + commits_rect.height,
        buttons_rect.y
    );
    assert!(
        buttons_rect.y + buttons_rect.height <= footer_rect.y + 1.0,
        "#button-container bottom ({}) should not overlap .lbottom top ({})",
        buttons_rect.y + buttons_rect.height,
        footer_rect.y
    );
    assert!(
        footer_rect.y + footer_rect.height <= listing_rect.y + listing_rect.height + 1.0,
        ".lbottom bottom ({}) should stay inside .listing bottom ({})",
        footer_rect.y + footer_rect.height,
        listing_rect.y + listing_rect.height
    );
    assert!(
        footer_rect.height <= 48.0,
        ".lbottom should render on a single horizontal line, got height {}",
        footer_rect.height
    );
}

#[test]
fn scroll_clamps_to_real_content_height_and_overflow() {
    let web_root = discover_default_web_root().expect("demo/public should exist");
    let mut mgr = TabManager::with_web_root(1280.0, 600.0, Some(web_root));

    // Page with a fixed-height container whose overflowing child extends total height.
    mgr.load_html(
        "https://example.com/tall",
        r#"<!doctype html>
<html>
<head><title>Tall</title></head>
<body style="margin:0;">
  <div style="height:200px;">
    <div style="height:1800px;">Tall overflowing content</div>
  </div>
</body>
</html>"#,
    );

    let max_scroll = mgr.max_scroll_y();
    assert!(
        max_scroll >= 1100.0,
        "expected max_scroll_y to account for overflowing child, got {}",
        max_scroll
    );

    // Scroll down smoothly.
    mgr.scroll(120.0);
    assert!((mgr.active_tab().scroll_y - 120.0).abs() < 0.01);

    // Scrolling past bottom clamps to max_scroll_y.
    mgr.scroll(50_000.0);
    assert!((mgr.active_tab().scroll_y - max_scroll).abs() < 0.01);

    // Scrolling above top clamps to 0.0.
    mgr.scroll(-50_000.0);
    assert!((mgr.active_tab().scroll_y - 0.0).abs() < 0.01);
}

#[test]
fn mouse_back_and_forward_navigation_updates_history_and_scroll() {
    let web_root = discover_default_web_root().expect("demo/public should exist");
    let mut mgr = TabManager::with_web_root(1280.0, 800.0, Some(web_root));

    assert_eq!(mgr.active_tab().url, "stomp://home");
    assert!(!mgr.back(), "cannot go back at start of history");
    assert!(!mgr.forward(), "cannot go forward at end of history");

    mgr.navigate("stomp://engine");
    assert_eq!(mgr.active_tab().url, "stomp://engine");

    mgr.navigate("stomp://recents");
    assert_eq!(mgr.active_tab().url, "stomp://recents");

    // Back button steps through history cleanly.
    assert!(mgr.back());
    assert_eq!(mgr.active_tab().url, "stomp://engine");
    assert_eq!(mgr.active_tab().scroll_y, 0.0);

    assert!(mgr.back());
    assert_eq!(mgr.active_tab().url, "stomp://home");
    assert!(!mgr.back(), "cannot go back past first history entry");

    // Forward button steps forward cleanly.
    assert!(mgr.forward());
    assert_eq!(mgr.active_tab().url, "stomp://engine");

    assert!(mgr.forward());
    assert_eq!(mgr.active_tab().url, "stomp://recents");
    assert!(!mgr.forward(), "cannot go forward past latest history entry");
}
