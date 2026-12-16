use std::collections::HashSet;

use stomp_desktop::css::{
    parse_stylesheet, resolve_styles, resolve_styles_with_viewport, BorderCollapse, Color, Display,
    FontFamily, FontWeight, ObjectFit,
};
use stomp_desktop::dom::parse_html;
use stomp_desktop::font::global_fonts;
use stomp_desktop::layout::{hit_test, layout_tree, BoxKind, ListMarker};
use stomp_desktop::net::{normalize_user_url, resolve_url, rewrite_css_urls};
use stomp_desktop::paint::{
    build_display_list, decode_image_bytes, encode_png, write_png, AssetCache, Canvas,
    DisplayCommand,
};
use stomp_desktop::tabs::{discover_default_web_root, TabManager};

#[test]
fn html_parsing_and_query_selector() {
    let html = r#"<!DOCTYPE html>
    <html>
      <head>
        <title>Test &amp; Demo</title>
        <link rel="stylesheet" href="/pm/main.css" />
        <style>.box { color: #ff0000; }</style>
      </head>
      <body>
        <!-- comment ignored -->
        <div id="app" class="shell main">
          <p class="intro">Hello &lt;Stomp&gt;</p>
          <ul class="list">
            <li class="item">One</li>
            <li class="item active">Two</li>
          </ul>
          <br>
        </div>
      </body>
    </html>"#;

    let dom = parse_html(html);
    assert_eq!(dom.title().as_deref(), Some("Test & Demo"));
    assert_eq!(dom.extract_stylesheet_links(), vec!["/pm/main.css"]);

    let app = dom.query_selector("#app.shell").expect("expected #app.shell");
    let el = dom.element(app).unwrap();
    assert_eq!(el.tag, "div");
    assert!(el.has_class("main"));

    let intro = dom
        .query_selector("div#app > p.intro")
        .expect("expected child combinator match");
    assert_eq!(dom.text_content(intro), "Hello <Stomp>");

    let items = dom.query_selector_all("#app .list .item");
    assert_eq!(items.len(), 2);

    let active = dom
        .query_selector("li.item.active")
        .expect("expected active item");
    assert_eq!(dom.text_content(active), "Two");

    let styles = dom.extract_styles();
    assert_eq!(styles.len(), 1);
    assert!(styles[0].1.contains(".box"));
}

#[test]
fn css_cascade_custom_properties_and_inheritance() {
    let html = r#"
    <html>
      <body>
        <div id="root" class="outer">
          <p id="target" class="lead highlight">Cascaded Text</p>
          <span id="inline-win" class="lead" style="color: #00ff00;">Inline Win</span>
        </div>
      </body>
    </html>"#;

    let css = r#"
      :root { --accent: #123456; --fallback-unused: #999999; }
      :root[data-pm-theme='light'] { --accent: #ffffff; }
      body { color: #112233; font-size: 18px; }
      p { color: #ff0000; font-weight: normal; }
      .lead { color: #0000ff; }
      #target { color: var(--accent, #abcdef); font-weight: bold; }
      .lead.highlight { color: #abcdef; }
      #inline-win { color: #ff00ff; }
    "#;

    let dom = parse_html(html);
    let sheet = parse_stylesheet(css, None);
    let styles = resolve_styles_with_viewport(&dom, &[sheet], None, 1280.0, 800.0);

    let target = dom.query_selector("#target").unwrap();
    let st = &styles[&target];
    // :root[data-pm-theme='light'] must NOT match, so --accent stays #123456.
    assert_eq!(st.color, Color::rgb(0x12, 0x34, 0x56));
    assert_eq!(st.font_weight, FontWeight::Bold);
    assert!((st.font_size - 18.0).abs() < 0.01);

    let inline_node = dom.query_selector("#inline-win").unwrap();
    assert_eq!(styles[&inline_node].color, Color::rgb(0x00, 0xFF, 0x00));
}

#[test]
fn per_viewport_shadow_css_scoping() {
    let html = r#"
    <html>
      <body>
        <div id="vp1" data-shadow-scope="viewport-1">
          <p class="msg">Viewport 1</p>
        </div>
        <div id="vp2" data-shadow-scope="viewport-2">
          <p class="msg">Viewport 2</p>
        </div>
      </body>
    </html>"#;

    let dom = parse_html(html);
    let sheet_v1 = parse_stylesheet(".msg { color: #ff1122; }", Some("viewport-1".to_string()));
    let sheet_v2 = parse_stylesheet(".msg { color: #22cc44; }", Some("viewport-2".to_string()));
    let styles = resolve_styles(&dom, &[sheet_v1, sheet_v2], None);

    let msgs = dom.query_selector_all(".msg");
    assert_eq!(msgs.len(), 2);
    assert_eq!(styles[&msgs[0]].color, Color::rgb(0xFF, 0x11, 0x22));
    assert_eq!(styles[&msgs[1]].color, Color::rgb(0x22, 0xCC, 0x44));
}

#[test]
fn block_flexbox_calc_and_fixed_navbar_layout() {
    let html = r#"
    <html>
      <head>
        <style>
          body { margin: 0; padding: 0; }
          .container { width: 600px; margin: 0 auto; padding: 10px; }
          .row { display: flex; flex-direction: row; gap: 20px; }
          .col-a { flex-grow: 1; height: 80px; }
          .col-b { flex-grow: 1; height: 120px; }
          .hidden { display: none; height: 500px; }
          .wrap-box { width: 120px; font-size: 16px; }
          .navbar { position: fixed; left: 0; right: 0; bottom: 0; height: 48px; display: flex; justify-content: center; gap: 56px; }
          .navbtn { width: 72px; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="row">
            <div class="col-a">Left</div>
            <div class="col-b">Right</div>
          </div>
          <div class="hidden">Should not render</div>
          <div class="wrap-box">This long sentence should wrap cleanly across multiple lines</div>
        </div>
        <nav class="navbar">
          <button id="back" class="navbtn">B</button>
          <button id="home" class="navbtn">H</button>
          <button id="recents" class="navbtn">R</button>
        </nav>
      </body>
    </html>"#;

    let dom = parse_html(html);
    let sheets: Vec<_> = dom
        .extract_styles()
        .into_iter()
        .map(|(s, c)| parse_stylesheet(&c, s))
        .collect();
    let styles = resolve_styles_with_viewport(&dom, &sheets, None, 1000.0, 800.0);

    let hidden = dom.query_selector(".hidden").unwrap();
    assert_eq!(styles[&hidden].display, Display::None);

    let root = layout_tree(&dom, &styles, 1000.0, 800.0);
    let container = &root.children[0];
    assert!((container.dimensions.margin.left - 190.0).abs() < 1.0);
    assert!((container.dimensions.content.width - 600.0).abs() < 1.0);

    let row = &container.children[0];
    assert_eq!(row.children.len(), 2);
    let col_a = &row.children[0];
    let col_b = &row.children[1];
    assert!((col_a.dimensions.border_box().width - 290.0).abs() < 1.0);
    assert!((col_b.dimensions.border_box().width - 290.0).abs() < 1.0);
    assert!(
        (col_b.dimensions.border_box().x - (col_a.dimensions.border_box().x + 290.0 + 20.0)).abs()
            < 1.0
    );
    assert!((row.dimensions.content.height - 120.0).abs() < 1.0);

    let wrap_box = &container.children[1];
    let text_box = &wrap_box.children[0];
    assert!(text_box.lines.len() >= 3);

    // Fixed navbar sits at bottom of 800px viewport: y = 752..800, width = 1000.
    let navbar = &root.children[1];
    let nbox = navbar.dimensions.border_box();
    assert!((nbox.y - 752.0).abs() < 1.0, "expected navbar at y=752, got {}", nbox.y);
    assert!((nbox.height - 48.0).abs() < 1.0);
    assert!((nbox.width - 1000.0).abs() < 1.0);

    let hit = hit_test(&root, 500.0, 775.0);
    assert!(hit.is_some());
}

#[test]
fn session_manager_and_real_powermouse_site_load() {
    let web_root = discover_default_web_root().expect("demo/public should exist");
    let mut mgr = TabManager::with_web_root(1280.0, 800.0, Some(web_root));
    assert_eq!(mgr.tab_count(), 1);
    assert_eq!(mgr.active_tab().url, "stomp://home");
    assert_eq!(mgr.active_tab().title, "powerMouse");

    // Verify real DOM elements from demo/public/index.html are present.
    let dom = &mgr.active_tab().dom;
    assert!(dom.query_selector("#landing").is_some());
    assert!(dom.query_selector("nav.navbar #back").is_some());
    assert!(dom.query_selector("nav.navbar #home").is_some());
    assert!(dom.query_selector("nav.navbar #recents").is_some());

    // Hidden #browser view must have Display::None.
    let browser_node = dom.query_selector("#browser").unwrap();
    assert_eq!(mgr.active_tab().styles[&browser_node].display, Display::None);

    // Navigation history works via headless session state.
    mgr.navigate("stomp://engine");
    assert_eq!(mgr.active_tab().url, "stomp://engine");
    assert!(mgr.active_tab().can_go_back());

    mgr.navigate("stomp://recents");
    assert_eq!(mgr.active_tab().url, "stomp://recents");

    assert!(mgr.back());
    assert_eq!(mgr.active_tab().url, "stomp://engine");
    assert!(mgr.forward());
    assert_eq!(mgr.active_tab().url, "stomp://recents");
}

#[test]
fn headless_png_renders_real_powermouse_homepage_with_android_navbar() {
    let web_root = discover_default_web_root().expect("demo/public should exist");
    let mut assets = AssetCache::new(Some(web_root.clone()));
    let mgr = TabManager::with_web_root(1280.0, 800.0, Some(web_root));
    let tab = mgr.active_tab();
    let layout = tab.layout.as_ref().expect("homepage layout");
    let dl = build_display_list(layout, 0.0, 0.0);
    assert!(!dl.commands.is_empty());

    let mut canvas = Canvas::new(1280, 800, Color::BLACK);
    canvas.paint_display_list_with_assets(&dl, &tab.dom, &mut assets);

    // Verify multiple distinct colors (noise background, header stripes, yellow git buttons, white input, blue Go button, navbar icons).
    let mut distinct_colors = HashSet::new();
    for px in canvas.pixels.chunks_exact(4) {
        distinct_colors.insert((px[0], px[1], px[2]));
        if distinct_colors.len() >= 20 {
            break;
        }
    }
    assert!(
        distinct_colors.len() >= 10,
        "expected rich powerMouse render, found only {} colors",
        distinct_colors.len()
    );

    // Verify Android Holo navbar icons are painted in the bottom 48px band (y = 752..800).
    let mut navbar_bright_pixels = 0usize;
    for y in 752..800usize {
        for x in 400..880usize {
            let idx = (y * 1280 + x) * 4;
            if canvas.pixels[idx] > 150 && canvas.pixels[idx + 1] > 150 && canvas.pixels[idx + 2] > 150
            {
                navbar_bright_pixels += 1;
            }
        }
    }
    assert!(
        navbar_bright_pixels > 100,
        "expected visible Android Holo navbar SVG glyphs at bottom, got {} bright pixels",
        navbar_bright_pixels
    );

    let png = encode_png(canvas.width, canvas.height, &canvas.pixels);
    assert_eq!(&png[0..8], &[137, 80, 78, 71, 13, 10, 26, 10]);

    let tmp_path = std::env::temp_dir().join("stomp-powermouse-unit-test.png");
    write_png(&tmp_path, &canvas).expect("write_png should succeed");
    assert!(std::fs::metadata(&tmp_path).unwrap().len() > 100_000);
    let _ = std::fs::remove_file(&tmp_path);
}

#[test]
fn table_layout_border_collapse_and_cell_padding() {
    let html = r#"<!DOCTYPE html>
    <html>
      <head>
        <style>
          body { margin: 0; padding: 0; }
          table { width: 600px; border-collapse: collapse; }
          th, td { border: 1px solid #444; padding: 10px 14px; }
        </style>
      </head>
      <body>
        <table id="t">
          <thead>
            <tr><th>Name</th><th>Value</th></tr>
          </thead>
          <tbody>
            <tr><td>Alpha</td><td>100</td></tr>
            <tr><td colspan="2">Summary Row</td></tr>
          </tbody>
        </table>
      </body>
    </html>"#;

    let dom = parse_html(html);
    let sheets: Vec<_> = dom
        .extract_styles()
        .into_iter()
        .map(|(s, c)| parse_stylesheet(&c, s))
        .collect();
    let styles = resolve_styles_with_viewport(&dom, &sheets, None, 800.0, 600.0);

    let table_node = dom.query_selector("#t").unwrap();
    assert_eq!(styles[&table_node].display, Display::Table);
    assert_eq!(styles[&table_node].border_collapse, BorderCollapse::Collapse);

    let root = layout_tree(&dom, &styles, 800.0, 600.0);
    let table_box = &root.children[0];
    assert_eq!(table_box.kind, BoxKind::Table);
    assert!((table_box.dimensions.content.width - 600.0).abs() < 1.0);
    assert_eq!(table_box.children.len(), 3);

    // Row 0 has two cells side-by-side; interior left border collapsed on col 1.
    let row0 = &table_box.children[0];
    assert_eq!(row0.kind, BoxKind::TableRow);
    assert_eq!(row0.children.len(), 2);
    let th0 = &row0.children[0];
    let th1 = &row0.children[1];
    assert_eq!(th0.kind, BoxKind::TableCell);
    assert!((th0.dimensions.padding.left - 14.0).abs() < 0.01);
    assert!((th0.dimensions.padding.top - 10.0).abs() < 0.01);
    assert!(th1.dimensions.border_box().x > th0.dimensions.border_box().x);
    assert!((th1.dimensions.border.left - 0.0).abs() < 0.01);
    assert!((th0.dimensions.border_box().height - th1.dimensions.border_box().height).abs() < 0.5);

    // Row 1 top border collapsed under border-collapse: collapse.
    let row1 = &table_box.children[1];
    assert!((row1.children[0].dimensions.border.top - 0.0).abs() < 0.01);

    // Row 2 has colspan=2 spanning the full 600px table width.
    let row2 = &table_box.children[2];
    assert_eq!(row2.children.len(), 1);
    assert!((row2.children[0].dimensions.border_box().width - 600.0).abs() < 1.0);
}

#[test]
fn list_markers_ul_ol_and_li() {
    let html = r#"<!DOCTYPE html>
    <html>
      <head>
        <style>
          body { margin: 0; padding: 12px; background: #fff; color: #111; }
          ul.plain { list-style: none; }
        </style>
      </head>
      <body>
        <ul id="bullets">
          <li>First bullet</li>
          <li>Second bullet</li>
        </ul>
        <ol id="nums" start="3">
          <li>Third item</li>
          <li>Fourth item</li>
        </ol>
        <ul class="plain">
          <li>No marker</li>
        </ul>
      </body>
    </html>"#;

    let dom = parse_html(html);
    let sheets: Vec<_> = dom
        .extract_styles()
        .into_iter()
        .map(|(s, c)| parse_stylesheet(&c, s))
        .collect();
    let styles = resolve_styles_with_viewport(&dom, &sheets, None, 800.0, 600.0);
    let root = layout_tree(&dom, &styles, 800.0, 600.0);

    let ul_box = &root.children[0];
    assert_eq!(ul_box.children.len(), 2);
    assert!(matches!(ul_box.children[0].list_marker, Some(ListMarker::Disc { .. })));
    assert!(matches!(ul_box.children[1].list_marker, Some(ListMarker::Disc { .. })));

    let ol_box = &root.children[1];
    assert_eq!(ol_box.children.len(), 2);
    match &ol_box.children[0].list_marker {
        Some(ListMarker::Decimal { text, .. }) => assert_eq!(text, "3."),
        other => panic!("expected decimal marker 3., got {:?}", other),
    }
    match &ol_box.children[1].list_marker {
        Some(ListMarker::Decimal { text, .. }) => assert_eq!(text, "4."),
        other => panic!("expected decimal marker 4., got {:?}", other),
    }

    let plain_ul = &root.children[2];
    assert!(plain_ul.children[0].list_marker.is_none());

    let dl = build_display_list(&root, 0.0, 0.0);
    let marker_cmds = dl
        .commands
        .iter()
        .filter(|c| matches!(c, DisplayCommand::ListMarker { .. }))
        .count();
    assert_eq!(marker_cmds, 4);

    let mut canvas = Canvas::new(800, 600, Color::WHITE);
    canvas.paint_display_list(&dl);
    let non_white = canvas
        .pixels
        .chunks_exact(4)
        .filter(|px| px[0] < 240 || px[1] < 240 || px[2] < 240)
        .count();
    assert!(non_white > 200);
}

#[test]
fn monospace_pre_code_hr_blockquote_and_word_break() {
    assert!(
        global_fonts().has_monospace(),
        "expected system monospace TTF font (DejaVuSansMono or LiberationMono)"
    );

    let html = r#"<!DOCTYPE html>
    <html>
      <head>
        <style>
          body { margin: 0; padding: 16px; }
          .narrow { width: 90px; word-break: break-all; }
        </style>
      </head>
      <body>
        <pre id="codeblock">line one
    indented line two
line three</pre>
        <p>Inline <code id="inlinecode">fn main()</code></p>
        <hr id="rule" />
        <blockquote id="quote">Quoted block</blockquote>
        <div class="narrow">SupercalifragilisticexpialidociousToken</div>
      </body>
    </html>"#;

    let dom = parse_html(html);
    let sheets: Vec<_> = dom
        .extract_styles()
        .into_iter()
        .map(|(s, c)| parse_stylesheet(&c, s))
        .collect();
    let styles = resolve_styles_with_viewport(&dom, &sheets, None, 800.0, 600.0);

    let pre_node = dom.query_selector("#codeblock").unwrap();
    let code_node = dom.query_selector("#inlinecode").unwrap();
    let hr_node = dom.query_selector("#rule").unwrap();
    let quote_node = dom.query_selector("#quote").unwrap();

    assert_eq!(styles[&pre_node].font_family, FontFamily::Monospace);
    assert_eq!(styles[&code_node].font_family, FontFamily::Monospace);
    assert!(styles[&hr_node].border_width.top >= 1.0);
    assert!(styles[&quote_node].border_width.left >= 2.0);

    let root = layout_tree(&dom, &styles, 800.0, 600.0);
    let pre_box = &root.children[0];
    assert_eq!(pre_box.children[0].lines.len(), 3);
    assert!(pre_box.children[0].lines[1].text.starts_with("    indented"));

    let narrow_box = &root.children[4];
    assert!(
        narrow_box.children[0].lines.len() >= 3,
        "expected word-break: break-all to wrap long token into >=3 lines, got {}",
        narrow_box.children[0].lines.len()
    );

    let dl = build_display_list(&root, 0.0, 0.0);
    let has_mono_text = dl.commands.iter().any(|cmd| {
        matches!(
            cmd,
            DisplayCommand::Text {
                monospace: true,
                ..
            }
        )
    });
    assert!(has_mono_text);
}

#[test]
fn sticky_positioning_and_z_index_stacking_contexts() {
    let html = r#"<!DOCTYPE html>
    <html>
      <head>
        <style>
          body { margin: 0; padding: 0; }
          .section { height: 600px; }
          .sticky-hdr { position: sticky; top: 10px; height: 40px; background: #112233; }
          .wrap { position: relative; height: 100px; }
          .front { position: absolute; top: 0; left: 0; width: 100px; height: 100px; z-index: 10; background: #ff0000; }
          .back { position: absolute; top: 0; left: 0; width: 100px; height: 100px; z-index: 1; background: #0000ff; }
        </style>
      </head>
      <body>
        <div class="section">
          <div class="sticky-hdr">Sticky Header</div>
        </div>
        <div class="wrap">
          <div class="front">Front</div>
          <div class="back">Back</div>
        </div>
      </body>
    </html>"#;

    let dom = parse_html(html);
    let sheets: Vec<_> = dom
        .extract_styles()
        .into_iter()
        .map(|(s, c)| parse_stylesheet(&c, s))
        .collect();
    let styles = resolve_styles_with_viewport(&dom, &sheets, None, 800.0, 400.0);
    let root = layout_tree(&dom, &styles, 800.0, 400.0);

    // Scroll down by 200px: sticky header (top: 10px) should clamp at y = 10.0.
    let dl_scrolled = build_display_list(&root, 0.0, -200.0);
    let sticky_rect = dl_scrolled
        .commands
        .iter()
        .find_map(|cmd| match cmd {
            DisplayCommand::SolidRect { rect, color, .. }
                if *color == Color::rgb(0x11, 0x22, 0x33) =>
            {
                Some(*rect)
            }
            _ => None,
        })
        .expect("expected sticky header SolidRect");
    assert!(
        (sticky_rect.y - 10.0).abs() < 1.0,
        "expected sticky header clamped at y=10, got {}",
        sticky_rect.y
    );

    // Paint at scroll_y=0: .front (z-index: 10, red) must paint over .back (z-index: 1, blue).
    let dl_top = build_display_list(&root, 0.0, 0.0);
    let mut canvas = Canvas::new(800, 800, Color::WHITE);
    canvas.paint_display_list(&dl_top);
    let px_idx = (620 * 800 + 20) * 4;
    assert_eq!(canvas.pixels[px_idx], 255);
    assert_eq!(canvas.pixels[px_idx + 1], 0);
    assert_eq!(canvas.pixels[px_idx + 2], 0);
}

#[test]
fn object_fit_background_size_and_image_decoding() {
    // Build a 4x2 red/blue PNG in memory and verify decode_image_bytes + object-fit.
    let mut rgba = Vec::with_capacity(4 * 2 * 4);
    for y in 0..2 {
        for x in 0..4 {
            if x < 2 {
                rgba.extend_from_slice(&[255, 0, 0, 255]);
            } else {
                rgba.extend_from_slice(&[0, 0, 255, 255]);
            }
            let _ = y;
        }
    }
    let png_bytes = encode_png(4, 2, &rgba);
    let decoded = decode_image_bytes(&png_bytes).expect("decode_image_bytes should decode PNG");
    assert_eq!(decoded.width, 4);
    assert_eq!(decoded.height, 2);

    let mut canvas = Canvas::new(40, 40, Color::WHITE);
    canvas.blit_image_fit(
        stomp_desktop::layout::Rect {
            x: 0.0,
            y: 0.0,
            width: 40.0,
            height: 40.0,
        },
        &decoded,
        ObjectFit::Contain,
        0.0,
    );
    // Top row (y=2) should stay white due to letterboxing in 40x40 contain of 4x2 image.
    let top_idx = (2 * 40 + 20) * 4;
    assert_eq!(canvas.pixels[top_idx], 255);
    assert_eq!(canvas.pixels[top_idx + 1], 255);
    assert_eq!(canvas.pixels[top_idx + 2], 255);
    // Middle-left (x=10, y=20) should be red.
    let mid_left = (20 * 40 + 10) * 4;
    assert_eq!(canvas.pixels[mid_left], 255);
    assert_eq!(canvas.pixels[mid_left + 1], 0);
    assert_eq!(canvas.pixels[mid_left + 2], 0);
}

#[test]
fn interactive_input_typing_form_submit_and_hover_state() {
    let html = r#"<!DOCTYPE html>
    <html>
      <head>
        <style>
          body { margin: 0; padding: 16px; }
          .btn { background: #222222; color: #ffffff; }
          .btn:hover { background: #00aa44; }
        </style>
      </head>
      <body>
        <form id="f">
          <input id="addr" type="text" placeholder="Enter URL" />
          <button id="go" class="btn" type="submit">Go</button>
        </form>
      </body>
    </html>"#;

    let mut mgr = TabManager::with_web_root(800.0, 600.0, None);
    mgr.load_html("stomp://test-form", html);

    // Verify :hover changes computed background color dynamically.
    let btn = mgr.active_tab().dom.query_selector("#go").unwrap();
    assert_eq!(
        mgr.active_tab().styles[&btn].background_color,
        Color::rgb(0x22, 0x22, 0x22)
    );
    assert!(mgr.set_hover(Some(btn)));
    assert_eq!(
        mgr.active_tab().styles[&btn].background_color,
        Color::rgb(0x00, 0xAA, 0x44)
    );
    assert!(mgr.set_hover(None));
    assert_eq!(
        mgr.active_tab().styles[&btn].background_color,
        Color::rgb(0x22, 0x22, 0x22)
    );

    // Verify typing into <input>, backspace, and pressing Enter submits to target URL.
    let input = mgr.active_tab().dom.query_selector("#addr").unwrap();
    assert!(mgr.focus_input(Some(input)));
    for ch in "stomp://enginex".chars() {
        assert!(mgr.handle_input_char(ch));
    }
    assert!(mgr.handle_input_backspace());
    assert_eq!(
        mgr.active_tab().dom.element(input).unwrap().attr("value"),
        Some("stomp://engine")
    );

    let submitted = mgr.submit_focused_form().expect("form submit should navigate");
    assert_eq!(submitted, "stomp://engine");
    assert_eq!(mgr.active_tab().url, "stomp://engine");
}

#[test]
fn url_resolution_and_css_url_rewriting() {
    assert_eq!(
        resolve_url("https://example.com/blog/post/index.html", "../style.css"),
        "https://example.com/blog/style.css"
    );
    assert_eq!(
        resolve_url("https://example.com/a/b", "/assets/logo.png"),
        "https://example.com/assets/logo.png"
    );
    assert_eq!(
        resolve_url("https://example.com/a/b", "//cdn.example.net/app.css"),
        "https://cdn.example.net/app.css"
    );
    assert_eq!(normalize_user_url("example.com"), "https://example.com");
    assert_eq!(
        normalize_user_url("rust browser"),
        "https://duckduckgo.com/html/?q=rust+browser"
    );

    let rewritten = rewrite_css_urls(
        "body { background: url('../img/bg.png') no-repeat; }",
        "https://example.com/static/css/main.css",
    );
    assert!(rewritten.contains("https://example.com/static/img/bg.png"));
}

#[test]
fn forms_hidden_checkbox_textarea_and_scrolled_hit_test() {
    use stomp_desktop::layout::hit_test_scrolled;

    let html = r#"<!DOCTYPE html>
    <html>
      <head>
        <style>
          body { margin: 0; padding: 0; height: 1400px; }
          .menu { display: flex; width: 200px; height: 100px; }
          .spacer { height: 600px; }
          .target { width: 200px; height: 50px; background: #336699; }
          .bar { position: fixed; top: 0; left: 0; right: 0; height: 40px; z-index: 50; background: #111; }
        </style>
      </head>
      <body>
        <div id="hidden-menu" class="menu" hidden>Hidden Menu</div>
        <div id="bar" class="bar" data-pm-action="pm:toolbar">Bar</div>
        <div class="spacer">
          <input id="cb" type="checkbox" checked data-pm-action="pm:toggle-shields" />
          <input id="rb" type="radio" checked />
          <textarea id="ta" style="width: 180px; height: 70px;">Hello multi-line textarea content for PowerMouse</textarea>
        </div>
        <div id="below" class="target">Scrolled Target</div>
      </body>
    </html>"#;

    let dom = parse_html(html);
    let hidden_id = dom.find_by_id("hidden-menu").unwrap();
    let cb_id = dom.find_by_id("cb").unwrap();
    let bar_id = dom.find_by_id("bar").unwrap();
    assert_eq!(dom.element(cb_id).unwrap().pm_action(), Some("pm:toggle-shields"));
    assert_eq!(dom.element(bar_id).unwrap().pm_action(), Some("pm:toolbar"));

    let sheets: Vec<_> = dom
        .extract_styles()
        .into_iter()
        .map(|(s, c)| parse_stylesheet(&c, s))
        .collect();
    let styles = resolve_styles_with_viewport(&dom, &sheets, None, 800.0, 600.0);

    // hidden attribute must keep Display::None even when .menu sets display: flex.
    assert_eq!(styles[&hidden_id].display, Display::None);

    let root = layout_tree(&dom, &styles, 800.0, 600.0);
    let dl = build_display_list(&root, 0.0, 0.0);

    let has_checkbox = dl
        .commands
        .iter()
        .any(|c| matches!(c, DisplayCommand::Checkbox { checked: true, .. }));
    let has_radio = dl
        .commands
        .iter()
        .any(|c| matches!(c, DisplayCommand::Radio { checked: true, .. }));
    assert!(has_checkbox, "expected Checkbox display command");
    assert!(has_radio, "expected Radio display command");

    let mut canvas = Canvas::new(800, 600, Color::WHITE);
    canvas.paint_display_list(&dl);

    // Fixed bar at y=20 wins even when scrolled by 500px.
    let hit_bar = hit_test_scrolled(&root, 50.0, 20.0, 500.0).expect("hit bar");
    assert!(hit_bar == bar_id || dom.get(hit_bar).parent == Some(bar_id));

    // Scrolled target at document y=620 is at viewport y=120 when scroll_y=500.
    let below_id = dom.find_by_id("below").unwrap();
    let hit_below = hit_test_scrolled(&root, 50.0, 120.0, 500.0).expect("hit below");
    assert!(hit_below == below_id || dom.get(hit_below).parent == Some(below_id));
}
