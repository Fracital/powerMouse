// STomp native OS WebView shell.
//
// Backends:
//   - Linux:   WebKitGTK 4.1 (webkit2gtk-4.1 + gtk+-3.0 + cairo)
//   - Windows: Edge WebView2 (C COM interface, runtime WebView2Loader.dll)
//   - macOS:   WKWebView (compiled as Objective-C with ARC: -ObjC -fobjc-arc)
//
// Provides real browser rendering, JavaScript execution, native smooth
// scrolling, mouse Back/Forward side buttons, standard browser shortcuts,
// persistent or ephemeral profiles, and headless automation (--screenshot,
// --eval, --wait-selector, --wait-ms, --timeout-ms, --dump-console).

#if defined(__linux__) && !defined(__EMSCRIPTEN__)
#define _POSIX_C_SOURCE 200809L
#define STOMP_WV_GTK 1
#elif defined(_WIN32) && !defined(__EMSCRIPTEN__)
#define STOMP_WV_WV2 1
#elif defined(__APPLE__) && !defined(__EMSCRIPTEN__)
#if !defined(__OBJC__) || !__has_feature(objc_arc)
#error "stomp_webview.c on macOS must be compiled as Objective-C with ARC (-ObjC -fobjc-arc)"
#endif
#define STOMP_WV_WK 1
#endif

#include <ctype.h>
#include <limits.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(STOMP_WV_GTK)
#include <cairo.h>
#include <errno.h>
#include <gdk/gdkkeysyms.h>
#include <gtk/gtk.h>
#include <unistd.h>
#include <webkit2/webkit2.h>
#include "stomp_native_pool.h"
#elif defined(STOMP_WV_WV2)
#define COBJMACROS
#include <windows.h>
#include <objbase.h>
#include <shlwapi.h>
#include <wchar.h>
#include <WebView2.h>
#elif defined(STOMP_WV_WK)
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#endif

// ---------------------------------------------------------------- shared config & helpers

typedef struct {
    const char *url;
    int width;
    int height;
    const char *title;
    const char *profile_dir;
    int ephemeral;
    int devtools;
    const char *screenshot_path;
    const char *eval_js;
    int wait_ms;
    const char *wait_selector;
    int timeout_ms;
    int dump_console;
    int driver;
    int enable_native_bridge;
    int headless;
} StompConfig;

static int is_automation(const StompConfig *cfg) {
    return cfg->screenshot_path != NULL || cfg->eval_js != NULL;
}

static int effective_headless(const StompConfig *cfg) {
    if (cfg->headless >= 0) return cfg->headless;
    return cfg->driver || is_automation(cfg);
}

static int effective_wait_ms(const StompConfig *cfg) {
    if (cfg->wait_ms >= 0) return cfg->wait_ms;
    return is_automation(cfg) ? 300 : 0;
}

// Growing string buffer (pure C, shared across all backends).
typedef struct {
    char *s;
    size_t n;
    size_t cap;
    int bad;
} Sb;

static void sb_add(Sb *b, const char *s, size_t n) {
    if (b->bad || n == 0) return;
    if (b->n + n + 1 > b->cap) {
        size_t cap = b->cap ? b->cap : 256;
        while (cap < b->n + n + 1) cap *= 2;
        char *p = (char *) realloc(b->s, cap);
        if (!p) {
            b->bad = 1;
            return;
        }
        b->s = p;
        b->cap = cap;
    }
    memcpy(b->s + b->n, s, n);
    b->n += n;
    b->s[b->n] = '\0';
}

static void sb_put(Sb *b, const char *s) {
    if (s) sb_add(b, s, strlen(s));
}

static void sb_putc(Sb *b, char c) {
    sb_add(b, &c, 1);
}

static void sb_printf(Sb *b, const char *fmt, ...) {
    char tmp[128];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(tmp, sizeof(tmp), fmt, ap);
    va_end(ap);
    if (n < 0) {
        b->bad = 1;
        return;
    }
    if ((size_t) n < sizeof(tmp)) {
        sb_add(b, tmp, (size_t) n);
        return;
    }
    char *big = (char *) malloc((size_t) n + 1);
    if (!big) {
        b->bad = 1;
        return;
    }
    va_start(ap, fmt);
    vsnprintf(big, (size_t) n + 1, fmt, ap);
    va_end(ap);
    sb_add(b, big, (size_t) n);
    free(big);
}

static char *sb_take(Sb *b) {
    if (b->bad) {
        free(b->s);
        b->s = NULL;
        return NULL;
    }
    if (!b->s) {
        char *empty = (char *) malloc(1);
        if (empty) empty[0] = '\0';
        return empty;
    }
    return b->s;
}

// Append a double-quoted JS string literal for s.
static void js_string(Sb *out, const char *s) {
    sb_putc(out, '"');
    for (const unsigned char *p = (const unsigned char *) s; p && *p; p++) {
        if (*p == '"' || *p == '\\') {
            sb_printf(out, "\\%c", *p);
        } else if (*p < 0x20 || *p == '<' || *p == '>') {
            sb_printf(out, "\\u%04x", *p);
        } else if (p[0] == 0xe2 && p[1] == 0x80 && (p[2] == 0xa8 || p[2] == 0xa9)) {
            sb_printf(out, "\\u202%c", p[2] == 0xa8 ? '8' : '9');
            p += 2;
        } else {
            sb_putc(out, (char) *p);
        }
    }
    sb_putc(out, '"');
}

#if defined(STOMP_WV_GTK) || defined(STOMP_WV_WV2) || defined(STOMP_WV_WK)
// User script forwarding console.log/warn/error/info/debug, window.onerror,
// and unhandledrejection to the native host.
static char *build_console_hook_js(const char *post_fn) {
    Sb s = {0};
    sb_put(&s,
           "(function () {\n"
           "  if (window.__stompConsoleHooked) return;\n"
           "  window.__stompConsoleHooked = true;\n"
           "  function post(msg) {\n"
           "    try { ");
    sb_put(&s, post_fn);
    sb_put(&s,
           "(String(msg)); } catch (_) {}\n"
           "  }\n"
           "  function fmt(v) {\n"
           "    if (typeof v === 'string') return v;\n"
           "    if (v instanceof Error) return v.stack || (v.name + ': ' + v.message);\n"
           "    try { return JSON.stringify(v); } catch (_) { return String(v); }\n"
           "  }\n"
           "  ['log', 'info', 'debug', 'warn', 'error'].forEach(function (level) {\n"
           "    var orig = console[level];\n"
           "    if (typeof orig !== 'function') return;\n"
           "    console[level] = function () {\n"
           "      var parts = [];\n"
           "      for (var i = 0; i < arguments.length; i++) parts.push(fmt(arguments[i]));\n"
           "      post('[console.' + level + '] ' + parts.join(' '));\n"
           "      return orig.apply(this, arguments);\n"
           "    };\n"
           "  });\n"
           "  window.addEventListener('error', function (ev) {\n"
           "    var loc = ev.filename ? (' (' + ev.filename + ':' + ev.lineno + ':' + ev.colno + ')') : '';\n"
           "    var detail = (ev.error && ev.error.stack) ? ev.error.stack : (ev.message || 'Script error');\n"
           "    post('[onerror] ' + detail + loc);\n"
           "  });\n"
           "  window.addEventListener('unhandledrejection', function (ev) {\n"
           "    post('[unhandledrejection] ' + fmt(ev.reason));\n"
           "  });\n"
           "})();\n");
    return sb_take(&s);
}

static char *build_selector_js(const char *selector) {
    Sb s = {0};
    sb_put(&s, "Boolean(document.querySelector(");
    js_string(&s, selector);
    sb_put(&s, "))");
    return sb_take(&s);
}

static char *build_eval_expr_js(const char *code) {
    Sb s = {0};
    sb_put(&s, "const __stomp_r = await (\n");
    sb_put(&s, code);
    sb_put(&s, "\n);\nreturn JSON.stringify(__stomp_r === undefined ? null : __stomp_r);\n");
    return sb_take(&s);
}

static char *build_eval_body_js(const char *code) {
    Sb s = {0};
    sb_put(&s, "const __stomp_r = await (async () => {\n");
    sb_put(&s, code);
    sb_put(&s, "\n})();\nreturn JSON.stringify(__stomp_r === undefined ? null : __stomp_r);\n");
    return sb_take(&s);
}
#endif

static void print_usage(FILE *out, const char *prog) {
    fprintf(out,
            "Usage: %s [options]\n"
            "\n"
            "Options:\n"
            "  --url <URL>             Initial URL (default: http://127.0.0.1:8080/)\n"
            "  --width <W>             Window width in pixels (default: 1280)\n"
            "  --height <H>            Window height in pixels (default: 800)\n"
            "  --title <STR>           Initial window title (default: STomp)\n"
            "  --profile <DIR>         Persistent profile directory\n"
            "  --ephemeral             Ephemeral session with no persistent state\n"
            "  --devtools              Enable and open Web Inspector\n"
            "  --screenshot <PATH.png> Capture viewport PNG after load and exit\n"
            "  --eval <JS>             Evaluate JS (supports Promises/async), print JSON, exit\n"
            "  --wait-ms <MS>          Settle delay after load (default: 300 in automation mode)\n"
            "  --wait-selector <CSS>   Wait until document.querySelector(CSS) matches\n"
            "  --timeout-ms <MS>       Automation hard timeout in ms (default: 20000)\n"
            "  --dump-console          Forward console and page errors to stderr\n"
            "  --driver                Persistent newline-delimited JSON-RPC stdio driver mode\n"
            "  --headless              Render offscreen via GtkOffscreenWindow (default for driver/eval/screenshot)\n"
            "  --headful               Force a visible top-level OS window even in driver/automation mode\n"
            "  --enable-native-bridge  Expose window.__stompNative on all top-level origins\n"
            "  -h, --help              Show this help\n",
            prog ? prog : "stomp-webview");
}

static int parse_int_arg(const char *flag, const char *val, int min_val, int *out) {
    if (!val || !val[0]) {
        fprintf(stderr, "stomp-webview: %s requires an integer value\n", flag);
        return 0;
    }
    char *end = NULL;
    long v = strtol(val, &end, 10);
    if (!end || *end != '\0' || v < min_val || v > INT_MAX) {
        fprintf(stderr, "stomp-webview: invalid integer for %s: %s\n", flag, val);
        return 0;
    }
    *out = (int) v;
    return 1;
}

static int parse_args(int argc, char **argv, StompConfig *cfg) {
    memset(cfg, 0, sizeof(*cfg));
    cfg->url = "http://127.0.0.1:8080/";
    cfg->width = 1280;
    cfg->height = 800;
    cfg->title = "STomp";
    cfg->wait_ms = -1;
    cfg->timeout_ms = 20000;
    cfg->headless = -1;

    for (int i = 1; i < argc; i++) {
        const char *arg = argv[i];
        const char *val = NULL;
        const char *eq = strchr(arg, '=');
        char flag_buf[64];
        const char *flag = arg;

        if (strncmp(arg, "--", 2) == 0 && eq != NULL) {
            size_t flen = (size_t) (eq - arg);
            if (flen >= sizeof(flag_buf)) {
                fprintf(stderr, "stomp-webview: unknown option: %s\n", arg);
                return -1;
            }
            memcpy(flag_buf, arg, flen);
            flag_buf[flen] = '\0';
            flag = flag_buf;
            val = eq + 1;
        }

        if (strcmp(flag, "-h") == 0 || strcmp(flag, "--help") == 0) {
            print_usage(stdout, argv[0]);
            return 1;
        } else if (strcmp(flag, "--ephemeral") == 0) {
            cfg->ephemeral = 1;
        } else if (strcmp(flag, "--devtools") == 0) {
            cfg->devtools = 1;
        } else if (strcmp(flag, "--dump-console") == 0) {
            cfg->dump_console = 1;
        } else if (strcmp(flag, "--driver") == 0) {
            cfg->driver = 1;
        } else if (strcmp(flag, "--headless") == 0) {
            cfg->headless = 1;
        } else if (strcmp(flag, "--headful") == 0) {
            cfg->headless = 0;
        } else if (strcmp(flag, "--enable-native-bridge") == 0) {
            cfg->enable_native_bridge = 1;
        } else if (strcmp(flag, "--url") == 0 || strcmp(flag, "--width") == 0 || strcmp(flag, "--height") == 0 ||
                   strcmp(flag, "--title") == 0 || strcmp(flag, "--profile") == 0 || strcmp(flag, "--screenshot") == 0 ||
                   strcmp(flag, "--eval") == 0 || strcmp(flag, "--wait-ms") == 0 || strcmp(flag, "--wait-selector") == 0 ||
                   strcmp(flag, "--timeout-ms") == 0) {
            if (!val) {
                if (i + 1 >= argc) {
                    fprintf(stderr, "stomp-webview: %s requires a value\n", flag);
                    return -1;
                }
                val = argv[++i];
            }
            if (strcmp(flag, "--url") == 0) {
                cfg->url = val;
            } else if (strcmp(flag, "--width") == 0) {
                if (!parse_int_arg(flag, val, 1, &cfg->width)) return -1;
            } else if (strcmp(flag, "--height") == 0) {
                if (!parse_int_arg(flag, val, 1, &cfg->height)) return -1;
            } else if (strcmp(flag, "--title") == 0) {
                cfg->title = val;
            } else if (strcmp(flag, "--profile") == 0) {
                cfg->profile_dir = val;
            } else if (strcmp(flag, "--screenshot") == 0) {
                cfg->screenshot_path = val;
            } else if (strcmp(flag, "--eval") == 0) {
                cfg->eval_js = val;
            } else if (strcmp(flag, "--wait-ms") == 0) {
                if (!parse_int_arg(flag, val, 0, &cfg->wait_ms)) return -1;
            } else if (strcmp(flag, "--wait-selector") == 0) {
                cfg->wait_selector = val;
            } else if (strcmp(flag, "--timeout-ms") == 0) {
                if (!parse_int_arg(flag, val, 1, &cfg->timeout_ms)) return -1;
            }
        } else {
            fprintf(stderr, "stomp-webview: unknown option: %s\n", arg);
            print_usage(stderr, argv[0]);
            return -1;
        }
    }
    return 0;
}

// ---------------------------------------------------------------- Linux (WebKitGTK 4.1)
#if defined(STOMP_WV_GTK)

enum {
    CMD_NONE = 0,
    CMD_GOTO,
    CMD_EVAL,
    CMD_WAIT_SELECTOR,
    CMD_SCREENSHOT,
    CMD_JS_SIMPLE,
    CMD_VIEWPORT
};

typedef struct {
    StompConfig *cfg;
    GtkWidget *window;
    WebKitWebView *view;
    int headless;
    int fullscreen;
    int automation_started;
    int eval_tried_body;
    int done;
    int exit_code;
    guint timeout_id;
    guint wait_id;
    guint poll_id;
    GIOChannel *stdin_ch;
    guint stdin_watch_id;
    Sb stdin_buf;
    GQueue *cmd_queue;
    int stdin_eof;
    int cmd_busy;
    uint64_t cmd_seq;
    int64_t cmd_id;
    int cmd_type;
    int cmd_wait_ms;
    int cmd_eval_tried_body;
    char *cmd_str;
    guint cmd_timeout_id;
    guint cmd_wait_id;
    guint cmd_poll_id;
    StompNativePool *native_pool;
} GtkApp;

static void driver_clear_active(GtkApp *app) {
    if (app->cmd_timeout_id) {
        g_source_remove(app->cmd_timeout_id);
        app->cmd_timeout_id = 0;
    }
    if (app->cmd_wait_id) {
        g_source_remove(app->cmd_wait_id);
        app->cmd_wait_id = 0;
    }
    if (app->cmd_poll_id) {
        g_source_remove(app->cmd_poll_id);
        app->cmd_poll_id = 0;
    }
    free(app->cmd_str);
    app->cmd_str = NULL;
    app->cmd_busy = 0;
    app->cmd_type = CMD_NONE;
    app->cmd_wait_ms = 0;
    app->cmd_eval_tried_body = 0;
    app->cmd_seq++;
}

