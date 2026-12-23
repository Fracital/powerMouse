# Wiring Manifest: `async_gen.rs` into `compiler.rs`

Sibling module: `rust/js2wasm/src/async_gen.rs` (follows the `compiler_w3.rs` pattern: `#[path = "async_gen.rs"] mod async_gen;` inside `rust/js2wasm/src/compiler.rs`, using `use super::*;`).

No edits to `lib.rs`, `stdlib.rs`, or `js2wasm_runner` are required.

---

## Hunk 1: Declare `mod async_gen` in `compiler.rs` (after line 21)

Current:

```rust
#[path = "compiler_w3.rs"]
mod compiler_w3;
```

Replacement:

```rust
#[path = "compiler_w3.rs"]
mod compiler_w3;
#[path = "async_gen.rs"]
mod async_gen;
```

---

## Hunk 2: Add `is_async` and `is_generator` to `FunctionPlan` (around line 689)

Current:

```rust
	promoted_slots: HashMap<String, PromotedSlotKind>,
	has_child_fns: bool,
}
```

Replacement:

```rust
	promoted_slots: HashMap<String, PromotedSlotKind>,
	has_child_fns: bool,
	is_async: bool,
	is_generator: bool,
}
```

---

## Hunk 3: Add `l_coro_frame` and `temp_overrides` to `EmitCtx` (around line 735)

Current:

```rust
	try_stack: Vec<TryFrame>,
	opt_short_target: Option<u32>,
}
```

Replacement:

```rust
	try_stack: Vec<TryFrame>,
	opt_short_target: Option<u32>,
	l_coro_frame: Option<u32>,
	temp_overrides: HashMap<(u32, u32), u32>,
}
```

And in `compile_function_plan` where `EmitCtx` is initialized (around line 7555):

Current:

```rust
			try_stack: Vec::new(),
			opt_short_target: None,
		};
```

Replacement:

```rust
			try_stack: Vec::new(),
			opt_short_target: None,
			l_coro_frame: None,
			temp_overrides: HashMap::new(),
		};
```

---

## Hunk 4: Add `async_gen_table_base` and `async_gen` to `Compiler` (around lines 758, 890, 955)

In `struct Compiler`:
Current:

```rust
	pub(crate) stdlib_table_base: u32,
	compiler_table_base: u32,
```

Replacement:

```rust
	pub(crate) stdlib_table_base: u32,
	async_gen_table_base: u32,
	compiler_table_base: u32,
```

In `struct Compiler` (next to `stdlib: StdlibIds,`):
Current:

```rust
	stdlib: StdlibIds,
```

Replacement:

```rust
	stdlib: StdlibIds,
	async_gen: async_gen::AsyncGenIds,
```

In `Compiler::new`:
Current:

```rust
			stdlib_table_base: table_base,
			compiler_table_base: table_base,
```

Replacement:

```rust
			stdlib_table_base: table_base,
			async_gen_table_base: table_base,
			compiler_table_base: table_base,
```

And next to `stdlib: StdlibIds::default(),`:

```rust
			stdlib: StdlibIds::default(),
			async_gen: async_gen::AsyncGenIds::default(),
```

---

## Hunk 5: Initialize `is_async` and `is_generator` in `plan_function` (around line 1088)

Current:

```rust
			promoted_slots: HashMap::new(),
			has_child_fns: false,
		});
```

Replacement:

```rust
			promoted_slots: HashMap::new(),
			has_child_fns: false,
			is_async: false,
			is_generator: false,
		});
```

---

## Hunk 6: Record `is_async` / `is_generator` at all 5 function planning sites + recurse into `AwaitExpression` / `YieldExpression` in `collect_expr`

1. `Statement::FunctionDeclaration(func)` (around line 1212):
   Right after `let child = self.plan_function(...);`:

   ```rust
   self.plans[child].is_async = func.r#async;
   self.plans[child].is_generator = func.generator;
   ```

2. `ExportDefaultDeclarationKind::FunctionDeclaration(func)` (around line 1361):
   Right after `let child = self.plan_function(...);`:

   ```rust
   self.plans[child].is_async = func.r#async;
   self.plans[child].is_generator = func.generator;
   ```

3. `Expression::FunctionExpression(func)` (around line 1391):
   (Covers both function expressions and object literal methods `{ async m() {}, *g() {} }`.)
   Right after `let child = self.plan_function(...);`:

   ```rust
   self.plans[child].is_async = func.r#async;
   self.plans[child].is_generator = func.generator;
   ```

