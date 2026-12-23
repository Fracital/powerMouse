//! `js2wasm_cli` library: persistent `js2wasm` + Cranelift JIT session,
//! Node core module surface (`node:*` and bare specifiers), and REPL driver.

pub mod cli;
pub mod jit_host;
pub mod node;
pub mod repl;
pub mod session;
pub mod value;

pub use session::{EvalResult, Session};
pub use value::JsVal;