static void gtk_app_finish(GtkApp *app, int code) {
    if (app->done) return;
    app->done = 1;
    app->exit_code = code;
    if (app->timeout_id) {
        g_source_remove(app->timeout_id);
        app->timeout_id = 0;
    }
    if (app->wait_id) {
        g_source_remove(app->wait_id);
        app->wait_id = 0;
    }
    if (app->poll_id) {
        g_source_remove(app->poll_id);
        app->poll_id = 0;
    }
    if (app->stdin_watch_id) {
        g_source_remove(app->stdin_watch_id);
        app->stdin_watch_id = 0;
    }
    driver_clear_active(app);
    gtk_main_quit();
}

static void json_escape_string(Sb *out, const char *s) {
    sb_putc(out, '"');
    for (const unsigned char *p = (const unsigned char *) s; p && *p; p++) {
        switch (*p) {
            case '"':  sb_put(out, "\\\""); break;
            case '\\': sb_put(out, "\\\\"); break;
            case '\b': sb_put(out, "\\b"); break;
            case '\f': sb_put(out, "\\f"); break;
            case '\n': sb_put(out, "\\n"); break;
            case '\r': sb_put(out, "\\r"); break;
            case '\t': sb_put(out, "\\t"); break;
            default:
                if (*p < 0x20) {
                    sb_printf(out, "\\u%04x", *p);
                } else {
                    sb_putc(out, (char) *p);
                }
                break;
        }
    }
    sb_putc(out, '"');
}

static void driver_emit_sb(Sb *b) {
    char *line = sb_take(b);
    if (!line) return;
    fputs(line, stdout);
    fputc('\n', stdout);
    fflush(stdout);
    free(line);
}

static void driver_send_ok_raw(int64_t id, const char *raw_json) {
    Sb b = {0};
    sb_printf(&b, "{\"id\":%lld,\"ok\":true,\"result\":", (long long) id);
    sb_put(&b, raw_json && raw_json[0] ? raw_json : "null");
    sb_putc(&b, '}');
    driver_emit_sb(&b);
}

static void driver_send_ok_str(int64_t id, const char *s) {
    Sb b = {0};
    sb_printf(&b, "{\"id\":%lld,\"ok\":true,\"result\":", (long long) id);
    json_escape_string(&b, s ? s : "");
    sb_putc(&b, '}');
    driver_emit_sb(&b);
}

static void driver_send_err(int64_t id, int has_id, const char *msg) {
    Sb b = {0};
    if (has_id) {
        sb_printf(&b, "{\"id\":%lld,\"ok\":false,\"error\":", (long long) id);
    } else {
        sb_put(&b, "{\"id\":null,\"ok\":false,\"error\":");
    }
    json_escape_string(&b, msg ? msg : "unknown error");
    sb_putc(&b, '}');
    driver_emit_sb(&b);
}

static void driver_send_ready(int width, int height) {
    Sb b = {0};
    sb_printf(&b, "{\"event\":\"ready\",\"engine\":\"webkit2gtk\",\"width\":%d,\"height\":%d}", width, height);
    driver_emit_sb(&b);
}

static void driver_send_console(const char *level, const char *text) {
    Sb b = {0};
    sb_put(&b, "{\"event\":\"console\",\"level\":");
    json_escape_string(&b, level ? level : "log");
    sb_put(&b, ",\"text\":");
    json_escape_string(&b, text ? text : "");
    sb_putc(&b, '}');
    driver_emit_sb(&b);
}

static void driver_send_pageerror(const char *text) {
    Sb b = {0};
    sb_put(&b, "{\"event\":\"pageerror\",\"text\":");
    json_escape_string(&b, text ? text : "");
    sb_putc(&b, '}');
    driver_emit_sb(&b);
}

static gboolean on_automation_timeout(gpointer user) {
    GtkApp *app = (GtkApp *) user;
    app->timeout_id = 0;
    fprintf(stderr, "stomp-webview: timed out after %d ms\n", app->cfg->timeout_ms);
    gtk_app_finish(app, 124);
    return G_SOURCE_REMOVE;
}

static void on_console_message(WebKitUserContentManager *mgr, WebKitJavascriptResult *res, gpointer user) {
    (void) mgr;
    GtkApp *app = (GtkApp *) user;
    JSCValue *val = webkit_javascript_result_get_js_value(res);
    if (!val) return;
    char *str = jsc_value_to_string(val);
    if (!str) return;
    if (app && app->cfg->driver) {
        if (strncmp(str, "[console.warn] ", 15) == 0) {
            driver_send_console("warn", str + 15);
        } else if (strncmp(str, "[console.error] ", 16) == 0) {
            driver_send_console("error", str + 16);
        } else if (strncmp(str, "[console.log] ", 14) == 0) {
            driver_send_console("log", str + 14);
        } else if (strncmp(str, "[console.info] ", 15) == 0) {
            driver_send_console("log", str + 15);
        } else if (strncmp(str, "[console.debug] ", 16) == 0) {
            driver_send_console("log", str + 16);
        } else if (strncmp(str, "[onerror] ", 10) == 0) {
            driver_send_pageerror(str + 10);
        } else if (strncmp(str, "[unhandledrejection] ", 21) == 0) {
            driver_send_pageerror(str + 21);
        } else {
            driver_send_console("log", str);
        }
        if (app->cfg->dump_console) {
            fprintf(stderr, "%s\n", str);
            fflush(stderr);
        }
    } else {
        fprintf(stderr, "%s\n", str);
        fflush(stderr);
    }
    g_free(str);
}

static void on_title_changed(GObject *obj, GParamSpec *pspec, gpointer user) {
    (void) pspec;
    GtkApp *app = (GtkApp *) user;
    if (app->headless) return;
    const char *title = webkit_web_view_get_title(WEBKIT_WEB_VIEW(obj));
    if (title && title[0]) {
        gtk_window_set_title(GTK_WINDOW(app->window), title);
    } else if (app->cfg->title) {
        gtk_window_set_title(GTK_WINDOW(app->window), app->cfg->title);
    }
}

static gboolean on_window_state(GtkWidget *w, GdkEventWindowState *ev, gpointer user) {
    (void) w;
    GtkApp *app = (GtkApp *) user;
    app->fullscreen = (ev->new_window_state & GDK_WINDOW_STATE_FULLSCREEN) != 0;
    return FALSE;
}

static gboolean on_button_press(GtkWidget *w, GdkEventButton *ev, gpointer user) {
    (void) w;
    GtkApp *app = (GtkApp *) user;
    if (ev->type == GDK_BUTTON_PRESS) {
        if (ev->button == 8) {
            if (webkit_web_view_can_go_back(app->view)) webkit_web_view_go_back(app->view);
            return TRUE;
        }
        if (ev->button == 9) {
            if (webkit_web_view_can_go_forward(app->view)) webkit_web_view_go_forward(app->view);
            return TRUE;
        }
    }
    return FALSE;
}

static gboolean on_key_press(GtkWidget *w, GdkEventKey *ev, gpointer user) {
    (void) w;
    GtkApp *app = (GtkApp *) user;
    const guint mods = ev->state & (GDK_CONTROL_MASK | GDK_MOD1_MASK | GDK_SHIFT_MASK);
    const gboolean ctrl = (mods & GDK_CONTROL_MASK) != 0;
    const gboolean alt = (mods & GDK_MOD1_MASK) != 0;
    const gboolean shift = (mods & GDK_SHIFT_MASK) != 0;

    if (alt && !ctrl && !shift && ev->keyval == GDK_KEY_Left) {
        if (webkit_web_view_can_go_back(app->view)) webkit_web_view_go_back(app->view);
        return TRUE;
    }
    if (alt && !ctrl && !shift && ev->keyval == GDK_KEY_Right) {
        if (webkit_web_view_can_go_forward(app->view)) webkit_web_view_go_forward(app->view);
        return TRUE;
    }
    if (!ctrl && !alt && !shift && ev->keyval == GDK_KEY_F5) {
        webkit_web_view_reload(app->view);
        return TRUE;
    }
    if (ctrl && !alt && !shift && (ev->keyval == GDK_KEY_r || ev->keyval == GDK_KEY_R)) {
        webkit_web_view_reload(app->view);
        return TRUE;
    }
    if (ctrl && !alt && shift && (ev->keyval == GDK_KEY_r || ev->keyval == GDK_KEY_R)) {
        webkit_web_view_reload_bypass_cache(app->view);
        return TRUE;
    }
    if ((!ctrl && !alt && !shift && ev->keyval == GDK_KEY_F12) ||
        (ctrl && !alt && shift && (ev->keyval == GDK_KEY_i || ev->keyval == GDK_KEY_I))) {
        webkit_web_inspector_show(webkit_web_view_get_inspector(app->view));
        return TRUE;
    }
    if (!ctrl && !alt && !shift && ev->keyval == GDK_KEY_F11) {
        if (app->fullscreen) gtk_window_unfullscreen(GTK_WINDOW(app->window));
        else gtk_window_fullscreen(GTK_WINDOW(app->window));
        return TRUE;
    }
    if (ctrl && !alt && (ev->keyval == GDK_KEY_equal || ev->keyval == GDK_KEY_plus || ev->keyval == GDK_KEY_KP_Add)) {
        gdouble z = webkit_web_view_get_zoom_level(app->view);
        if (z < 5.0) webkit_web_view_set_zoom_level(app->view, z + 0.1);
        return TRUE;
    }
    if (ctrl && !alt && (ev->keyval == GDK_KEY_minus || ev->keyval == GDK_KEY_underscore || ev->keyval == GDK_KEY_KP_Subtract)) {
        gdouble z = webkit_web_view_get_zoom_level(app->view);
        if (z > 0.25) webkit_web_view_set_zoom_level(app->view, z - 0.1);
        return TRUE;
    }
    if (ctrl && !alt && (ev->keyval == GDK_KEY_0 || ev->keyval == GDK_KEY_KP_0)) {
        webkit_web_view_set_zoom_level(app->view, 1.0);
        return TRUE;
    }
    return FALSE;
}

static GtkWidget *on_create_view(WebKitWebView *view, WebKitNavigationAction *action, gpointer user) {
    (void) user;
    WebKitURIRequest *req = action ? webkit_navigation_action_get_request(action) : NULL;
    const char *uri = req ? webkit_uri_request_get_uri(req) : NULL;
    if (uri && uri[0]) webkit_web_view_load_uri(view, uri);
    return NULL;
}

// Forward declarations for automation pipeline: settle -> wait-selector -> eval -> screenshot.
static void run_screenshot_step(GtkApp *app);
static void run_eval_step(GtkApp *app, int use_body);

static void on_snapshot_ready(GObject *src, GAsyncResult *res, gpointer user) {
    GtkApp *app = (GtkApp *) user;
    if (app->done) return;

    GError *err = NULL;
    cairo_surface_t *surface = webkit_web_view_get_snapshot_finish(WEBKIT_WEB_VIEW(src), res, &err);
    if (!surface && app->headless && GTK_IS_OFFSCREEN_WINDOW(app->window)) {
        cairo_surface_t *off = gtk_offscreen_window_get_surface(GTK_OFFSCREEN_WINDOW(app->window));
        if (off) {
            surface = cairo_surface_reference(off);
            if (err) {
                g_error_free(err);
                err = NULL;
            }
        }
    }
    if (!surface) {
        fprintf(stderr, "stomp-webview: snapshot failed: %s\n", err ? err->message : "unknown error");
        if (err) g_error_free(err);
        gtk_app_finish(app, 1);
        return;
    }

    cairo_status_t st = cairo_surface_write_to_png(surface, app->cfg->screenshot_path);
    int w = cairo_image_surface_get_width(surface);
    int h = cairo_image_surface_get_height(surface);
    cairo_surface_destroy(surface);

    if (st != CAIRO_STATUS_SUCCESS) {
        fprintf(stderr, "stomp-webview: failed to write PNG %s: %s\n", app->cfg->screenshot_path,
                cairo_status_to_string(st));
        gtk_app_finish(app, 1);
        return;
    }

    FILE *status_out = app->cfg->eval_js ? stderr : stdout;
    fprintf(status_out, "screenshot: %s (%dx%d)\n", app->cfg->screenshot_path, w, h);
    fflush(status_out);
    gtk_app_finish(app, 0);
}

static void run_screenshot_step(GtkApp *app) {
    if (app->done) return;
    if (!app->cfg->screenshot_path) {
        gtk_app_finish(app, 0);
        return;
    }
    webkit_web_view_get_snapshot(app->view, WEBKIT_SNAPSHOT_REGION_VISIBLE, WEBKIT_SNAPSHOT_OPTIONS_NONE, NULL,
                                 on_snapshot_ready, app);
}

static void on_eval_ready(GObject *src, GAsyncResult *res, gpointer user) {
    GtkApp *app = (GtkApp *) user;
    if (app->done) return;

    GError *err = NULL;
    JSCValue *val = webkit_web_view_call_async_javascript_function_finish(WEBKIT_WEB_VIEW(src), res, &err);
    if (!val) {
        const char *msg = err ? err->message : "unknown error";
        if (!app->eval_tried_body && err && strstr(msg, "SyntaxError") != NULL) {
            g_error_free(err);
            app->eval_tried_body = 1;
            run_eval_step(app, 1);
            return;
        }
        fprintf(stderr, "stomp-webview: eval failed: %s\n", msg);
        if (err) g_error_free(err);
        gtk_app_finish(app, 1);
        return;
    }

    if (jsc_value_is_string(val)) {
        char *json = jsc_value_to_string(val);
        fprintf(stdout, "%s\n", json ? json : "null");
        g_free(json);
    } else if (jsc_value_is_null(val) || jsc_value_is_undefined(val)) {
        fprintf(stdout, "null\n");
    } else {
        char *json = jsc_value_to_json(val, 0);
        fprintf(stdout, "%s\n", json ? json : "null");
        g_free(json);
    }
    fflush(stdout);
    g_object_unref(val);

    run_screenshot_step(app);
}

static void run_eval_step(GtkApp *app, int use_body) {
    if (app->done) return;
    if (!app->cfg->eval_js) {
        run_screenshot_step(app);
        return;
    }
    char *body = use_body ? build_eval_body_js(app->cfg->eval_js) : build_eval_expr_js(app->cfg->eval_js);
    if (!body) {
        fprintf(stderr, "stomp-webview: out of memory building eval script\n");
        gtk_app_finish(app, 1);
        return;
    }
    webkit_web_view_call_async_javascript_function(app->view, body, -1, NULL, NULL, NULL, NULL, on_eval_ready, app);
    free(body);
}

static gboolean poll_selector_tick(gpointer user);

static void on_selector_checked(GObject *src, GAsyncResult *res, gpointer user) {
    GtkApp *app = (GtkApp *) user;
    if (app->done) return;

    GError *err = NULL;
    JSCValue *val = webkit_web_view_evaluate_javascript_finish(WEBKIT_WEB_VIEW(src), res, &err);
    gboolean found = FALSE;
    if (val) {
        found = jsc_value_is_boolean(val) && jsc_value_to_boolean(val);
        g_object_unref(val);
    }
    if (err) g_error_free(err);

    if (found) {
        run_eval_step(app, 0);
    } else {
        app->poll_id = g_timeout_add(50, poll_selector_tick, app);
    }
}