4. `Expression::ArrowFunctionExpression(arrow)` (around line 1413):
   Right after `let child = self.plan_function(...);`:

   ```rust
   self.plans[child].is_async = arrow.r#async;
   ```

5. `ClassElement::MethodDefinition(m)` (around line 1570):
   Right after `let child = self.plan_function(...);`:

   ```rust
   self.plans[child].is_async = func.r#async;
   self.plans[child].is_generator = func.generator;
   ```

6. In `collect_expr` (before `_ => {}` around line 1524):
   ```rust
    		Expression::AwaitExpression(aw) => {
    			self.collect_expr(&aw.argument, plan_idx, None);
    		}
    		Expression::YieldExpression(y) => {
    			if let Some(arg) = &y.argument {
    				self.collect_expr(arg, plan_idx, None);
    			}
    		}
   ```

---

## Hunk 7: Skip slot promotion and inlining for async / generator functions

1. In `promote_slots` (start of `for plan_idx in 0..plan_count` loop):

   ```rust
   if self.plans[plan_idx].is_async || self.plans[plan_idx].is_generator {
       continue;
   }
   ```

2. In `analyze_inlineable_functions` (around line 2184):
   Current:
   ```rust
   if self.plans[child_idx].has_child_fns
       || self.plans[child_idx].params.len() > MAX_CLOSURE_ARGS
   {
       continue;
   }
   ```
   Replacement:
   ```rust
   if self.plans[child_idx].has_child_fns
       || self.plans[child_idx].is_async
       || self.plans[child_idx].is_generator
       || self.plans[child_idx].params.len() > MAX_CLOSURE_ARGS
   {
       continue;
   }
   ```

---

## Hunk 8: Check `temp_overrides` at top of `emit_expr_repr` (around line 9248)

Current:

```rust
	fn emit_expr_repr(
		&mut self,
		expr: &'a Expression<'a>,
		ctx: &mut EmitCtx,
	) -> Result<ExprRepr, String> {
		match expr {
```

Replacement:

```rust
	fn emit_expr_repr(
		&mut self,
		expr: &'a Expression<'a>,
		ctx: &mut EmitCtx,
	) -> Result<ExprRepr, String> {
		if let Some(l_frame) = ctx.l_coro_frame {
			let sp = expr.span();
			if let Some(&slot) = ctx.temp_overrides.get(&(sp.start, sp.end)) {
				ctx.cb
					.local_get(l_frame)
					.i64_load(async_gen::CORO_FRAME_HEADER_BYTES + slot * 8);
				return Ok(ExprRepr::BoxedI64);
			}
		}
		match expr {
```

---

## Hunk 9: Support `Symbol.iterator` and `Symbol.asyncIterator` in `StaticMemberExpression` (around line 9685)

Current:

```rust
				if matches!(&me.object, Expression::Identifier(id) if id.name.as_str() == "Symbol")
					&& prop_name == "hasInstance"
				{
					ctx.cb
						.i32_const(self.str_has_instance as i32)
						.box_tag_from_payload(TAG_HI_STR);
					return Ok(ExprRepr::BoxedI64);
				}
```

Replacement:

```rust
				if matches!(&me.object, Expression::Identifier(id) if id.name.as_str() == "Symbol") {
					if prop_name == "hasInstance" {
						ctx.cb
							.i32_const(self.str_has_instance as i32)
							.box_tag_from_payload(TAG_HI_STR);
						return Ok(ExprRepr::BoxedI64);
					}
					if prop_name == "iterator" {
						ctx.cb
							.i32_const(self.async_gen.str_sym_iterator as i32)
							.box_tag_from_payload(TAG_HI_STR);
						return Ok(ExprRepr::BoxedI64);
					}
					if prop_name == "asyncIterator" {
						ctx.cb
							.i32_const(self.async_gen.str_sym_async_iterator as i32)
							.box_tag_from_payload(TAG_HI_STR);
						return Ok(ExprRepr::BoxedI64);
					}
				}
```

---

## Hunk 10: Use `fn_to_iter_array_ext` in `ForOfStatement` (line 8467) and `ArrayExpression` spread (line 9647)

1. In `Statement::ForOfStatement(fo)` (around line 8467):
   Replace `self.stdlib.fn_to_iter_array` with `self.async_gen.fn_to_iter_array_ext`.

2. In `Expression::ArrayExpression(arr)` `SpreadElement` (around line 9647):
   Replace `self.stdlib.fn_to_iter_array` with `self.async_gen.fn_to_iter_array_ext`.

---

## Hunk 11: Wire function reservation, helper emission, async/gen compilation, and table wrappers (around lines 13481-13506)

