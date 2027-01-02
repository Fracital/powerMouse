//! C-ABI v1 boundary exported for holyWisp `dlopen` atomic HMR.

use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;
use std::time::Duration;

use crate::bundler::{bundle_page_with_ws, BundlerConfig, EdgeCache};
use crate::fetch::{EgressCheckFn, HttpFetcher};
use crate::ws_handoff::WsHandoffPool;

pub const HW_STOMP_EDGE_ABI_VERSION: u32 = 1;

pub type HwStompEmitFn =
    Option<unsafe extern "C" fn(ud: *mut c_void, chunk: *const u8, len: usize, is_final: c_int) -> c_int>;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct HwStompEdgeHostV1 {
    pub abi_version: u32,
    pub host_ctx: *mut c_void,
    pub egress_check_addr:
        Option<unsafe extern "C" fn(host_ctx: *mut c_void, ip_str: *const c_char) -> c_int>,
    pub redis_get: Option<
        unsafe extern "C" fn(
            host_ctx: *mut c_void,
            key: *const c_char,
            val_out: *mut *mut c_char,
            len_out: *mut usize,
        ) -> c_int,
    >,
    pub redis_set: Option<
        unsafe extern "C" fn(
            host_ctx: *mut c_void,
            key: *const c_char,
            val: *const c_void,
            len: usize,
            ttl_ms: u64,
        ) -> c_int,
    >,
    pub free_buf: Option<unsafe extern "C" fn(ptr: *mut c_void)>,
    pub log: Option<unsafe extern "C" fn(host_ctx: *mut c_void, level: c_int, msg: *const c_char)>,
}

unsafe impl Send for HwStompEdgeHostV1 {}
unsafe impl Sync for HwStompEdgeHostV1 {}

#[repr(C)]
pub struct HwStompEdgeV1 {
    pub abi_version: u32,
    pub init: Option<
        unsafe extern "C" fn(
            host: *const HwStompEdgeHostV1,
            config_json: *const c_char,
            err: *mut c_char,
            err_cap: usize,
        ) -> *mut c_void,
    >,
    pub bundle_page: Option<
        unsafe extern "C" fn(
            state: *mut c_void,
            req_buf: *const u8,
            req_len: usize,
            client_ip: *const c_char,
            emit_chunk: HwStompEmitFn,
            emit_ud: *mut c_void,
            err: *mut c_char,
            err_cap: usize,
        ) -> c_int,
    >,
    pub destroy: Option<unsafe extern "C" fn(state: *mut c_void)>,
}

struct HostRedisCache {
    host: HwStompEdgeHostV1,
}

impl EdgeCache for HostRedisCache {
    fn get(&self, key: &str) -> Option<Vec<u8>> {
        let get_fn = self.host.redis_get?;
        let ckey = CString::new(key).ok()?;
        let mut val_ptr: *mut c_char = std::ptr::null_mut();
        let mut val_len: usize = 0;
        let rc = unsafe { get_fn(self.host.host_ctx, ckey.as_ptr(), &mut val_ptr, &mut val_len) };
        if rc != 0 || val_ptr.is_null() {
            return None;
        }
        let bytes = unsafe { std::slice::from_raw_parts(val_ptr as *const u8, val_len).to_vec() };
        if let Some(free_fn) = self.host.free_buf {
            unsafe { free_fn(val_ptr as *mut c_void) };
        }
        Some(bytes)
    }

    fn set(&self, key: &str, val: &[u8], ttl_ms: u64) {
        let Some(set_fn) = self.host.redis_set else {
            return;
        };
        let Ok(ckey) = CString::new(key) else {
            return;
        };
        unsafe {
            let _ = set_fn(
                self.host.host_ctx,
                ckey.as_ptr(),
                val.as_ptr() as *const c_void,
                val.len(),
                ttl_ms,
            );
        }
    }
}

struct PluginState {
    host: Option<HwStompEdgeHostV1>,
    config: BundlerConfig,
    fetcher: HttpFetcher,
    redis_cache: Option<HostRedisCache>,
    ws_pool: Arc<WsHandoffPool>,
}

impl PluginState {
    fn log(&self, level: c_int, msg: &str) {
        if let Some(host) = &self.host {
            if let Some(log_fn) = host.log {
                if let Ok(cmsg) = CString::new(msg) {
                    unsafe { log_fn(host.host_ctx, level, cmsg.as_ptr()) };
                }
            }
        }
    }
}

unsafe fn write_err(err: *mut c_char, err_cap: usize, msg: &str) {
    if err.is_null() || err_cap == 0 {
        return;
    }
    let bytes = msg.as_bytes();
    let n = bytes.len().min(err_cap - 1);
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), err as *mut u8, n);
    *err.add(n) = 0;
}