static gboolean poll_selector_tick(gpointer user) {
    GtkApp *app = (GtkApp *) user;
    app->poll_id = 0;
    if (app->done) return G_SOURCE_REMOVE;

    char *script = build_selector_js(app->cfg->wait_selector);
    if (!script) {
        fprintf(stderr, "stomp-webview: out of memory building selector check\n");
        gtk_app_finish(app, 1);
        return G_SOURCE_REMOVE;
    }
    webkit_web_view_evaluate_javascript(app->view, script, -1, NULL, NULL, NULL, on_selector_checked, app);
    free(script);
    return G_SOURCE_REMOVE;
}

static gboolean on_settle_done(gpointer user) {
    GtkApp *app = (GtkApp *) user;
    app->wait_id = 0;
    if (app->done) return G_SOURCE_REMOVE;

    if (app->cfg->wait_selector && app->cfg->wait_selector[0]) {
        poll_selector_tick(app);
    } else {
        run_eval_step(app, 0);
    }
    return G_SOURCE_REMOVE;
}

// ---------------------------------------------------------------- --driver JSON-RPC mode

typedef struct {
    int has_id;
    int64_t id;
    char *cmd;
    char *url;
    char *js;
    char *selector;
    char *value;
    char *key;
    char *path;
    int has_wait_ms;
    int wait_ms;
    int has_timeout_ms;
    int timeout_ms;
    int has_width;
    int width;
    int has_height;
    int height;
} DriverCmd;

typedef struct {
    GtkApp *app;
    uint64_t seq;
} CmdCtx;

static void driver_cmd_free(DriverCmd *c) {
    free(c->cmd);
    free(c->url);
    free(c->js);
    free(c->selector);
    free(c->value);
    free(c->key);
    free(c->path);
    memset(c, 0, sizeof(*c));
}

static void json_skip_ws(const char **p) {
    while (**p == ' ' || **p == '\t' || **p == '\r' || **p == '\n') (*p)++;
}