Current:

```rust
		self.reserve_extra_runtime_funcs(&mut next_idx);
		self.stdlib_table_base = self.table_base + self.plans.len() as u32;
		self.compiler_table_base = self.stdlib_table_base + STDLIB_WRAP_COUNT;
		self.reserve_stdlib_funcs(&mut next_idx);

		// 5. Emit runtime helper functions
		self.emit_runtime_helpers();
		self.emit_extra_runtime_helpers();
		self.emit_stdlib_helpers();

		// 6. Emit compiled JS functions (polling cancel_flag between every function)
		let plan_count = self.plans.len();
		let mut js_func_indices = Vec::with_capacity(plan_count);
		for plan_idx in 0..plan_count {
			if self.is_cancelled() {
				return Err("JsToWasm: compilation cancelled".to_owned());
			}
			let body = self.compile_function_plan(plan_idx)?;
			let idx = self.add_func(self.fn_closure_sig_type_idx, body);
			js_func_indices.push(idx);
		}
		let stdlib_wrappers = self.emit_stdlib_table_wrappers();
		js_func_indices.extend(stdlib_wrappers);
		let compiler_wrappers = self.emit_compiler_table_wrappers();
		js_func_indices.extend(compiler_wrappers);
```

Replacement:

```rust
		self.reserve_extra_runtime_funcs(&mut next_idx);
		let async_gen_plan_count = self
			.plans
			.iter()
			.filter(|p| p.is_async || p.is_generator)
			.count() as u32;
		self.stdlib_table_base = self.table_base + self.plans.len() as u32;
		self.async_gen_table_base = self.stdlib_table_base + STDLIB_WRAP_COUNT;
		let async_gen_step_base = self.async_gen_table_base + async_gen::ASYNC_GEN_WRAP_COUNT;
		self.compiler_table_base = async_gen_step_base + async_gen_plan_count;
		self.reserve_stdlib_funcs(&mut next_idx);
		self.reserve_async_gen_funcs(&mut next_idx);

		// 5. Emit runtime helper functions
		self.emit_runtime_helpers();
		self.emit_extra_runtime_helpers();
		self.emit_stdlib_helpers();
		self.emit_async_gen_helpers();

		// 6. Emit compiled JS functions (polling cancel_flag between every function)
		let plan_count = self.plans.len();
		let mut js_func_indices = Vec::with_capacity(plan_count);
		let mut async_gen_step_bodies: Vec<Vec<u8>> = Vec::with_capacity(async_gen_plan_count as usize);
		let mut next_step_table_idx = async_gen_step_base;
		for plan_idx in 0..plan_count {
			if self.is_cancelled() {
				return Err("JsToWasm: compilation cancelled".to_owned());
			}
			let body = if self.plans[plan_idx].is_async || self.plans[plan_idx].is_generator {
				let step_tidx = next_step_table_idx;
				next_step_table_idx += 1;
				let (entry_body, step_body) =
					self.compile_async_or_gen_plan(plan_idx, step_tidx)?;
				async_gen_step_bodies.push(step_body);
				entry_body
			} else {
				self.compile_function_plan(plan_idx)?
			};
			let idx = self.add_func(self.fn_closure_sig_type_idx, body);
			js_func_indices.push(idx);
		}
		let stdlib_wrappers = self.emit_stdlib_table_wrappers();
		js_func_indices.extend(stdlib_wrappers);
		let async_gen_wrappers = self.emit_async_gen_table_wrappers();
		js_func_indices.extend(async_gen_wrappers);
		for step_body in async_gen_step_bodies {
			let idx = self.add_func(self.fn_closure_sig_type_idx, step_body);
			js_func_indices.push(idx);
		}
		let compiler_wrappers = self.emit_compiler_table_wrappers();
		js_func_indices.extend(compiler_wrappers);
```

---

## Expected New Symbols Provided by `async_gen.rs`

- `async_gen::AsyncGenIds`
- `async_gen::ASYNC_GEN_WRAP_COUNT` (9)
- `async_gen::CORO_FRAME_HEADER_BYTES` (96)
- `Compiler::reserve_async_gen_funcs(&mut self, next_idx: &mut u32)`
- `Compiler::emit_async_gen_helpers(&mut self)`
- `Compiler::emit_async_gen_table_wrappers(&mut self) -> Vec<u32>`
- `Compiler::compile_async_or_gen_plan(&mut self, plan_idx: usize, step_table_idx: u32) -> Result<(Vec<u8>, Vec<u8>), String>`