unsafe extern "C" fn stomp_edge_init(
    host: *const HwStompEdgeHostV1,
    config_json: *const c_char,
    err: *mut c_char,
    err_cap: usize,
) -> *mut c_void {
    let res = catch_unwind(AssertUnwindSafe(|| {
        let host_copy = if host.is_null() {
            None
        } else {
            let h = *host;
            if h.abi_version != HW_STOMP_EDGE_ABI_VERSION {
                let mut msg = String::with_capacity(39);
                msg.push_str("unsupported host abi_version ");
                let mut buf = [0u8; 10];
                let mut i = buf.len();
                let mut v = h.abi_version;
                if v == 0 {
                    i -= 1;
                    buf[i] = b'0';
                } else {
                    while v > 0 {
                        i -= 1;
                        buf[i] = b'0' + (v % 10) as u8;
                        v /= 10;
                    }
                }
                msg.push_str(std::str::from_utf8(&buf[i..]).unwrap());
                write_err(err, err_cap, &msg);
                return std::ptr::null_mut();
            }
            Some(h)
        };

        let config = if config_json.is_null() {
            BundlerConfig::default()
        } else {
            match CStr::from_ptr(config_json).to_str() {
                Ok(s) => BundlerConfig::from_json_str(s),
                Err(_) => BundlerConfig::default(),
            }
        };

        let egress_check: Option<EgressCheckFn> = host_copy.and_then(|h| {
            let check_fn = h.egress_check_addr?;
            let ctx_addr = h.host_ctx as usize;
            Some(Arc::new(move |ip: &str| {
                let Ok(cip) = CString::new(ip) else {
                    return false;
                };
                unsafe { check_fn(ctx_addr as *mut c_void, cip.as_ptr()) == 1 }
            }) as EgressCheckFn)
        });

        let fetcher = HttpFetcher {
            timeout: Duration::from_millis(config.timeout_ms),
            max_body_bytes: config.max_entry_bytes,
            max_redirects: 10,
            egress_check,
        };

        let redis_cache = host_copy.and_then(|h| {
            if h.redis_get.is_some() || h.redis_set.is_some() {
                Some(HostRedisCache { host: h })
            } else {
                None
            }
        });

        crate::discord_qr::warm_rsa_pool();
        let state = Box::new(PluginState {
            host: host_copy,
            config,
            fetcher,
            redis_cache,
            ws_pool: Arc::new(WsHandoffPool::default()),
        });
        state.log(1, "stomp_edge v1 initialized");
        Box::into_raw(state) as *mut c_void
    }));

    match res {
        Ok(ptr) => ptr,
        Err(_) => {
            write_err(err, err_cap, "panic inside stomp_edge_init");
            std::ptr::null_mut()
        }
    }
}

unsafe extern "C" fn stomp_edge_bundle_page(
    state: *mut c_void,
    req_buf: *const u8,
    req_len: usize,
    client_ip: *const c_char,
    emit_chunk: HwStompEmitFn,
    emit_ud: *mut c_void,
    err: *mut c_char,
    err_cap: usize,
) -> c_int {
    let res = catch_unwind(AssertUnwindSafe(|| {
        if state.is_null() {
            write_err(err, err_cap, "null plugin state");
            return -1;
        }
        if req_buf.is_null() || req_len == 0 {
            write_err(err, err_cap, "empty request buffer");
            return -1;
        }
        let Some(emit_fn) = emit_chunk else {
            write_err(err, err_cap, "null emit_chunk callback");
            return -1;
        };

        let st = &*(state as *const PluginState);
        let req_slice = std::slice::from_raw_parts(req_buf, req_len);
        let verified_ip = if client_ip.is_null() {
            None
        } else {
            CStr::from_ptr(client_ip).to_str().ok().filter(|s| !s.is_empty())
        };
        let cache_ref: Option<&dyn EdgeCache> = st.redis_cache.as_ref().map(|c| c as &dyn EdgeCache);
        let ud_addr = emit_ud as usize;

        match bundle_page_with_ws(
            req_slice,
            &st.config,
            &st.fetcher,
            cache_ref,
            verified_ip,
            Some(st.ws_pool.clone()),
            st.fetcher.egress_check.clone(),
            move |chunk, is_final| {
                emit_fn(
                    ud_addr as *mut c_void,
                    chunk.as_ptr(),
                    chunk.len(),
                    if is_final { 1 } else { 0 },
                )
            },
        ) {
            Ok(_) => 0,
            Err(e) => {
                write_err(err, err_cap, &e);
                st.log(2, &e);
                -1
            }
        }
    }));

    match res {
        Ok(code) => code,
        Err(_) => {
            write_err(err, err_cap, "panic inside stomp_edge_bundle_page");
            -1
        }
    }
}

unsafe extern "C" fn stomp_edge_destroy(state: *mut c_void) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if !state.is_null() {
            let boxed = Box::from_raw(state as *mut PluginState);
            boxed.log(1, "stomp_edge v1 destroyed");
            drop(boxed);
        }
    }));
}

static VTABLE: HwStompEdgeV1 = HwStompEdgeV1 {
    abi_version: HW_STOMP_EDGE_ABI_VERSION,
    init: Some(stomp_edge_init),
    bundle_page: Some(stomp_edge_bundle_page),
    destroy: Some(stomp_edge_destroy),
};

#[no_mangle]
pub extern "C" fn hw_stomp_edge_v1_entry() -> *const HwStompEdgeV1 {
    &VTABLE
}

/// Optional C-ABI v1 symbol for holyWisp WebSocket handoff adoption.
///
/// Claims a single-use pre-dialed WebSocket session by 32-hex-char lowercase `token`,
/// attaches a non-blocking `AF_UNIX` `SOCK_STREAM` socketpair to the live rustls WS
/// pump, writes holyWisp's end to `*out_fd`, and returns `0` (or `-1` if invalid,
/// unknown, expired, or already claimed).
#[no_mangle]
pub unsafe extern "C" fn hw_stomp_edge_ws_take_v1(
    state: *mut c_void,
    token: *const c_char,
    out_fd: *mut c_int,
) -> c_int {
    let res = catch_unwind(AssertUnwindSafe(|| {
        if state.is_null() || token.is_null() || out_fd.is_null() {
            return -1;
        }
        let Ok(tok) = CStr::from_ptr(token).to_str() else {
            return -1;
        };
        let st = &*(state as *const PluginState);
        match st.ws_pool.take_fd(tok) {
            Ok(fd) => {
                *out_fd = fd;
                0
            }
            Err(()) => -1,
        }
    }));
    res.unwrap_or(-1)
}