static int json_hex_val(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int json_parse_hex4(const char *p, uint32_t *out) {
    uint32_t v = 0;
    for (int i = 0; i < 4; i++) {
        int h = json_hex_val(p[i]);
        if (h < 0) return 0;
        v = (v << 4) | (uint32_t) h;
    }
    *out = v;
    return 1;
}

static void sb_put_utf8(Sb *b, uint32_t cp) {
    char buf[4];
    if (cp < 0x80) {
        buf[0] = (char) cp;
        sb_add(b, buf, 1);
    } else if (cp < 0x800) {
        buf[0] = (char) (0xc0 | (cp >> 6));
        buf[1] = (char) (0x80 | (cp & 0x3f));
        sb_add(b, buf, 2);
    } else if (cp < 0x10000) {
        buf[0] = (char) (0xe0 | (cp >> 12));
        buf[1] = (char) (0x80 | ((cp >> 6) & 0x3f));
        buf[2] = (char) (0x80 | (cp & 0x3f));
        sb_add(b, buf, 3);
    } else if (cp <= 0x10ffff) {
        buf[0] = (char) (0xf0 | (cp >> 18));
        buf[1] = (char) (0x80 | ((cp >> 12) & 0x3f));
        buf[2] = (char) (0x80 | ((cp >> 6) & 0x3f));
        buf[3] = (char) (0x80 | (cp & 0x3f));
        sb_add(b, buf, 4);
    }
}

static int json_parse_string(const char **pp, char **out) {
    const char *p = *pp;
    if (*p != '"') return 0;
    p++;
    Sb b = {0};
    while (*p && *p != '"') {
        if ((unsigned char) *p < 0x20) {
            free(b.s);
            return 0;
        }
        if (*p == '\\') {
            p++;
            switch (*p) {
                case '"':  sb_putc(&b, '"'); p++; break;
                case '\\': sb_putc(&b, '\\'); p++; break;
                case '/':  sb_putc(&b, '/'); p++; break;
                case 'b':  sb_putc(&b, '\b'); p++; break;
                case 'f':  sb_putc(&b, '\f'); p++; break;
                case 'n':  sb_putc(&b, '\n'); p++; break;
                case 'r':  sb_putc(&b, '\r'); p++; break;
                case 't':  sb_putc(&b, '\t'); p++; break;
                case 'u': {
                    p++;
                    uint32_t cp = 0;
                    if (!json_parse_hex4(p, &cp)) {
                        free(b.s);
                        return 0;
                    }
                    p += 4;
                    if (cp >= 0xd800 && cp <= 0xdbff && p[0] == '\\' && p[1] == 'u') {
                        uint32_t lo = 0;
                        if (json_parse_hex4(p + 2, &lo) && lo >= 0xdc00 && lo <= 0xdfff) {
                            cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
                            p += 6;
                        }
                    }
                    sb_put_utf8(&b, cp);
                    break;
                }
                default:
                    free(b.s);
                    return 0;
            }
        } else {
            sb_putc(&b, *p++);
        }
    }
    if (*p != '"') {
        free(b.s);
        return 0;
    }
    p++;
    char *s = sb_take(&b);
    if (!s) return 0;
    *pp = p;
    if (out) {
        *out = s;
    } else {
        free(s);
    }
    return 1;
}

static int json_parse_int64(const char **pp, int64_t *out) {
    const char *p = *pp;
    char *end = NULL;
    if (*p != '-' && !isdigit((unsigned char) *p)) return 0;
    long long v = strtoll(p, &end, 10);
    if (!end || end == p) return 0;
    if (*end == '.' || *end == 'e' || *end == 'E') {
        double dv = strtod(p, &end);
        v = (long long) dv;
    }
    *pp = end;
    *out = (int64_t) v;
    return 1;
}

static int json_skip_value(const char **pp, int depth) {
    if (depth > 64) return 0;
    json_skip_ws(pp);
    const char *p = *pp;
    if (*p == '"') {
        return json_parse_string(pp, NULL);
    }
    if (*p == '{') {
        p++;
        *pp = p;
        json_skip_ws(pp);
        if (**pp == '}') {
            (*pp)++;
            return 1;
        }
        for (;;) {
            json_skip_ws(pp);
            if (!json_parse_string(pp, NULL)) return 0;
            json_skip_ws(pp);
            if (**pp != ':') return 0;
            (*pp)++;
            if (!json_skip_value(pp, depth + 1)) return 0;
            json_skip_ws(pp);
            if (**pp == ',') {
                (*pp)++;
            } else if (**pp == '}') {
                (*pp)++;
                return 1;
            } else {
                return 0;
            }
        }
    }
    if (*p == '[') {
        p++;
        *pp = p;
        json_skip_ws(pp);
        if (**pp == ']') {
            (*pp)++;
            return 1;
        }
        for (;;) {
            if (!json_skip_value(pp, depth + 1)) return 0;
            json_skip_ws(pp);
            if (**pp == ',') {
                (*pp)++;
            } else if (**pp == ']') {
                (*pp)++;
                return 1;
            } else {
                return 0;
            }
        }
    }
    if (strncmp(p, "true", 4) == 0) {
        *pp = p + 4;
        return 1;
    }
    if (strncmp(p, "false", 5) == 0) {
        *pp = p + 5;
        return 1;
    }
    if (strncmp(p, "null", 4) == 0) {
        *pp = p + 4;
        return 1;
    }
    if (*p == '-' || isdigit((unsigned char) *p)) {
        char *end = NULL;
        (void) strtod(p, &end);
        if (!end || end == p) return 0;
        *pp = end;
        return 1;
    }
    return 0;
}

static int parse_driver_cmd(const char *line, DriverCmd *out) {
    memset(out, 0, sizeof(*out));
    const char *p = line;
    json_skip_ws(&p);
    if (*p != '{') return 0;
    p++;
    json_skip_ws(&p);
    if (*p == '}') return 1;

    for (;;) {
        json_skip_ws(&p);
        char *key = NULL;
        if (!json_parse_string(&p, &key)) {
            driver_cmd_free(out);
            return 0;
        }
        json_skip_ws(&p);
        if (*p != ':') {
            free(key);
            driver_cmd_free(out);
            return 0;
        }
        p++;
        json_skip_ws(&p);

        int ok = 1;
        if (strcmp(key, "id") == 0) {
            int64_t v = 0;
            ok = json_parse_int64(&p, &v);
            if (ok) {
                out->has_id = 1;
                out->id = v;
            }
        } else if (strcmp(key, "cmd") == 0) {
            free(out->cmd);
            out->cmd = NULL;
            ok = json_parse_string(&p, &out->cmd);
        } else if (strcmp(key, "url") == 0) {
            free(out->url);
            out->url = NULL;
            ok = json_parse_string(&p, &out->url);
        } else if (strcmp(key, "js") == 0) {
            free(out->js);
            out->js = NULL;
            ok = json_parse_string(&p, &out->js);
        } else if (strcmp(key, "selector") == 0) {
            free(out->selector);
            out->selector = NULL;
            if (strncmp(p, "null", 4) == 0) {
                p += 4;
            } else {
                ok = json_parse_string(&p, &out->selector);
            }
        } else if (strcmp(key, "value") == 0) {
            free(out->value);
            out->value = NULL;
            ok = json_parse_string(&p, &out->value);
        } else if (strcmp(key, "key") == 0) {
            free(out->key);
            out->key = NULL;
            ok = json_parse_string(&p, &out->key);
        } else if (strcmp(key, "path") == 0) {
            free(out->path);
            out->path = NULL;
            ok = json_parse_string(&p, &out->path);
        } else if (strcmp(key, "waitMs") == 0) {
            int64_t v = 0;
            ok = json_parse_int64(&p, &v);
            if (ok) {
                out->has_wait_ms = 1;
                out->wait_ms = v < 0 ? 0 : (v > INT_MAX ? INT_MAX : (int) v);
            }
        } else if (strcmp(key, "timeoutMs") == 0) {
            int64_t v = 0;
            ok = json_parse_int64(&p, &v);
            if (ok) {
                out->has_timeout_ms = 1;
                out->timeout_ms = v < 1 ? 1 : (v > INT_MAX ? INT_MAX : (int) v);
            }
        } else if (strcmp(key, "width") == 0) {
            int64_t v = 0;
            ok = json_parse_int64(&p, &v);
            if (ok) {
                out->has_width = 1;
                out->width = v < 0 ? 0 : (v > INT_MAX ? INT_MAX : (int) v);
            }
        } else if (strcmp(key, "height") == 0) {
            int64_t v = 0;
            ok = json_parse_int64(&p, &v);
            if (ok) {
                out->has_height = 1;
                out->height = v < 0 ? 0 : (v > INT_MAX ? INT_MAX : (int) v);
            }
        } else {
            ok = json_skip_value(&p, 0);
        }
        free(key);
        if (!ok) {
            driver_cmd_free(out);
            return 0;
        }
        json_skip_ws(&p);
        if (*p == ',') {
            p++;
        } else if (*p == '}') {
            p++;
            break;
        } else {
            driver_cmd_free(out);
            return 0;
        }
    }
    return 1;
}

static void driver_pump_queue(GtkApp *app);

static gboolean on_driver_cmd_timeout(gpointer user) {
    GtkApp *app = (GtkApp *) user;
    app->cmd_timeout_id = 0;
    if (app->done || !app->cmd_busy) return G_SOURCE_REMOVE;

    int64_t id = app->cmd_id;
    int type = app->cmd_type;
    if (type == CMD_GOTO) {
        webkit_web_view_stop_loading(app->view);
    }
    driver_clear_active(app);
    const char *msg = "command timed out";
    if (type == CMD_GOTO) msg = "goto timed out";
    else if (type == CMD_EVAL) msg = "eval timed out";
    else if (type == CMD_WAIT_SELECTOR) msg = "waitSelector timed out";
    else if (type == CMD_SCREENSHOT) msg = "screenshot timed out";
    driver_send_err(id, 1, msg);
    driver_pump_queue(app);
    return G_SOURCE_REMOVE;
}

static int looks_like_statement_body(const char *js) {
    if (!js) return 0;
    while (*js && isspace((unsigned char) *js)) js++;
    static const char *const kws[] = {
        "return", "const", "let", "var", "if", "for", "while", "try", "throw", "switch", "do"
    };
    for (size_t i = 0; i < sizeof(kws) / sizeof(kws[0]); i++) {
        size_t len = strlen(kws[i]);
        if (strncmp(js, kws[i], len) == 0) {
            unsigned char next = (unsigned char) js[len];
            if (next == '\0' || isspace(next) || next == '(' || next == '{' || next == ';') {
                return 1;
            }
        }
    }
    return 0;
}

static gboolean on_driver_viewport_done(gpointer user) {
    GtkApp *app = (GtkApp *) user;
    app->cmd_wait_id = 0;
    if (app->done || !app->cmd_busy || app->cmd_type != CMD_VIEWPORT) return G_SOURCE_REMOVE;
    int64_t id = app->cmd_id;
    int w = app->cfg->width;
    int h = app->cfg->height;
    Sb out = {0};
    sb_printf(&out, "{\"width\":%d,\"height\":%d}", w, h);
    char *raw = sb_take(&out);
    driver_clear_active(app);
    driver_send_ok_raw(id, raw ? raw : "null");
    free(raw);
    driver_pump_queue(app);
    return G_SOURCE_REMOVE;
}

static gboolean on_driver_goto_settle(gpointer user) {
    GtkApp *app = (GtkApp *) user;
    app->cmd_wait_id = 0;
    if (app->done || !app->cmd_busy || app->cmd_type != CMD_GOTO) return G_SOURCE_REMOVE;

    int64_t id = app->cmd_id;
    const char *uri = webkit_web_view_get_uri(app->view);
    const char *title = webkit_web_view_get_title(app->view);
    Sb res = {0};
    sb_put(&res, "{\"url\":");
    json_escape_string(&res, uri ? uri : "");
    sb_put(&res, ",\"title\":");
    json_escape_string(&res, title ? title : "");
    sb_putc(&res, '}');
    char *raw = sb_take(&res);
    driver_clear_active(app);
    driver_send_ok_raw(id, raw ? raw : "{\"url\":\"\",\"title\":\"\"}");
    free(raw);
    driver_pump_queue(app);
    return G_SOURCE_REMOVE;
}

static void driver_run_eval(GtkApp *app, int use_body);

static void on_driver_eval_ready(GObject *src, GAsyncResult *res, gpointer user) {
    CmdCtx *ctx = (CmdCtx *) user;
    GtkApp *app = ctx->app;
    uint64_t seq = ctx->seq;
    free(ctx);

    GError *err = NULL;
    JSCValue *val = webkit_web_view_call_async_javascript_function_finish(WEBKIT_WEB_VIEW(src), res, &err);
    if (app->done || !app->cmd_busy || app->cmd_type != CMD_EVAL || seq != app->cmd_seq) {
        if (val) g_object_unref(val);
        if (err) g_error_free(err);
        return;
    }

    if (!val) {
        const char *msg = err ? err->message : "eval failed";
        if (!app->cmd_eval_tried_body && err && strstr(msg, "SyntaxError") != NULL) {
            g_error_free(err);
            app->cmd_eval_tried_body = 1;
            driver_run_eval(app, 1);
            return;
        }
        int64_t id = app->cmd_id;
        char *copy = g_strdup(msg);
        if (err) g_error_free(err);
        driver_clear_active(app);
        driver_send_err(id, 1, copy ? copy : "eval failed");
        g_free(copy);
        driver_pump_queue(app);
        return;
    }

    int64_t id = app->cmd_id;
    char *json = NULL;
    if (jsc_value_is_string(val)) {
        json = jsc_value_to_string(val);
    } else if (!jsc_value_is_null(val) && !jsc_value_is_undefined(val)) {
        json = jsc_value_to_json(val, 0);
    }
    g_object_unref(val);

    driver_clear_active(app);
    driver_send_ok_raw(id, json ? json : "null");
    g_free(json);
    driver_pump_queue(app);
}

static void driver_run_eval(GtkApp *app, int use_body) {
    char *body = use_body ? build_eval_body_js(app->cmd_str) : build_eval_expr_js(app->cmd_str);
    if (!body) {
        int64_t id = app->cmd_id;
        driver_clear_active(app);
        driver_send_err(id, 1, "out of memory building eval script");
        driver_pump_queue(app);
        return;
    }
    CmdCtx *ctx = (CmdCtx *) malloc(sizeof(CmdCtx));
    if (!ctx) {
        free(body);
        int64_t id = app->cmd_id;
        driver_clear_active(app);
        driver_send_err(id, 1, "out of memory");
        driver_pump_queue(app);
        return;
    }
    ctx->app = app;
    ctx->seq = app->cmd_seq;
    webkit_web_view_call_async_javascript_function(app->view, body, -1, NULL, NULL, NULL, NULL, on_driver_eval_ready,
                                                   ctx);
    free(body);
}

static void on_driver_js_simple_ready(GObject *src, GAsyncResult *res, gpointer user) {
    CmdCtx *ctx = (CmdCtx *) user;
    GtkApp *app = ctx->app;
    uint64_t seq = ctx->seq;
    free(ctx);

    GError *err = NULL;
    JSCValue *val = webkit_web_view_call_async_javascript_function_finish(WEBKIT_WEB_VIEW(src), res, &err);
    if (app->done || !app->cmd_busy || app->cmd_type != CMD_JS_SIMPLE || seq != app->cmd_seq) {
        if (val) g_object_unref(val);
        if (err) g_error_free(err);
        return;
    }

    int64_t id = app->cmd_id;
    if (!val) {
        char *copy = g_strdup(err ? err->message : "script error");
        if (err) g_error_free(err);
        driver_clear_active(app);
        driver_send_err(id, 1, copy ? copy : "script error");
        g_free(copy);
        driver_pump_queue(app);
        return;
    }

    char *json = NULL;
    if (jsc_value_is_string(val)) {
        json = jsc_value_to_string(val);
    } else if (!jsc_value_is_null(val) && !jsc_value_is_undefined(val)) {
        json = jsc_value_to_json(val, 0);
    }
    g_object_unref(val);

    driver_clear_active(app);
    driver_send_ok_raw(id, json ? json : "null");
    g_free(json);
    driver_pump_queue(app);
}

static void driver_start_js_simple(GtkApp *app, int64_t id, const char *body, int timeout_ms) {
    app->cmd_busy = 1;
    app->cmd_id = id;
    app->cmd_type = CMD_JS_SIMPLE;
    app->cmd_timeout_id = g_timeout_add((guint) timeout_ms, on_driver_cmd_timeout, app);

    CmdCtx *ctx = (CmdCtx *) malloc(sizeof(CmdCtx));
    if (!ctx) {
        driver_clear_active(app);
        driver_send_err(id, 1, "out of memory");
        driver_pump_queue(app);
        return;
    }
    ctx->app = app;
    ctx->seq = app->cmd_seq;
    webkit_web_view_call_async_javascript_function(app->view, body, -1, NULL, NULL, NULL, NULL,
                                                   on_driver_js_simple_ready, ctx);
}

static gboolean driver_poll_selector_tick(gpointer user);

static void on_driver_selector_checked(GObject *src, GAsyncResult *res, gpointer user) {
    CmdCtx *ctx = (CmdCtx *) user;
    GtkApp *app = ctx->app;
    uint64_t seq = ctx->seq;
    free(ctx);

    GError *err = NULL;
    JSCValue *val = webkit_web_view_evaluate_javascript_finish(WEBKIT_WEB_VIEW(src), res, &err);
    gboolean found = FALSE;
    if (val) {
        found = jsc_value_is_boolean(val) && jsc_value_to_boolean(val);
        g_object_unref(val);
    }
    if (err) g_error_free(err);

    if (app->done || !app->cmd_busy || app->cmd_type != CMD_WAIT_SELECTOR || seq != app->cmd_seq) {
        return;
    }

    if (found) {
        int64_t id = app->cmd_id;
        driver_clear_active(app);
        driver_send_ok_raw(id, "true");
        driver_pump_queue(app);
    } else {
        app->cmd_poll_id = g_timeout_add(50, driver_poll_selector_tick, app);
    }
}

static gboolean driver_poll_selector_tick(gpointer user) {
    GtkApp *app = (GtkApp *) user;
    app->cmd_poll_id = 0;
    if (app->done || !app->cmd_busy || app->cmd_type != CMD_WAIT_SELECTOR) return G_SOURCE_REMOVE;

    char *script = build_selector_js(app->cmd_str);
    if (!script) {
        int64_t id = app->cmd_id;
        driver_clear_active(app);
        driver_send_err(id, 1, "out of memory");
        driver_pump_queue(app);
        return G_SOURCE_REMOVE;
    }
    CmdCtx *ctx = (CmdCtx *) malloc(sizeof(CmdCtx));
    if (!ctx) {
        free(script);
        int64_t id = app->cmd_id;
        driver_clear_active(app);
        driver_send_err(id, 1, "out of memory");
        driver_pump_queue(app);
        return G_SOURCE_REMOVE;
    }
    ctx->app = app;
    ctx->seq = app->cmd_seq;
    webkit_web_view_evaluate_javascript(app->view, script, -1, NULL, NULL, NULL, on_driver_selector_checked, ctx);
    free(script);
    return G_SOURCE_REMOVE;
}

static void on_driver_snapshot_ready(GObject *src, GAsyncResult *res, gpointer user) {
    CmdCtx *ctx = (CmdCtx *) user;
    GtkApp *app = ctx->app;
    uint64_t seq = ctx->seq;
    free(ctx);

    GError *err = NULL;
    cairo_surface_t *surface = webkit_web_view_get_snapshot_finish(WEBKIT_WEB_VIEW(src), res, &err);
    if (app->done || !app->cmd_busy || app->cmd_type != CMD_SCREENSHOT || seq != app->cmd_seq) {
        if (surface) cairo_surface_destroy(surface);
        if (err) g_error_free(err);
        return;
    }
    if (!surface && app->headless && GTK_IS_OFFSCREEN_WINDOW(app->window)) {
        cairo_surface_t *off = gtk_offscreen_window_get_surface(GTK_OFFSCREEN_WINDOW(app->window));
        if (off) {
            surface = cairo_surface_reference(off);
            if (err) {
                g_error_free(err);
                err = NULL;
            }
        }
    }

    int64_t id = app->cmd_id;
    if (!surface) {
        char *copy = g_strdup(err ? err->message : "snapshot failed");
        if (err) g_error_free(err);
        driver_clear_active(app);
        driver_send_err(id, 1, copy ? copy : "snapshot failed");
        g_free(copy);
        driver_pump_queue(app);
        return;
    }

    const char *path = app->cmd_str;
    cairo_status_t st = cairo_surface_write_to_png(surface, path);
    int w = cairo_image_surface_get_width(surface);
    int h = cairo_image_surface_get_height(surface);
    cairo_surface_destroy(surface);

    if (st != CAIRO_STATUS_SUCCESS) {
        Sb emsg = {0};
        sb_printf(&emsg, "failed to write PNG %s: %s", path ? path : "", cairo_status_to_string(st));
        char *err_s = sb_take(&emsg);
        driver_clear_active(app);
        driver_send_err(id, 1, err_s ? err_s : "failed to write PNG");
        free(err_s);
        driver_pump_queue(app);
        return;
    }

    Sb out = {0};
    sb_put(&out, "{\"path\":");
    json_escape_string(&out, path ? path : "");
    sb_printf(&out, ",\"width\":%d,\"height\":%d}", w, h);
    char *raw = sb_take(&out);
    driver_clear_active(app);
    driver_send_ok_raw(id, raw ? raw : "null");
    free(raw);
    driver_pump_queue(app);
}

static void driver_execute_line(GtkApp *app, const char *line) {
    DriverCmd c;
    if (!parse_driver_cmd(line, &c)) {
        driver_send_err(0, 0, "invalid JSON command");
        return;
    }
    if (!c.has_id || !c.cmd || !c.cmd[0]) {
        driver_send_err(c.id, c.has_id, "command requires integer id and string cmd");
        driver_cmd_free(&c);
        return;
    }

    int64_t id = c.id;
    if (strcmp(c.cmd, "goto") == 0) {
        if (!c.url || !c.url[0]) {
            driver_send_err(id, 1, "goto requires url");
            driver_cmd_free(&c);
            return;
        }
        int timeout_ms = c.has_timeout_ms ? c.timeout_ms : 20000;
        int wait_ms = c.has_wait_ms ? c.wait_ms : 0;
        app->cmd_busy = 1;
        app->cmd_id = id;
        app->cmd_type = CMD_GOTO;
        app->cmd_wait_ms = wait_ms;
        app->cmd_timeout_id = g_timeout_add((guint) timeout_ms, on_driver_cmd_timeout, app);
        webkit_web_view_load_uri(app->view, c.url);
    } else if (strcmp(c.cmd, "eval") == 0) {
        if (!c.js) {
            driver_send_err(id, 1, "eval requires js");
            driver_cmd_free(&c);
            return;
        }
        int timeout_ms = c.has_timeout_ms ? c.timeout_ms : 15000;
        app->cmd_busy = 1;
        app->cmd_id = id;
        app->cmd_type = CMD_EVAL;
        int start_body = looks_like_statement_body(c.js);
        app->cmd_eval_tried_body = start_body;
        app->cmd_str = strdup(c.js);
        if (!app->cmd_str) {
            driver_clear_active(app);
            driver_send_err(id, 1, "out of memory");
            driver_cmd_free(&c);
            return;
        }
        app->cmd_timeout_id = g_timeout_add((guint) timeout_ms, on_driver_cmd_timeout, app);
        driver_run_eval(app, start_body);
    } else if (strcmp(c.cmd, "click") == 0) {
        if (!c.selector || !c.selector[0]) {
            driver_send_err(id, 1, "click requires selector");
            driver_cmd_free(&c);
            return;
        }
        Sb js = {0};
        sb_put(&js, "const sel = ");
        js_string(&js, c.selector);
        sb_put(&js,
               ";\n"
               "const el = document.querySelector(sel);\n"
               "if (!el) throw new Error('Element not found: ' + sel);\n"
               "if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', inline: 'center' });\n"
               "if (typeof el.focus === 'function') el.focus();\n"
               "el.click();\n"
               "return 'true';\n");
        char *body = sb_take(&js);
        if (!body) {
            driver_send_err(id, 1, "out of memory");
            driver_cmd_free(&c);
            return;
        }
        driver_start_js_simple(app, id, body, c.has_timeout_ms ? c.timeout_ms : 15000);
        free(body);
    } else if (strcmp(c.cmd, "fill") == 0) {
        if (!c.selector || !c.selector[0]) {
            driver_send_err(id, 1, "fill requires selector");
            driver_cmd_free(&c);
            return;
        }
        Sb js = {0};
        sb_put(&js, "const sel = ");
        js_string(&js, c.selector);
        sb_put(&js, ";\nconst val = ");
        js_string(&js, c.value ? c.value : "");
        sb_put(&js,
               ";\n"
               "const el = document.querySelector(sel);\n"
               "if (!el) throw new Error('Element not found: ' + sel);\n"
               "if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', inline: 'center' });\n"
               "if (typeof el.focus === 'function') el.focus();\n"
               "const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : "
               "(el instanceof HTMLInputElement ? HTMLInputElement.prototype : null);\n"
               "const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;\n"
               "if (desc && typeof desc.set === 'function') desc.set.call(el, val);\n"
               "else el.value = val;\n"
               "el.dispatchEvent(new Event('input', { bubbles: true }));\n"
               "el.dispatchEvent(new Event('change', { bubbles: true }));\n"
               "return 'true';\n");
        char *body = sb_take(&js);
        if (!body) {
            driver_send_err(id, 1, "out of memory");
            driver_cmd_free(&c);
            return;
        }
        driver_start_js_simple(app, id, body, c.has_timeout_ms ? c.timeout_ms : 15000);
        free(body);
    } else if (strcmp(c.cmd, "press") == 0) {
        if (!c.key || !c.key[0]) {
            driver_send_err(id, 1, "press requires key");
            driver_cmd_free(&c);
            return;
        }
        Sb js = {0};
        sb_put(&js, "const key = ");
        js_string(&js, c.key);
        sb_put(&js, ";\n");
        if (c.selector && c.selector[0]) {
            sb_put(&js, "const sel = ");
            js_string(&js, c.selector);
            sb_put(&js,
                   ";\n"
                   "const el = document.querySelector(sel);\n"
                   "if (!el) throw new Error('Element not found: ' + sel);\n"
                   "if (typeof el.focus === 'function') el.focus();\n");
        } else {
            sb_put(&js, "const el = document.activeElement || document.body || document.documentElement;\n");
        }
        sb_put(&js,
               "const init = { key, bubbles: true, cancelable: true };\n"
               "const kd = new KeyboardEvent('keydown', init);\n"
               "el.dispatchEvent(kd);\n"
               "el.dispatchEvent(new KeyboardEvent('keypress', init));\n"
               "el.dispatchEvent(new KeyboardEvent('keyup', init));\n"
               "if (key === 'Enter' && !kd.defaultPrevented) {\n"
               "  const form = el.form || (typeof el.closest === 'function' ? el.closest('form') : null);\n"
               "  if (form) {\n"
               "    if (typeof form.requestSubmit === 'function') form.requestSubmit();\n"
               "    else form.submit();\n"
               "  }\n"
               "}\n"
               "return 'true';\n");
        char *body = sb_take(&js);
        if (!body) {
            driver_send_err(id, 1, "out of memory");
            driver_cmd_free(&c);
            return;
        }
        driver_start_js_simple(app, id, body, c.has_timeout_ms ? c.timeout_ms : 15000);
        free(body);
    } else if (strcmp(c.cmd, "waitSelector") == 0) {
        if (!c.selector || !c.selector[0]) {
            driver_send_err(id, 1, "waitSelector requires selector");
            driver_cmd_free(&c);
            return;
        }
        int timeout_ms = c.has_timeout_ms ? c.timeout_ms : 10000;
        app->cmd_busy = 1;
        app->cmd_id = id;
        app->cmd_type = CMD_WAIT_SELECTOR;
        app->cmd_str = strdup(c.selector);
        if (!app->cmd_str) {
            driver_clear_active(app);
            driver_send_err(id, 1, "out of memory");
            driver_cmd_free(&c);
            return;
        }
        app->cmd_timeout_id = g_timeout_add((guint) timeout_ms, on_driver_cmd_timeout, app);
        driver_poll_selector_tick(app);
    } else if (strcmp(c.cmd, "screenshot") == 0) {
        if (!c.path || !c.path[0]) {
            driver_send_err(id, 1, "screenshot requires path");
            driver_cmd_free(&c);
            return;
        }
        int timeout_ms = c.has_timeout_ms ? c.timeout_ms : 15000;
        app->cmd_busy = 1;
        app->cmd_id = id;
        app->cmd_type = CMD_SCREENSHOT;
        app->cmd_str = strdup(c.path);
        if (!app->cmd_str) {
            driver_clear_active(app);
            driver_send_err(id, 1, "out of memory");
            driver_cmd_free(&c);
            return;
        }
        app->cmd_timeout_id = g_timeout_add((guint) timeout_ms, on_driver_cmd_timeout, app);
        CmdCtx *ctx = (CmdCtx *) malloc(sizeof(CmdCtx));
        if (!ctx) {
            driver_clear_active(app);
            driver_send_err(id, 1, "out of memory");
            driver_cmd_free(&c);
            return;
        }
        ctx->app = app;
        ctx->seq = app->cmd_seq;
        webkit_web_view_get_snapshot(app->view, WEBKIT_SNAPSHOT_REGION_VISIBLE, WEBKIT_SNAPSHOT_OPTIONS_NONE, NULL,
                                     on_driver_snapshot_ready, ctx);
    } else if (strcmp(c.cmd, "content") == 0) {
        const char *body = "return JSON.stringify(document.documentElement ? document.documentElement.outerHTML : '');\n";
        driver_start_js_simple(app, id, body, c.has_timeout_ms ? c.timeout_ms : 15000);
    } else if (strcmp(c.cmd, "title") == 0) {
        const char *title = webkit_web_view_get_title(app->view);
        driver_send_ok_str(id, title ? title : "");
    } else if (strcmp(c.cmd, "url") == 0) {
        const char *uri = webkit_web_view_get_uri(app->view);
        driver_send_ok_str(id, uri ? uri : "");
    } else if (strcmp(c.cmd, "back") == 0) {
        webkit_web_view_go_back(app->view);
        driver_send_ok_raw(id, "true");
    } else if (strcmp(c.cmd, "forward") == 0) {
        webkit_web_view_go_forward(app->view);
        driver_send_ok_raw(id, "true");
    } else if (strcmp(c.cmd, "reload") == 0) {
        webkit_web_view_reload(app->view);
        driver_send_ok_raw(id, "true");
    } else if (strcmp(c.cmd, "setViewport") == 0) {
        if (!c.has_width || !c.has_height || c.width < 1 || c.height < 1) {
            driver_send_err(id, 1, "setViewport requires positive width and height");
            driver_cmd_free(&c);
            return;
        }
        app->cfg->width = c.width;
        app->cfg->height = c.height;
        app->cmd_busy = 1;
        app->cmd_id = id;
        app->cmd_type = CMD_VIEWPORT;
        gtk_widget_set_size_request(GTK_WIDGET(app->view), c.width, c.height);
        if (app->headless) {
            gtk_widget_set_size_request(app->window, c.width, c.height);
        }
        gtk_window_resize(GTK_WINDOW(app->window), c.width, c.height);
        app->cmd_wait_id = g_timeout_add(30, on_driver_viewport_done, app);
    } else if (strcmp(c.cmd, "close") == 0) {
        driver_send_ok_raw(id, "true");
        driver_cmd_free(&c);
        gtk_app_finish(app, 0);
        return;
    } else {
        Sb emsg = {0};
        sb_printf(&emsg, "unknown command: %s", c.cmd);
        char *s = sb_take(&emsg);
        driver_send_err(id, 1, s ? s : "unknown command");
        free(s);
    }

    driver_cmd_free(&c);
}

static void driver_pump_queue(GtkApp *app) {
    while (!app->done && !app->cmd_busy) {
        char *line = (char *) g_queue_pop_head(app->cmd_queue);
        if (!line) {
            if (app->stdin_eof) {
                gtk_app_finish(app, 0);
            }
            return;
        }
        driver_execute_line(app, line);
        free(line);
    }
}

static void driver_enqueue_line(GtkApp *app, const char *s, size_t n) {
    while (n > 0 && (s[n - 1] == '\r' || s[n - 1] == '\n')) n--;
    size_t start = 0;
    while (start < n && (s[start] == ' ' || s[start] == '\t')) start++;
    if (start == n) return;
    char *copy = (char *) malloc(n - start + 1);
    if (!copy) return;
    memcpy(copy, s + start, n - start);
    copy[n - start] = '\0';
    g_queue_push_tail(app->cmd_queue, copy);
}

static gboolean on_stdin_ready(GIOChannel *src, GIOCondition cond, gpointer user) {
    (void) src;
    GtkApp *app = (GtkApp *) user;
    if (app->done) return G_SOURCE_REMOVE;

    char buf[4096];
    int eof = 0;
    for (;;) {
        ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
        if (n > 0) {
            sb_add(&app->stdin_buf, buf, (size_t) n);
        } else if (n == 0) {
            eof = 1;
            break;
        } else {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) break;
            eof = 1;
            break;
        }
    }

    if (app->stdin_buf.s && app->stdin_buf.n > 0) {
        size_t pos = 0;
        for (size_t i = 0; i < app->stdin_buf.n; i++) {
            if (app->stdin_buf.s[i] == '\n') {
                driver_enqueue_line(app, app->stdin_buf.s + pos, i - pos);
                pos = i + 1;
            }
        }
        if (pos > 0) {
            size_t rem = app->stdin_buf.n - pos;
            if (rem > 0) memmove(app->stdin_buf.s, app->stdin_buf.s + pos, rem);
            app->stdin_buf.n = rem;
            app->stdin_buf.s[rem] = '\0';
        }
    }

    if (eof || (cond & (G_IO_HUP | G_IO_ERR | G_IO_NVAL))) {
        if (app->stdin_buf.s && app->stdin_buf.n > 0) {
            driver_enqueue_line(app, app->stdin_buf.s, app->stdin_buf.n);
            app->stdin_buf.n = 0;
            app->stdin_buf.s[0] = '\0';
        }
        app->stdin_eof = 1;
        app->stdin_watch_id = 0;
        driver_pump_queue(app);
        return G_SOURCE_REMOVE;
    }

    driver_pump_queue(app);
    return G_SOURCE_CONTINUE;
}

