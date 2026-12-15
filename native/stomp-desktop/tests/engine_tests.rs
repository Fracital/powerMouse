use std::collections::HashSet;

use stomp_desktop::css::{
    parse_stylesheet, resolve_styles, resolve_styles_with_viewport, Color, Display, FontWeight,
};
use stomp_desktop::dom::parse_html;
use stomp_desktop::layout::{hit_test, layout_tree};
use stomp_desktop::paint::{build_display_list, encode_png, write_png, AssetCache, Canvas};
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