static void on_load_changed(WebKitWebView *view, WebKitLoadEvent ev, gpointer user) {
    (void) view;
    GtkApp *app = (GtkApp *) user;
    if (app->done) return;

    if (app->cfg->driver) {
        if (ev == WEBKIT_LOAD_FINISHED && app->cmd_busy && app->cmd_type == CMD_GOTO) {
            if (app->cmd_wait_ms > 0) {
                app->cmd_wait_id = g_timeout_add((guint) app->cmd_wait_ms, on_driver_goto_settle, app);
            } else {
                on_driver_goto_settle(app);
            }
        }
        return;
    }

    if (ev != WEBKIT_LOAD_FINISHED || !is_automation(app->cfg) || app->automation_started) return;
    app->automation_started = 1;

    int delay = effective_wait_ms(app->cfg);
    if (delay > 0) {
        app->wait_id = g_timeout_add((guint) delay, on_settle_done, app);
    } else {
        on_settle_done(app);
    }
}

static gboolean on_load_failed(WebKitWebView *view, WebKitLoadEvent ev, gchar *uri, GError *err, gpointer user) {
    (void) view;
    (void) ev;
    GtkApp *app = (GtkApp *) user;
    if (err && ((err->domain == WEBKIT_NETWORK_ERROR && err->code == WEBKIT_NETWORK_ERROR_CANCELLED) ||
                err->domain == WEBKIT_POLICY_ERROR)) {
        return FALSE;
    }
    if (app->cfg->driver) {
        if (app->cmd_busy && app->cmd_type == CMD_GOTO && !app->done) {
            int64_t id = app->cmd_id;
            char *copy = g_strdup(err ? err->message : "load failed");
            driver_clear_active(app);
            driver_send_err(id, 1, copy ? copy : "load failed");
            g_free(copy);
            driver_pump_queue(app);
        }
        return FALSE;
    }
    fprintf(stderr, "stomp-webview: load failed for %s: %s\n", uri ? uri : "(unknown)",
            err ? err->message : "unknown error");
    if (is_automation(app->cfg)) {
        gtk_app_finish(app, 1);
    }
    return FALSE;
}

static void on_web_process_terminated(WebKitWebView *view, WebKitWebProcessTerminationReason reason, gpointer user) {
    (void) view;
    GtkApp *app = (GtkApp *) user;
    if (app->cfg->driver) {
        driver_send_pageerror("web process terminated");
        if (app->cmd_busy && !app->done) {
            int64_t id = app->cmd_id;
            driver_clear_active(app);
            driver_send_err(id, 1, "web process terminated");
            driver_pump_queue(app);
        }
        return;
    }
    fprintf(stderr, "stomp-webview: web process terminated (reason %d)\n", (int) reason);
    if (is_automation(app->cfg)) {
        gtk_app_finish(app, 1);
    }
}

// ---------------------------------------------------------------- window.__stompNative IPC bridge

typedef struct {
    GtkApp *app;
    int64_t id;
} NativeBridgeReqCtx;

typedef struct {
    GtkApp *app;
    int64_t id;
    char *json_result;
    char *error_msg;
} NativeBridgeReply;

static gboolean on_native_bridge_reply_idle(gpointer user) {
    NativeBridgeReply *r = (NativeBridgeReply *) user;
    if (r->app && !r->app->done && r->app->view) {
        Sb js = {0};
        sb_printf(&js, "window.__stompNativeResolve && window.__stompNativeResolve(%lld,", (long long) r->id);
        if (r->error_msg) {
            sb_put(&js, "false,");
            js_string(&js, r->error_msg);
        } else {
            sb_put(&js, "true,");
            sb_put(&js, (r->json_result && r->json_result[0]) ? r->json_result : "null");
        }
        sb_put(&js, ");");
        char *code = sb_take(&js);
        if (code) {
            webkit_web_view_evaluate_javascript(r->app->view, code, -1, NULL, NULL, NULL, NULL, NULL);
            free(code);
        }
    }
    free(r->json_result);
    free(r->error_msg);
    free(r);
    return G_SOURCE_REMOVE;
}

static void native_bridge_post_reply(GtkApp *app, int64_t id, char *json_result, char *error_msg) {
    NativeBridgeReply *r = (NativeBridgeReply *) calloc(1, sizeof(NativeBridgeReply));
    if (!r) {
        free(json_result);
        free(error_msg);
        return;
    }
    r->app = app;
    r->id = id;
    r->json_result = json_result;
    r->error_msg = error_msg;
    g_idle_add(on_native_bridge_reply_idle, r);
}

static void on_native_pool_done(char *json_result, char *error_msg, void *userdata) {
    NativeBridgeReqCtx *ctx = (NativeBridgeReqCtx *) userdata;
    GtkApp *app = ctx->app;
    int64_t id = ctx->id;
    free(ctx);
    native_bridge_post_reply(app, id, json_result, error_msg);
}

static int parse_fetch_headers_obj(const char **pp, StompFetchHeader **out_hdrs, size_t *out_count) {
    const char *p = *pp;
    json_skip_ws(&p);
    if (strncmp(p, "null", 4) == 0) {
        *pp = p + 4;
        return 1;
    }
    if (*p != '{') return 0;
    p++;
    json_skip_ws(&p);
    if (*p == '}') {
        *pp = p + 1;
        return 1;
    }

    StompFetchHeader *items = NULL;
    size_t count = 0;
    size_t cap = 0;

    for (;;) {
        json_skip_ws(&p);
        char *k = NULL;
        if (!json_parse_string(&p, &k)) goto fail;
        json_skip_ws(&p);
        if (*p != ':') {
            free(k);
            goto fail;
        }
        p++;
        json_skip_ws(&p);
        char *v = NULL;
        if (!json_parse_string(&p, &v)) {
            free(k);
            goto fail;
        }
        if (count == cap) {
            size_t ncap = cap ? cap * 2u : 8u;
            StompFetchHeader *ni = (StompFetchHeader *) realloc(items, ncap * sizeof(StompFetchHeader));
            if (!ni) {
                free(k);
                free(v);
                goto fail;
            }
            items = ni;
            cap = ncap;
        }
        items[count].name = k;
        items[count].value = v;
        count++;

        json_skip_ws(&p);
        if (*p == ',') {
            p++;
        } else if (*p == '}') {
            p++;
            break;
        } else {
            goto fail;
        }
    }

    *pp = p;
    *out_hdrs = items;
    *out_count = count;
    return 1;

fail:
    for (size_t i = 0; i < count; i++) {
        free(items[i].name);
        free(items[i].value);
    }
    free(items);
    return 0;
}

static int parse_fetch_request_obj(const char **pp, StompFetchRequest *out) {
    memset(out, 0, sizeof(*out));
    const char *p = *pp;
    json_skip_ws(&p);
    if (*p != '{') return 0;
    p++;
    json_skip_ws(&p);
    if (*p == '}') {
        *pp = p + 1;
        return 1;
    }

    for (;;) {
        json_skip_ws(&p);
        char *key = NULL;
        if (!json_parse_string(&p, &key)) {
            stomp_fetch_request_free(out);
            return 0;
        }
        json_skip_ws(&p);
        if (*p != ':') {
            free(key);
            stomp_fetch_request_free(out);
            return 0;
        }
        p++;
        json_skip_ws(&p);

        int ok = 1;
        if (strcmp(key, "url") == 0) {
            free(out->url);
            out->url = NULL;
            ok = json_parse_string(&p, &out->url);
        } else if (strcmp(key, "method") == 0) {
            free(out->method);
            out->method = NULL;
            if (strncmp(p, "null", 4) == 0) {
                p += 4;
            } else {
                ok = json_parse_string(&p, &out->method);
            }
        } else if (strcmp(key, "headers") == 0) {
            if (out->headers) {
                for (size_t i = 0; i < out->header_count; i++) {
                    free(out->headers[i].name);
                    free(out->headers[i].value);
                }
                free(out->headers);
                out->headers = NULL;
                out->header_count = 0;
            }
            ok = parse_fetch_headers_obj(&p, &out->headers, &out->header_count);
        } else if (strcmp(key, "bodyBase64") == 0) {
            free(out->body);
            out->body = NULL;
            out->body_len = 0;
            if (strncmp(p, "null", 4) == 0) {
                p += 4;
            } else {
                char *b64 = NULL;
                ok = json_parse_string(&p, &b64);
                if (ok && b64) {
                    ok = stomp_base64_decode(b64, &out->body, &out->body_len);
                }
                free(b64);
            }
        } else if (strcmp(key, "timeoutMs") == 0) {
            if (strncmp(p, "null", 4) == 0) {
                p += 4;
            } else {
                int64_t v = 0;
                ok = json_parse_int64(&p, &v);
                if (ok) {
                    out->timeout_ms = v < 0 ? 0 : (v > INT_MAX ? INT_MAX : (int) v);
                }
            }
        } else {
            ok = json_skip_value(&p, 0);
        }
        free(key);
        if (!ok) {
            stomp_fetch_request_free(out);
            return 0;
        }
        json_skip_ws(&p);
        if (*p == ',') {
            p++;
        } else if (*p == '}') {
            p++;
            break;
        } else {
            stomp_fetch_request_free(out);
            return 0;
        }
    }

    *pp = p;
    return 1;
}

static int parse_fetch_request_array(const char **pp, StompFetchRequest **out_reqs, size_t *out_count) {
    *out_reqs = NULL;
    *out_count = 0;
    const char *p = *pp;
    json_skip_ws(&p);
    if (*p != '[') return 0;
    p++;
    json_skip_ws(&p);
    if (*p == ']') {
        *pp = p + 1;
        return 1;
    }

    StompFetchRequest *reqs = NULL;
    size_t count = 0;
    size_t cap = 0;

    for (;;) {
        if (count >= 256) goto fail;
        if (count == cap) {
            size_t ncap = cap ? cap * 2u : 8u;
            StompFetchRequest *nr = (StompFetchRequest *) realloc(reqs, ncap * sizeof(StompFetchRequest));
            if (!nr) goto fail;
            reqs = nr;
            cap = ncap;
        }
        if (!parse_fetch_request_obj(&p, &reqs[count])) goto fail;
        count++;

        json_skip_ws(&p);
        if (*p == ',') {
            p++;
        } else if (*p == ']') {
            p++;
            break;
        } else {
            goto fail;
        }
    }

    *pp = p;
    *out_reqs = reqs;
    *out_count = count;
    return 1;

fail:
    for (size_t i = 0; i < count; i++) stomp_fetch_request_free(&reqs[i]);
    free(reqs);
    return 0;
}

static int uri_is_trusted_native_origin(const char *uri) {
    if (!uri || !uri[0]) return 0;
    if (strncmp(uri, "file://", 7) == 0) return 1;
    const char *host = NULL;
    if (strncmp(uri, "http://", 7) == 0) host = uri + 7;
    else if (strncmp(uri, "https://", 8) == 0) host = uri + 8;
    else return 0;

    if (strncmp(host, "127.0.0.1", 9) == 0) {
        char c = host[9];
        return c == '\0' || c == ':' || c == '/';
    }
    if (strncmp(host, "localhost", 9) == 0) {
        char c = host[9];
        return c == '\0' || c == ':' || c == '/';
    }
    if (strncmp(host, "[::1]", 5) == 0) {
        char c = host[5];
        return c == '\0' || c == ':' || c == '/';
    }
    return 0;
}

static void on_native_bridge_message(WebKitUserContentManager *mgr, WebKitJavascriptResult *res, gpointer user) {
    (void) mgr;
    GtkApp *app = (GtkApp *) user;
    if (!app || app->done || !app->native_pool) return;

    if (!app->cfg->enable_native_bridge && !app->cfg->driver && !is_automation(app->cfg)) {
        const char *uri = app->view ? webkit_web_view_get_uri(app->view) : NULL;
        if (!uri_is_trusted_native_origin(uri)) return;
    }

    JSCValue *val = webkit_javascript_result_get_js_value(res);
    if (!val) return;
    char *raw = jsc_value_to_string(val);
    if (!raw) return;

    const char *p = raw;
    json_skip_ws(&p);
    if (*p != '{') {
        g_free(raw);
        return;
    }
    p++;

    int has_id = 0;
    int64_t id = 0;
    char *op = NULL;
    const char *payload_start = NULL;

    json_skip_ws(&p);
    if (*p != '}') {
        for (;;) {
            json_skip_ws(&p);
            char *key = NULL;
            if (!json_parse_string(&p, &key)) break;
            json_skip_ws(&p);
            if (*p != ':') {
                free(key);
                break;
            }
            p++;
            json_skip_ws(&p);

            int ok = 1;
            if (strcmp(key, "id") == 0) {
                ok = json_parse_int64(&p, &id);
                if (ok) has_id = 1;
            } else if (strcmp(key, "op") == 0) {
                free(op);
                op = NULL;
                ok = json_parse_string(&p, &op);
            } else if (strcmp(key, "payload") == 0) {
                payload_start = p;
                ok = json_skip_value(&p, 0);
            } else {
                ok = json_skip_value(&p, 0);
            }
            free(key);
            if (!ok) break;
            json_skip_ws(&p);
            if (*p == ',') {
                p++;
            } else {
                break;
            }
        }
    }

    if (!has_id || !op) {
        free(op);
        g_free(raw);
        return;
    }

    if (strcmp(op, "stats") == 0) {
        char *json = stomp_pool_stats_json(app->native_pool);
        if (json) {
            native_bridge_post_reply(app, id, json, NULL);
        } else {
            native_bridge_post_reply(app, id, NULL, strdup("out of memory"));
        }
    } else if (strcmp(op, "runtime") == 0) {
        NativeBridgeReqCtx *ctx = (NativeBridgeReqCtx *) malloc(sizeof(NativeBridgeReqCtx));
        if (!ctx) {
            native_bridge_post_reply(app, id, NULL, strdup("out of memory"));
        } else {
            ctx->app = app;
            ctx->id = id;
            if (!stomp_pool_holywisp_runtime(app->native_pool, on_native_pool_done, ctx)) {
                free(ctx);
                native_bridge_post_reply(app, id, NULL, strdup("native pool unavailable"));
            }
        }
    } else if (strcmp(op, "fetch") == 0) {
        if (!payload_start) {
            native_bridge_post_reply(app, id, NULL, strdup("fetch requires request object"));
        } else {
            const char *pp = payload_start;
            StompFetchRequest req;
            if (!parse_fetch_request_obj(&pp, &req)) {
                native_bridge_post_reply(app, id, NULL, strdup("invalid fetch request payload"));
            } else {
                NativeBridgeReqCtx *ctx = (NativeBridgeReqCtx *) malloc(sizeof(NativeBridgeReqCtx));
                if (!ctx) {
                    stomp_fetch_request_free(&req);
                    native_bridge_post_reply(app, id, NULL, strdup("out of memory"));
                } else {
                    ctx->app = app;
                    ctx->id = id;
                    if (!stomp_pool_fetch(app->native_pool, &req, on_native_pool_done, ctx)) {
                        stomp_fetch_request_free(&req);
                        free(ctx);
                        native_bridge_post_reply(app, id, NULL, strdup("failed to enqueue native fetch"));
                    }
                }
            }
        }
    } else if (strcmp(op, "batchFetch") == 0) {
        if (!payload_start) {
            native_bridge_post_reply(app, id, NULL, strdup("batchFetch requires request array"));
        } else {
            const char *pp = payload_start;
            StompFetchRequest *reqs = NULL;
            size_t count = 0;
            if (!parse_fetch_request_array(&pp, &reqs, &count)) {
                native_bridge_post_reply(app, id, NULL, strdup("invalid batchFetch payload"));
            } else {
                NativeBridgeReqCtx *ctx = (NativeBridgeReqCtx *) malloc(sizeof(NativeBridgeReqCtx));
                if (!ctx) {
                    for (size_t i = 0; i < count; i++) stomp_fetch_request_free(&reqs[i]);
                    free(reqs);
                    native_bridge_post_reply(app, id, NULL, strdup("out of memory"));
                } else {
                    ctx->app = app;
                    ctx->id = id;
                    int queued = stomp_pool_batch_fetch(app->native_pool, reqs, count, on_native_pool_done, ctx);
                    if (!queued) {
                        for (size_t i = 0; i < count; i++) stomp_fetch_request_free(&reqs[i]);
                        free(ctx);
                        native_bridge_post_reply(app, id, NULL, strdup("failed to enqueue batchFetch"));
                    }
                    free(reqs);
                }
            }
        }
    } else {
        native_bridge_post_reply(app, id, NULL, strdup("unknown native bridge op"));
    }

    free(op);
    g_free(raw);
}

static char *build_native_bridge_js(int allow_all) {
    Sb s = {0};
    sb_put(&s,
           "(function () {\n"
           "  if (window.__stompNative) return;\n");
    if (!allow_all) {
        sb_put(&s,
               "  var proto = location.protocol;\n"
               "  var host = location.hostname;\n"
               "  var trusted = proto === 'file:' || ((proto === 'http:' || proto === 'https:') &&\n"
               "    (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'));\n"
               "  if (!trusted) return;\n");
    }
    sb_put(&s,
           "  var pending = new Map();\n"
           "  var nextId = 1;\n"
           "  Object.defineProperty(window, '__stompNativeResolve', {\n"
           "    value: function (id, ok, payload) {\n"
           "      var entry = pending.get(id);\n"
           "      if (!entry) return;\n"
           "      pending.delete(id);\n"
           "      if (ok) entry.resolve(payload);\n"
           "      else entry.reject(new Error(String(payload || 'native bridge error')));\n"
           "    },\n"
           "    writable: false,\n"
           "    enumerable: false,\n"
           "    configurable: false\n"
           "  });\n"
           "  function callNative(op, payload) {\n"
           "    return new Promise(function (resolve, reject) {\n"
           "      var id = nextId++;\n"
           "      pending.set(id, { resolve: resolve, reject: reject });\n"
           "      try {\n"
           "        window.webkit.messageHandlers.stompNative.postMessage(\n"
           "          JSON.stringify({ id: id, op: op, payload: payload === undefined ? null : payload })\n"
           "        );\n"
           "      } catch (err) {\n"
           "        pending.delete(id);\n"
           "        reject(err);\n"
           "      }\n"
           "    });\n"
           "  }\n"
           "  var bridge = Object.freeze({\n"
           "    version: '1.0',\n"
           "    stats: function () { return callNative('stats', null); },\n"
           "    runtime: function () { return callNative('runtime', null); },\n"
           "    fetch: function (req) { return callNative('fetch', req || {}); },\n"
           "    batchFetch: function (reqs) { return callNative('batchFetch', Array.isArray(reqs) ? reqs : []); }\n"
           "  });\n"
           "  Object.defineProperty(window, '__stompNative', {\n"
           "    value: bridge,\n"
           "    writable: false,\n"
           "    enumerable: false,\n"
           "    configurable: false\n"
           "  });\n"
           "})();\n");
    return sb_take(&s);
}

static WebKitWebContext *create_web_context(const StompConfig *cfg) {
    if (cfg->ephemeral) {
        return webkit_web_context_new_ephemeral();
    }

    char *owned_base = NULL;
    const char *base = cfg->profile_dir;
    if (!base || !base[0]) {
        const char *home = g_get_home_dir();
        owned_base = g_build_filename(home ? home : "/tmp", ".local", "share", "stomp", "webview-profile", NULL);
        base = owned_base;
    }

    char *data_dir = g_build_filename(base, "data", NULL);
    char *cache_dir = g_build_filename(base, "cache", NULL);
    g_mkdir_with_parents(data_dir, 0700);
    g_mkdir_with_parents(cache_dir, 0700);

    WebKitWebsiteDataManager *dm = webkit_website_data_manager_new(
        "base-data-directory", data_dir, "base-cache-directory", cache_dir, NULL);
    WebKitWebContext *ctx = webkit_web_context_new_with_website_data_manager(dm);

    g_object_unref(dm);
    g_free(data_dir);
    g_free(cache_dir);
    g_free(owned_base);
    return ctx;
}

static int run_platform(StompConfig *cfg) {
    int gtk_argc = 1;
    char prog_name[] = "stomp-webview";
    char *gtk_argv_buf[] = {prog_name, NULL};
    char **gtk_argv = gtk_argv_buf;
    if (!gtk_init_check(&gtk_argc, &gtk_argv)) {
        fprintf(stderr, "stomp-webview: failed to initialize GTK display (try running under xvfb-run)\n");
        return 1;
    }

    GtkApp app;
    memset(&app, 0, sizeof(app));
    app.cfg = cfg;
    app.headless = effective_headless(cfg);
    app.native_pool = stomp_pool_create(0);

    WebKitWebContext *ctx = create_web_context(cfg);
    WebKitUserContentManager *ucm = webkit_user_content_manager_new();

    if (app.native_pool) {
        g_signal_connect(ucm, "script-message-received::stompNative", G_CALLBACK(on_native_bridge_message), &app);
        webkit_user_content_manager_register_script_message_handler(ucm, "stompNative");
        int allow_all = cfg->enable_native_bridge || cfg->driver || is_automation(cfg);
        char *bridge_js = build_native_bridge_js(allow_all);
        if (bridge_js) {
            WebKitUserScript *script = webkit_user_script_new(
                bridge_js, WEBKIT_USER_CONTENT_INJECT_TOP_FRAME, WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START, NULL,
                NULL);
            webkit_user_content_manager_add_script(ucm, script);
            webkit_user_script_unref(script);
            free(bridge_js);
        }
    }

    if (cfg->dump_console || cfg->driver) {
        g_signal_connect(ucm, "script-message-received::stompLog", G_CALLBACK(on_console_message), &app);
        webkit_user_content_manager_register_script_message_handler(ucm, "stompLog");
        char *hook = build_console_hook_js("window.webkit.messageHandlers.stompLog.postMessage");
        if (hook) {
            WebKitUserScript *script = webkit_user_script_new(
                hook, WEBKIT_USER_CONTENT_INJECT_ALL_FRAMES, WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START, NULL, NULL);
            webkit_user_content_manager_add_script(ucm, script);
            webkit_user_script_unref(script);
            free(hook);
        }
    }

    app.view = WEBKIT_WEB_VIEW(g_object_new(WEBKIT_TYPE_WEB_VIEW, "web-context", ctx, "user-content-manager", ucm, NULL));
    g_object_unref(ctx);
    g_object_unref(ucm);

    WebKitSettings *settings = webkit_web_view_get_settings(app.view);
    webkit_settings_set_enable_javascript(settings, TRUE);
    webkit_settings_set_enable_webgl(settings, TRUE);
    webkit_settings_set_enable_html5_local_storage(settings, TRUE);
    webkit_settings_set_enable_developer_extras(settings, TRUE);
    webkit_settings_set_enable_smooth_scrolling(settings, app.headless ? FALSE : TRUE);
    webkit_settings_set_enable_mediasource(settings, TRUE);
    webkit_settings_set_javascript_can_open_windows_automatically(settings, TRUE);

    GdkRGBA bg = {1.0, 1.0, 1.0, 1.0};
    webkit_web_view_set_background_color(app.view, &bg);

    if (app.headless) {
        app.window = gtk_offscreen_window_new();
        gtk_window_set_default_size(GTK_WINDOW(app.window), cfg->width, cfg->height);
        gtk_widget_set_size_request(app.window, cfg->width, cfg->height);
        gtk_widget_set_size_request(GTK_WIDGET(app.view), cfg->width, cfg->height);
    } else {
        app.window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
        gtk_window_set_title(GTK_WINDOW(app.window), cfg->title ? cfg->title : "STomp");
        gtk_window_set_default_size(GTK_WINDOW(app.window), cfg->width, cfg->height);
        if (is_automation(cfg)) {
            gtk_widget_set_size_request(GTK_WIDGET(app.view), cfg->width, cfg->height);
            gtk_window_set_resizable(GTK_WINDOW(app.window), FALSE);
        } else if (cfg->driver) {
            gtk_widget_set_size_request(GTK_WIDGET(app.view), cfg->width, cfg->height);
        }
    }

    gtk_container_add(GTK_CONTAINER(app.window), GTK_WIDGET(app.view));

    g_signal_connect(app.window, "destroy", G_CALLBACK(gtk_main_quit), NULL);
    g_signal_connect(app.window, "window-state-event", G_CALLBACK(on_window_state), &app);
    g_signal_connect(app.window, "key-press-event", G_CALLBACK(on_key_press), &app);

    g_signal_connect(app.view, "notify::title", G_CALLBACK(on_title_changed), &app);
    g_signal_connect(app.view, "button-press-event", G_CALLBACK(on_button_press), &app);
    g_signal_connect(app.view, "create", G_CALLBACK(on_create_view), &app);
    g_signal_connect(app.view, "load-changed", G_CALLBACK(on_load_changed), &app);
    g_signal_connect(app.view, "load-failed", G_CALLBACK(on_load_failed), &app);
    g_signal_connect(app.view, "web-process-terminated", G_CALLBACK(on_web_process_terminated), &app);

    gtk_widget_show_all(app.window);

    if (cfg->devtools) {
        webkit_web_inspector_show(webkit_web_view_get_inspector(app.view));
    }

    if (cfg->driver) {
        app.cmd_queue = g_queue_new();
        app.stdin_ch = g_io_channel_unix_new(STDIN_FILENO);
        g_io_channel_set_encoding(app.stdin_ch, NULL, NULL);
        g_io_channel_set_buffered(app.stdin_ch, FALSE);
        g_io_channel_set_flags(app.stdin_ch, G_IO_FLAG_NONBLOCK, NULL);
        app.stdin_watch_id = g_io_add_watch(app.stdin_ch, G_IO_IN | G_IO_HUP | G_IO_ERR, on_stdin_ready, &app);
        driver_send_ready(cfg->width, cfg->height);
    } else {
        if (is_automation(cfg)) {
            app.timeout_id = g_timeout_add((guint) cfg->timeout_ms, on_automation_timeout, &app);
        }
        webkit_web_view_load_uri(app.view, cfg->url);
    }

    gtk_main();

    app.done = 1;
    if (app.native_pool) {
        stomp_pool_destroy(app.native_pool);
        app.native_pool = NULL;
    }

    if (app.timeout_id) g_source_remove(app.timeout_id);
    if (app.wait_id) g_source_remove(app.wait_id);
    if (app.poll_id) g_source_remove(app.poll_id);
    if (app.stdin_watch_id) g_source_remove(app.stdin_watch_id);
    driver_clear_active(&app);
    if (app.stdin_ch) g_io_channel_unref(app.stdin_ch);
    free(app.stdin_buf.s);
    if (app.cmd_queue) {
        g_queue_free_full(app.cmd_queue, free);
    }
    return app.exit_code;
}

// ---------------------------------------------------------------- Windows (WebView2 C interface)
#elif defined(STOMP_WV_WV2)

#define STOMP_TIMER_TIMEOUT 1
#define STOMP_TIMER_SETTLE  2
#define STOMP_TIMER_POLL    3

typedef HRESULT(STDAPICALLTYPE *CreateWV2EnvFn)(PCWSTR, PCWSTR, ICoreWebView2EnvironmentOptions *,
                                                ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler *);

typedef struct {
    StompConfig *cfg;
    HWND hwnd;
    ICoreWebView2Environment *env;
    ICoreWebView2Controller *controller;
    ICoreWebView2 *view;
    int automation_started;
    int done;
    int exit_code;
    wchar_t temp_profile[MAX_PATH];
} Wv2App;

static Wv2App W2;

static wchar_t *utf8_to_wide(const char *s) {
    if (!s) return NULL;
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t *w = (wchar_t *) malloc((size_t) n * sizeof(wchar_t));
    if (!w) return NULL;
    MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
    return w;
}

static char *wide_to_utf8(const wchar_t *w) {
    if (!w) return NULL;
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
    if (n <= 0) return NULL;
    char *s = (char *) malloc((size_t) n);
    if (!s) return NULL;
    WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL);
    return s;
}

static void wv2_finish(int code) {
    if (W2.done) return;
    W2.done = 1;
    W2.exit_code = code;
    if (W2.hwnd) {
        KillTimer(W2.hwnd, STOMP_TIMER_TIMEOUT);
        KillTimer(W2.hwnd, STOMP_TIMER_SETTLE);
        KillTimer(W2.hwnd, STOMP_TIMER_POLL);
        PostQuitMessage(code);
    }
}

// Generic minimal COM handler base for WebView2 C callbacks.
typedef struct {
    const void *lpVtbl;
    LONG refs;
} Wv2ComObj;

static HRESULT STDMETHODCALLTYPE wv2_qi(void *self, REFIID riid, void **out) {
    (void) riid;
    Wv2ComObj *o = (Wv2ComObj *) self;
    InterlockedIncrement(&o->refs);
    *out = self;
    return S_OK;
}

static ULONG STDMETHODCALLTYPE wv2_addref(void *self) {
    Wv2ComObj *o = (Wv2ComObj *) self;
    return (ULONG) InterlockedIncrement(&o->refs);
}

static ULONG STDMETHODCALLTYPE wv2_release(void *self) {
    Wv2ComObj *o = (Wv2ComObj *) self;
    LONG r = InterlockedDecrement(&o->refs);
    if (r == 0) free(o);
    return (ULONG) r;
}

static void wv2_run_screenshot(void);

typedef struct {
    ICoreWebView2CapturePreviewCompletedHandlerVtbl *lpVtbl;
    LONG refs;
    IStream *stream;
} CaptureHandler;

static HRESULT STDMETHODCALLTYPE on_capture_done(ICoreWebView2CapturePreviewCompletedHandler *self, HRESULT hr) {
    CaptureHandler *h = (CaptureHandler *) self;
    if (FAILED(hr) || !h->stream) {
        fprintf(stderr, "stomp-webview: CapturePreview failed (0x%08lx)\n", (unsigned long) hr);
        if (h->stream) IStream_Release(h->stream);
        wv2_finish(1);
        return S_OK;
    }
    STATSTG st;
    if (SUCCEEDED(IStream_Stat(h->stream, &st, STATFLAG_NONAME))) {
        LARGE_INTEGER zero = {0};
        IStream_Seek(h->stream, zero, STREAM_SEEK_SET, NULL);
        ULONG sz = (ULONG) st.cbSize.QuadPart;
        void *buf = malloc(sz);
        ULONG got = 0;
        if (buf && SUCCEEDED(IStream_Read(h->stream, buf, sz, &got))) {
            FILE *fp = fopen(W2.cfg->screenshot_path, "wb");
            if (fp) {
                fwrite(buf, 1, got, fp);
                fclose(fp);
                FILE *out = W2.cfg->eval_js ? stderr : stdout;
                fprintf(out, "screenshot: %s (%dx%d)\n", W2.cfg->screenshot_path, W2.cfg->width, W2.cfg->height);
                fflush(out);
            } else {
                fprintf(stderr, "stomp-webview: failed to open %s\n", W2.cfg->screenshot_path);
                free(buf);
                IStream_Release(h->stream);
                wv2_finish(1);
                return S_OK;
            }
        }
        free(buf);
    }
    IStream_Release(h->stream);
    wv2_finish(0);
    return S_OK;
}

static ICoreWebView2CapturePreviewCompletedHandlerVtbl g_capture_vtbl = {
    (HRESULT(STDMETHODCALLTYPE *)(ICoreWebView2CapturePreviewCompletedHandler *, REFIID, void **)) wv2_qi,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2CapturePreviewCompletedHandler *)) wv2_addref,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2CapturePreviewCompletedHandler *)) wv2_release,
    on_capture_done,
};

static void wv2_run_screenshot(void) {
    if (W2.done || !W2.view) return;
    if (!W2.cfg->screenshot_path) {
        wv2_finish(0);
        return;
    }
    IStream *stream = NULL;
    if (FAILED(CreateStreamOnHGlobal(NULL, TRUE, &stream))) {
        wv2_finish(1);
        return;
    }
    CaptureHandler *h = (CaptureHandler *) calloc(1, sizeof(*h));
    h->lpVtbl = &g_capture_vtbl;
    h->refs = 1;
    h->stream = stream;
    ICoreWebView2_CapturePreview(W2.view, COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, stream,
                                 (ICoreWebView2CapturePreviewCompletedHandler *) h);
    ICoreWebView2CapturePreviewCompletedHandler_Release((ICoreWebView2CapturePreviewCompletedHandler *) h);
}

typedef struct {
    ICoreWebView2ExecuteScriptCompletedHandlerVtbl *lpVtbl;
    LONG refs;
} EvalHandler;

static HRESULT STDMETHODCALLTYPE on_wv2_eval_done(ICoreWebView2ExecuteScriptCompletedHandler *self, HRESULT hr,
                                                  LPCWSTR json) {
    (void) self;
    if (FAILED(hr)) {
        fprintf(stderr, "stomp-webview: ExecuteScript failed (0x%08lx)\n", (unsigned long) hr);
        wv2_finish(1);
        return S_OK;
    }
    char *utf8 = wide_to_utf8(json ? json : L"null");
    fprintf(stdout, "%s\n", utf8 ? utf8 : "null");
    fflush(stdout);
    free(utf8);
    wv2_run_screenshot();
    return S_OK;
}

static ICoreWebView2ExecuteScriptCompletedHandlerVtbl g_eval_vtbl = {
    (HRESULT(STDMETHODCALLTYPE *)(ICoreWebView2ExecuteScriptCompletedHandler *, REFIID, void **)) wv2_qi,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2ExecuteScriptCompletedHandler *)) wv2_addref,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2ExecuteScriptCompletedHandler *)) wv2_release,
    on_wv2_eval_done,
};

static void wv2_run_eval(void) {
    if (W2.done || !W2.view) return;
    if (!W2.cfg->eval_js) {
        wv2_run_screenshot();
        return;
    }
    wchar_t *wcode = utf8_to_wide(W2.cfg->eval_js);
    EvalHandler *h = (EvalHandler *) calloc(1, sizeof(*h));
    h->lpVtbl = &g_eval_vtbl;
    h->refs = 1;
    ICoreWebView2_ExecuteScript(W2.view, wcode ? wcode : L"null",
                                (ICoreWebView2ExecuteScriptCompletedHandler *) h);
    ICoreWebView2ExecuteScriptCompletedHandler_Release((ICoreWebView2ExecuteScriptCompletedHandler *) h);
    free(wcode);
}

typedef struct {
    ICoreWebView2WebMessageReceivedEventHandlerVtbl *lpVtbl;
    LONG refs;
} MsgHandler;

static HRESULT STDMETHODCALLTYPE on_wv2_msg(ICoreWebView2WebMessageReceivedEventHandler *self, ICoreWebView2 *sender,
                                            ICoreWebView2WebMessageReceivedEventArgs *args) {
    (void) self;
    (void) sender;
    LPWSTR text = NULL;
    if (SUCCEEDED(ICoreWebView2WebMessageReceivedEventArgs_TryGetWebMessageAsString(args, &text)) && text) {
        char *utf8 = wide_to_utf8(text);
        if (utf8) {
            fprintf(stderr, "%s\n", utf8);
            fflush(stderr);
            free(utf8);
        }
        CoTaskMemFree(text);
    }
    return S_OK;
}

static ICoreWebView2WebMessageReceivedEventHandlerVtbl g_msg_vtbl = {
    (HRESULT(STDMETHODCALLTYPE *)(ICoreWebView2WebMessageReceivedEventHandler *, REFIID, void **)) wv2_qi,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2WebMessageReceivedEventHandler *)) wv2_addref,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2WebMessageReceivedEventHandler *)) wv2_release,
    on_wv2_msg,
};

typedef struct {
    ICoreWebView2NavigationCompletedEventHandlerVtbl *lpVtbl;
    LONG refs;
} NavHandler;

static HRESULT STDMETHODCALLTYPE on_wv2_nav_done(ICoreWebView2NavigationCompletedEventHandler *self,
                                                 ICoreWebView2 *sender,
                                                 ICoreWebView2NavigationCompletedEventArgs *args) {
    (void) self;
    (void) sender;
    BOOL ok = FALSE;
    ICoreWebView2NavigationCompletedEventArgs_get_IsSuccess(args, &ok);
    if (!ok && is_automation(W2.cfg)) {
        fprintf(stderr, "stomp-webview: navigation failed\n");
        wv2_finish(1);
        return S_OK;
    }
    if (is_automation(W2.cfg) && !W2.automation_started) {
        W2.automation_started = 1;
        int delay = effective_wait_ms(W2.cfg);
        if (delay > 0) SetTimer(W2.hwnd, STOMP_TIMER_SETTLE, (UINT) delay, NULL);
        else wv2_run_eval();
    }
    return S_OK;
}

static ICoreWebView2NavigationCompletedEventHandlerVtbl g_nav_vtbl = {
    (HRESULT(STDMETHODCALLTYPE *)(ICoreWebView2NavigationCompletedEventHandler *, REFIID, void **)) wv2_qi,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2NavigationCompletedEventHandler *)) wv2_addref,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2NavigationCompletedEventHandler *)) wv2_release,
    on_wv2_nav_done,
};

typedef struct {
    ICoreWebView2NewWindowRequestedEventHandlerVtbl *lpVtbl;
    LONG refs;
} NewWinHandler;

static HRESULT STDMETHODCALLTYPE on_wv2_new_win(ICoreWebView2NewWindowRequestedEventHandler *self,
                                                ICoreWebView2 *sender,
                                                ICoreWebView2NewWindowRequestedEventArgs *args) {
    (void) self;
    LPWSTR uri = NULL;
    if (SUCCEEDED(ICoreWebView2NewWindowRequestedEventArgs_get_Uri(args, &uri)) && uri) {
        ICoreWebView2NewWindowRequestedEventArgs_put_Handled(args, TRUE);
        ICoreWebView2_Navigate(sender, uri);
        CoTaskMemFree(uri);
    }
    return S_OK;
}

static ICoreWebView2NewWindowRequestedEventHandlerVtbl g_newwin_vtbl = {
    (HRESULT(STDMETHODCALLTYPE *)(ICoreWebView2NewWindowRequestedEventHandler *, REFIID, void **)) wv2_qi,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2NewWindowRequestedEventHandler *)) wv2_addref,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2NewWindowRequestedEventHandler *)) wv2_release,
    on_wv2_new_win,
};

typedef struct {
    ICoreWebView2DocumentTitleChangedEventHandlerVtbl *lpVtbl;
    LONG refs;
} TitleHandler;

static HRESULT STDMETHODCALLTYPE on_wv2_title(ICoreWebView2DocumentTitleChangedEventHandler *self,
                                              ICoreWebView2 *sender, IUnknown *args) {
    (void) self;
    (void) args;
    LPWSTR t = NULL;
    if (SUCCEEDED(ICoreWebView2_get_DocumentTitle(sender, &t)) && t) {
        if (t[0]) SetWindowTextW(W2.hwnd, t);
        CoTaskMemFree(t);
    }
    return S_OK;
}

static ICoreWebView2DocumentTitleChangedEventHandlerVtbl g_title_vtbl = {
    (HRESULT(STDMETHODCALLTYPE *)(ICoreWebView2DocumentTitleChangedEventHandler *, REFIID, void **)) wv2_qi,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2DocumentTitleChangedEventHandler *)) wv2_addref,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2DocumentTitleChangedEventHandler *)) wv2_release,
    on_wv2_title,
};

typedef struct {
    ICoreWebView2CreateCoreWebView2ControllerCompletedHandlerVtbl *lpVtbl;
    LONG refs;
} CtrlHandler;

static HRESULT STDMETHODCALLTYPE on_wv2_ctrl(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler *self,
                                             HRESULT hr, ICoreWebView2Controller *ctrl) {
    (void) self;
    if (FAILED(hr) || !ctrl) {
        fprintf(stderr, "stomp-webview: CreateCoreWebView2Controller failed (0x%08lx)\n", (unsigned long) hr);
        wv2_finish(1);
        return S_OK;
    }
    W2.controller = ctrl;
    ICoreWebView2Controller_AddRef(ctrl);
    ICoreWebView2Controller_get_CoreWebView2(ctrl, &W2.view);

    RECT rc;
    GetClientRect(W2.hwnd, &rc);
    ICoreWebView2Controller_put_Bounds(ctrl, rc);
    ICoreWebView2Controller_put_IsVisible(ctrl, TRUE);

    EventRegistrationToken tok;
    NavHandler *nh = (NavHandler *) calloc(1, sizeof(*nh));
    nh->lpVtbl = &g_nav_vtbl;
    nh->refs = 1;
    ICoreWebView2_add_NavigationCompleted(W2.view, (ICoreWebView2NavigationCompletedEventHandler *) nh, &tok);

    NewWinHandler *nwh = (NewWinHandler *) calloc(1, sizeof(*nwh));
    nwh->lpVtbl = &g_newwin_vtbl;
    nwh->refs = 1;
    ICoreWebView2_add_NewWindowRequested(W2.view, (ICoreWebView2NewWindowRequestedEventHandler *) nwh, &tok);

    TitleHandler *th = (TitleHandler *) calloc(1, sizeof(*th));
    th->lpVtbl = &g_title_vtbl;
    th->refs = 1;
    ICoreWebView2_add_DocumentTitleChanged(W2.view, (ICoreWebView2DocumentTitleChangedEventHandler *) th, &tok);

    if (W2.cfg->dump_console) {
        MsgHandler *mh = (MsgHandler *) calloc(1, sizeof(*mh));
        mh->lpVtbl = &g_msg_vtbl;
        mh->refs = 1;
        ICoreWebView2_add_WebMessageReceived(W2.view, (ICoreWebView2WebMessageReceivedEventHandler *) mh, &tok);
        char *hook = build_console_hook_js("window.chrome.webview.postMessage");
        if (hook) {
            wchar_t *whook = utf8_to_wide(hook);
            if (whook) ICoreWebView2_AddScriptToExecuteOnDocumentCreated(W2.view, whook, NULL);
            free(whook);
            free(hook);
        }
    }

    if (W2.cfg->devtools) {
        ICoreWebView2_OpenDevToolsWindow(W2.view);
    }

    wchar_t *wurl = utf8_to_wide(W2.cfg->url);
    if (wurl) ICoreWebView2_Navigate(W2.view, wurl);
    free(wurl);
    return S_OK;
}

static ICoreWebView2CreateCoreWebView2ControllerCompletedHandlerVtbl g_ctrl_vtbl = {
    (HRESULT(STDMETHODCALLTYPE *)(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler *, REFIID, void **)) wv2_qi,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler *)) wv2_addref,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler *)) wv2_release,
    on_wv2_ctrl,
};

typedef struct {
    ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandlerVtbl *lpVtbl;
    LONG refs;
} EnvHandler;

static HRESULT STDMETHODCALLTYPE on_wv2_env(ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler *self,
                                            HRESULT hr, ICoreWebView2Environment *env) {
    (void) self;
    if (FAILED(hr) || !env) {
        fprintf(stderr, "stomp-webview: CreateCoreWebView2Environment failed (0x%08lx)\n", (unsigned long) hr);
        wv2_finish(1);
        return S_OK;
    }
    W2.env = env;
    ICoreWebView2Environment_AddRef(env);
    CtrlHandler *ch = (CtrlHandler *) calloc(1, sizeof(*ch));
    ch->lpVtbl = &g_ctrl_vtbl;
    ch->refs = 1;
    ICoreWebView2Environment_CreateCoreWebView2Controller(
        env, W2.hwnd, (ICoreWebView2CreateCoreWebView2ControllerCompletedHandler *) ch);
    ICoreWebView2CreateCoreWebView2ControllerCompletedHandler_Release(
        (ICoreWebView2CreateCoreWebView2ControllerCompletedHandler *) ch);
    return S_OK;
}

static ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandlerVtbl g_env_vtbl = {
    (HRESULT(STDMETHODCALLTYPE *)(ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler *, REFIID, void **)) wv2_qi,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler *)) wv2_addref,
    (ULONG(STDMETHODCALLTYPE *)(ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler *)) wv2_release,
    on_wv2_env,
};

static LRESULT CALLBACK wv2_wndproc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
        case WM_SIZE:
            if (W2.controller) {
                RECT rc;
                GetClientRect(hwnd, &rc);
                ICoreWebView2Controller_put_Bounds(W2.controller, rc);
            }
            return 0;
        case WM_XBUTTONDOWN:
            if (W2.view) {
                if (HIWORD(wp) == XBUTTON1) {
                    ICoreWebView2_GoBack(W2.view);
                    return TRUE;
                }
                if (HIWORD(wp) == XBUTTON2) {
                    ICoreWebView2_GoForward(W2.view);
                    return TRUE;
                }
            }
            break;
        case WM_TIMER:
            if (wp == STOMP_TIMER_TIMEOUT) {
                fprintf(stderr, "stomp-webview: timed out after %d ms\n", W2.cfg->timeout_ms);
                wv2_finish(124);
                return 0;
            }
            if (wp == STOMP_TIMER_SETTLE) {
                KillTimer(hwnd, STOMP_TIMER_SETTLE);
                wv2_run_eval();
                return 0;
            }
            break;
        case WM_DESTROY:
            PostQuitMessage(W2.exit_code);
            return 0;
        default:
            break;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

static int run_platform(StompConfig *cfg) {
    memset(&W2, 0, sizeof(W2));
    W2.cfg = cfg;
    CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);

    HMODULE loader = LoadLibraryW(L"WebView2Loader.dll");
    CreateWV2EnvFn create_env = loader
        ? (CreateWV2EnvFn) GetProcAddress(loader, "CreateCoreWebView2EnvironmentWithOptions")
        : NULL;
    if (!create_env) {
        fprintf(stderr, "stomp-webview: WebView2Loader.dll not found\n");
        CoUninitialize();
        return 1;
    }

    WNDCLASSW wc = {0};
    wc.lpfnWndProc = wv2_wndproc;
    wc.hInstance = GetModuleHandleW(NULL);
    wc.lpszClassName = L"StompWebViewWindow";
    RegisterClassW(&wc);

    RECT rc = {0, 0, cfg->width, cfg->height};
    AdjustWindowRect(&rc, WS_OVERLAPPEDWINDOW, FALSE);
    wchar_t *wtitle = utf8_to_wide(cfg->title ? cfg->title : "STomp");
    W2.hwnd = CreateWindowW(wc.lpszClassName, wtitle ? wtitle : L"STomp", WS_OVERLAPPEDWINDOW, CW_USEDEFAULT,
                            CW_USEDEFAULT, rc.right - rc.left, rc.bottom - rc.top, NULL, NULL, wc.hInstance, NULL);
    free(wtitle);
    ShowWindow(W2.hwnd, SW_SHOW);

    wchar_t *wprofile = NULL;
    if (cfg->ephemeral) {
        wchar_t tmp[MAX_PATH];
        GetTempPathW(MAX_PATH, tmp);
        swprintf(W2.temp_profile, MAX_PATH, L"%sstomp-wv-%lu", tmp, (unsigned long) GetCurrentProcessId());
        wprofile = W2.temp_profile;
    } else if (cfg->profile_dir && cfg->profile_dir[0]) {
        wprofile = utf8_to_wide(cfg->profile_dir);
    }

    if (is_automation(cfg)) {
        SetTimer(W2.hwnd, STOMP_TIMER_TIMEOUT, (UINT) cfg->timeout_ms, NULL);
    }

    EnvHandler *eh = (EnvHandler *) calloc(1, sizeof(*eh));
    eh->lpVtbl = &g_env_vtbl;
    eh->refs = 1;
    create_env(NULL, wprofile, NULL, (ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler *) eh);
    ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler_Release(
        (ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler *) eh);

    if (!cfg->ephemeral) free(wprofile);

    MSG m;
    while (GetMessageW(&m, NULL, 0, 0) > 0) {
        TranslateMessage(&m);
        DispatchMessageW(&m);
    }

    if (W2.view) ICoreWebView2_Release(W2.view);
    if (W2.controller) ICoreWebView2Controller_Release(W2.controller);
    if (W2.env) ICoreWebView2Environment_Release(W2.env);
    FreeLibrary(loader);
    CoUninitialize();
    return W2.exit_code;
}

// ---------------------------------------------------------------- macOS (WKWebView)
#elif defined(STOMP_WV_WK)

@interface StompWKWebView : WKWebView
@end

@implementation StompWKWebView
- (void)otherMouseDown:(NSEvent *)event {
    if (event.buttonNumber == 3) {
        if (self.canGoBack) [self goBack];
        return;
    }
    if (event.buttonNumber == 4) {
        if (self.canGoForward) [self goForward];
        return;
    }
    [super otherMouseDown:event];
}

- (BOOL)performKeyEquivalent:(NSEvent *)event {
    NSEventModifierFlags mods = event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
    NSString *ch = event.charactersIgnoringModifiers;
    if ((mods == NSEventModifierFlagOption) && event.keyCode == 123) {
        if (self.canGoBack) [self goBack];
        return YES;
    }
    if ((mods == NSEventModifierFlagOption) && event.keyCode == 124) {
        if (self.canGoForward) [self goForward];
        return YES;
    }
    if ((mods == NSEventModifierFlagCommand) && [ch isEqualToString:@"r"]) {
        [self reload];
        return YES;
    }
    if ((mods == (NSEventModifierFlagCommand | NSEventModifierFlagShift)) &&
        ([ch isEqualToString:@"r"] || [ch isEqualToString:@"R"])) {
        [self reloadFromOrigin];
        return YES;
    }
    if ((mods == NSEventModifierFlagCommand) && ([ch isEqualToString:@"="] || [ch isEqualToString:@"+"])) {
        self.pageZoom = MIN(5.0, self.pageZoom + 0.1);
        return YES;
    }
    if ((mods == NSEventModifierFlagCommand) && [ch isEqualToString:@"-"]) {
        self.pageZoom = MAX(0.25, self.pageZoom - 0.1);
        return YES;
    }
    if ((mods == NSEventModifierFlagCommand) && [ch isEqualToString:@"0"]) {
        self.pageZoom = 1.0;
        return YES;
    }
    return [super performKeyEquivalent:event];
}
@end

@interface StompWKDelegate : NSObject <WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, NSWindowDelegate> {
@public
    StompConfig *cfg;
    NSWindow *window;
    WKWebView *view;
    int automation_started;
    int done;
    int exit_code;
}
- (void)finishWithCode:(int)code;
- (void)runEval:(BOOL)useBody;
- (void)runScreenshot;
- (void)pollSelector;
@end

@implementation StompWKDelegate
- (void)finishWithCode:(int)code {
    if (done) return;
    done = 1;
    exit_code = code;
    [NSApp stop:nil];
}

- (void)windowWillClose:(NSNotification *)notification {
    (void) notification;
    [self finishWithCode:exit_code];
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    (void) controller;
    if ([message.body isKindOfClass:[NSString class]]) {
        fprintf(stderr, "%s\n", [(NSString *) message.body UTF8String]);
        fflush(stderr);
    }
}

- (WKWebView *)webView:(WKWebView *)webView createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
    forNavigationAction:(WKNavigationAction *)navigationAction windowFeatures:(WKWindowFeatures *)windowFeatures {
    (void) configuration;
    (void) windowFeatures;
    if (navigationAction.request.URL) [webView loadRequest:navigationAction.request];
    return nil;
}

- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object change:(NSDictionary *)change
                       context:(void *)context {
    (void) object;
    (void) change;
    (void) context;
    if ([keyPath isEqualToString:@"title"]) {
        NSString *t = view.title;
        if (t.length > 0) window.title = t;
    }
}

- (void)runScreenshot {
    if (done) return;
    if (!cfg->screenshot_path) {
        [self finishWithCode:0];
        return;
    }
    WKSnapshotConfiguration *sc = [[WKSnapshotConfiguration alloc] init];
    [view takeSnapshotWithConfiguration:sc completionHandler:^(NSImage *img, NSError *err) {
        if (!img || err) {
            fprintf(stderr, "stomp-webview: snapshot failed: %s\n", err ? err.localizedDescription.UTF8String : "error");
            [self finishWithCode:1];
            return;
        }
        NSData *tiff = [img TIFFRepresentation];
        NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:tiff];
        NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        NSString *path = [NSString stringWithUTF8String:cfg->screenshot_path];
        if (![png writeToFile:path atomically:YES]) {
            fprintf(stderr, "stomp-webview: failed to write PNG %s\n", cfg->screenshot_path);
            [self finishWithCode:1];
            return;
        }
        FILE *out = cfg->eval_js ? stderr : stdout;
        fprintf(out, "screenshot: %s (%ldx%ld)\n", cfg->screenshot_path, (long) rep.pixelsWide, (long) rep.pixelsHigh);
        fflush(out);
        [self finishWithCode:0];
    }];
}

- (void)runEval:(BOOL)useBody {
    if (done) return;
    if (!cfg->eval_js) {
        [self runScreenshot];
        return;
    }
    char *body = useBody ? build_eval_body_js(cfg->eval_js) : build_eval_expr_js(cfg->eval_js);
    NSString *src = body ? [NSString stringWithUTF8String:body] : @"return 'null';";
    free(body);
    [view callAsyncJavaScript:src arguments:nil inFrame:nil inContentWorld:WKContentWorld.pageWorld
            completionHandler:^(id result, NSError *err) {
        if (err) {
            if (!useBody && [err.localizedDescription containsString:@"SyntaxError"]) {
                [self runEval:YES];
                return;
            }
            fprintf(stderr, "stomp-webview: eval failed: %s\n", err.localizedDescription.UTF8String);
            [self finishWithCode:1];
            return;
        }
        if ([result isKindOfClass:[NSString class]]) {
            fprintf(stdout, "%s\n", [(NSString *) result UTF8String]);
        } else {
            fprintf(stdout, "null\n");
        }
        fflush(stdout);
        [self runScreenshot];
    }];
}

- (void)pollSelector {
    if (done) return;
    char *js = build_selector_js(cfg->wait_selector);
    NSString *src = js ? [NSString stringWithUTF8String:js] : @"false";
    free(js);
    [view evaluateJavaScript:src completionHandler:^(id result, NSError *err) {
        (void) err;
        if ([result respondsToSelector:@selector(boolValue)] && [result boolValue]) {
            [self runEval:NO];
        } else {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t) (50 * NSEC_PER_MSEC)),
                           dispatch_get_main_queue(), ^{ [self pollSelector]; });
        }
    }];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    (void) webView;
    (void) navigation;
    if (!is_automation(cfg) || automation_started || done) return;
    automation_started = 1;
    int delay = effective_wait_ms(cfg);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t) ((int64_t) delay * NSEC_PER_MSEC)),
                   dispatch_get_main_queue(), ^{
        if (cfg->wait_selector && cfg->wait_selector[0]) [self pollSelector];
        else [self runEval:NO];
    });
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)err {
    (void) webView;
    (void) navigation;
    fprintf(stderr, "stomp-webview: load failed: %s\n", err.localizedDescription.UTF8String);
    if (is_automation(cfg)) [self finishWithCode:1];
}
@end

static int run_platform(StompConfig *cfg) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];

        WKWebViewConfiguration *wcfg = [[WKWebViewConfiguration alloc] init];
        if (cfg->ephemeral) {
            wcfg.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
        }
        [wcfg.preferences setValue:@YES forKey:@"developerExtrasEnabled"];

        StompWKDelegate *del = [[StompWKDelegate alloc] init];
        del->cfg = cfg;

        if (cfg->dump_console) {
            [wcfg.userContentController addScriptMessageHandler:del name:@"stompLog"];
            char *hook = build_console_hook_js("window.webkit.messageHandlers.stompLog.postMessage");
            if (hook) {
                WKUserScript *us = [[WKUserScript alloc]
                    initWithSource:[NSString stringWithUTF8String:hook]
                     injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                  forMainFrameOnly:NO];
                [wcfg.userContentController addUserScript:us];
                free(hook);
            }
        }

        NSRect frame = NSMakeRect(0, 0, cfg->width, cfg->height);
        NSUInteger style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable |
                           NSWindowStyleMaskResizable;
        NSWindow *win = [[NSWindow alloc] initWithContentRect:frame styleMask:style
                                                      backing:NSBackingStoreBuffered defer:NO];
        win.title = [NSString stringWithUTF8String:cfg->title ? cfg->title : "STomp"];
        win.delegate = del;

        StompWKWebView *wv = [[StompWKWebView alloc] initWithFrame:frame configuration:wcfg];
        wv.navigationDelegate = del;
        wv.UIDelegate = del;
        wv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [wv addObserver:del forKeyPath:@"title" options:NSKeyValueObservingOptionNew context:nil];

        del->window = win;
        del->view = wv;
        win.contentView = wv;
        [win center];
        [win makeKeyAndOrderFront:nil];

        if (is_automation(cfg)) {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t) ((int64_t) cfg->timeout_ms * NSEC_PER_MSEC)),
                           dispatch_get_main_queue(), ^{
                if (!del->done) {
                    fprintf(stderr, "stomp-webview: timed out after %d ms\n", cfg->timeout_ms);
                    [del finishWithCode:124];
                }
            });
        }

        NSURL *nsurl = [NSURL URLWithString:[NSString stringWithUTF8String:cfg->url]];
        [wv loadRequest:[NSURLRequest requestWithURL:nsurl]];
        [NSApp run];

        [wv removeObserver:del forKeyPath:@"title"];
        return del->exit_code;
    }
}

#else
static int run_platform(StompConfig *cfg) {
    (void) cfg;
    fprintf(stderr, "stomp-webview: unsupported platform\n");
    return 1;
}
#endif

int main(int argc, char **argv) {
    StompConfig cfg;
    int pr = parse_args(argc, argv, &cfg);
    if (pr < 0) return 2;
    if (pr > 0) return 0;
    return run_platform(&cfg);
}
