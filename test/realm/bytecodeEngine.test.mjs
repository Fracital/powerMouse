import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const realmMod = await import('../../dist/realm.mjs');
const {
	BytecodeEngine,
	compileToBytecode,
	createContext,
	deserializeEstg,
	disposeContext,
	ESTG_MAGIC,
	ESTG_VERSION,
	Script,
	serializeEstg,
} = realmMod;

describe('StompVM cachedData (ESTG v1) and BytecodeEngine AOT + Tiered JIT', () => {
	it('produces valid ESTG v1 cachedData, reloads with zero re-parse, and rejects tampered/mismatched data', () => {
		const source = `
			var total = 0;
			for (var i = 1; i <= 10; i++) {
				total += i;
			}
			total;
		`;
		const s1 = new Script(source, {
			filename: 'sum.js',
			produceCachedData: true,
			executionMode: 'bytecode',
		});
		assert.equal(s1.cachedDataProduced, true);
		assert.equal(s1.cachedDataRejected, false);

		const cached = s1.createCachedData();
		assert.ok(cached instanceof Uint8Array);
		assert.equal(cached[0], ESTG_MAGIC[0]);
		assert.equal(cached[1], ESTG_MAGIC[1]);
		assert.equal(cached[2], ESTG_MAGIC[2]);
		assert.equal(cached[3], ESTG_MAGIC[3]);
		const view = new DataView(
			cached.buffer,
			cached.byteOffset,
			cached.byteLength,
		);
		assert.equal(view.getUint32(4, true), ESTG_VERSION);

		// Reload from valid cachedData
		const s2 = new Script(source, {
			filename: 'sum.js',
			cachedData: cached,
			executionMode: 'bytecode',
		});
		assert.equal(s2.cachedDataRejected, false);
		assert.equal(s2.stats().cachedDataHits, 1);

		const ctx = createContext({});
		assert.equal(s2.runInContext(ctx), 55);
		disposeContext(ctx);

		// Tampered byte in payload must be rejected
		const tampered = new Uint8Array(cached);
		tampered[tampered.length - 1] ^= 0xff;
		const sTampered = new Script(source, {
			filename: 'sum.js',
			cachedData: tampered,
			executionMode: 'bytecode',
		});
		assert.equal(sTampered.cachedDataRejected, true);
		assert.equal(sTampered.stats().cachedDataRejected, 1);

		// Source mismatch (different SHA-256) must be rejected
		const sMismatch = new Script(`${source}\n/* changed */`, {
			filename: 'sum.js',
			cachedData: cached,
			executionMode: 'bytecode',
		});
		assert.equal(sMismatch.cachedDataRejected, true);

		// Direct serialize/deserialize round-trip check
		const mod = compileToBytecode(source, 'sum.js');
		assert.ok(mod !== null);
		const bin = serializeEstg(mod);
		assert.ok(deserializeEstg(bin, source) !== null);
		assert.equal(deserializeEstg(bin, 'other'), null);
	});

	it('applies real AOT constant folding and dead-branch elimination that reduce op count', () => {
		const source = `
			var x = 10 + 20 * 3 + (4 << 2);
			if (false) {
				var dead1 = 1 + 2 + 3 + 4 + 5;
				var dead2 = dead1 * 99;
			} else {
				var live = true ? (100 - 14) : 9999;
			}
			while (false) {
				x = x + 1;
			}
			x + live;
		`;
		const mod = compileToBytecode(source, 'aot.js');
		assert.ok(mod !== null);
		assert.ok(
			mod.aot.foldedConstants >= 4,
			`expected >=4 folded constants, got ${mod.aot.foldedConstants}`,
		);
		assert.ok(
			mod.aot.deadBranchesEliminated >= 3,
			`expected >=3 dead branches eliminated, got ${mod.aot.deadBranchesEliminated}`,
		);
		assert.ok(
			mod.aot.optimizedOps < mod.aot.originalOps,
			`expected optimizedOps (${mod.aot.optimizedOps}) < originalOps (${mod.aot.originalOps})`,
		);

		const engine = new BytecodeEngine(mod, { executionMode: 'bytecode' });
		const env = {};
		assert.equal(engine.execute(env), 172);
		assert.ok(engine.stats().aotOptimizedOps > 0);
	});

	it('executes Tier 1 bytecode VM accurately for closures, objects, arrays, ICs, loops, try/catch, and virtualized globals', () => {
		const source = `
			function makeCounter(start) {
				var count = start;
				return function(step) {
					count += step;
					return count;
				};
			}
			var inc = makeCounter(10);
			var a = inc(5);
			var b = inc(7);

			var items = [{ v: 3 }, { v: 7 }, { v: 11 }, { v: 19 }];
			var sum = 0;
			for (var i = 0; i < items.length; i++) {
				if (i === 1) continue;
				sum += items[i].v;
			}

			var caught = '';
			try {
				throw 'boom-err';
			} catch (e) {
				caught = e;
			}

			hostMultiplier * (a + b + sum) + ':' + caught;
		`;
		const script = new Script(source, { executionMode: 'bytecode' });
		const ctx = createContext({ hostMultiplier: 2 });
		const out = script.runInContext(ctx);
		// a=15, b=22, sum=3+11+19=33 => 2 * (15 + 22 + 33) = 140
		assert.equal(out, '140:boom-err');
		const st = script.stats();
		assert.equal(st.tier, 'bytecode');
		assert.equal(st.jitPromotions, 0);
		assert.ok(st.icHits > 0, `expected IC hits > 0, got ${st.icHits}`);
		disposeContext(ctx);
	});

	it('promotes hot bytecode functions to Tier 2 JIT at hotThreshold with identical results', () => {
		const source = `
			function fibIter(n) {
				var a = 0;
				var b = 1;
				for (var i = 0; i < n; i++) {
					var t = a + b;
					a = b;
					b = t;
				}
				return a;
			}
			var acc = 0;
			for (var k = 0; k < 25; k++) {
				acc += fibIter(20);
			}
			acc;
		`;
		const bcOnly = new Script(source, { executionMode: 'bytecode' });
		const tiered = new Script(source, {
			executionMode: 'tiered',
			hotThreshold: 5,
		});

		const ctx1 = createContext({});
		const ctx2 = createContext({});
		const bcRes = bcOnly.runInContext(ctx1);
		const jitRes = tiered.runInContext(ctx2);

		assert.equal(bcRes, 25 * 6765);
		assert.equal(jitRes, bcRes);
		assert.equal(tiered.stats().tier, 'jit');
		assert.ok(tiered.stats().jitPromotions >= 1);

		// Second call runs on promoted Tier 2 JIT path
		assert.equal(tiered.runInContext(ctx2), bcRes);
		disposeContext(ctx1);
		disposeContext(ctx2);
	});

	it('tokenizes all operators, hex/sci numbers, escaped/unescaped strings, and round-trips non-ASCII ESTG', () => {
		const source = `
			var hex = 0x1aF;
			var plain = "hello";
			var esc = "a\\nb\\rc\\td\\0\\\\\\"e";
			var uni = "héllo 世界 🚀";
			var n = (hex === 431 && hex !== 0 && hex >= 1 && hex <= 500) ? (hex >>> 1) + (2 ** 3) : 0;
			var m = (10 >> 1) + (3 << 1) - (7 % 4);
			plain + ':' + esc.length + ':' + uni + ':' + (n + m);
		`;
		const mod = compileToBytecode(source, 'lex.js');
		assert.ok(mod !== null);
		const bin = serializeEstg(mod);
		const reloaded = deserializeEstg(bin, source);
		assert.ok(reloaded !== null);

		const eng = new BytecodeEngine(reloaded, { executionMode: 'bytecode' });
		const out = eng.execute({});
		assert.equal(out, 'hello:11:héllo 世界 🚀:231');
	});

	it('returns null cleanly when compile hits unsupported syntax or break/continue across try/finally', () => {
		assert.equal(compileToBytecode('var o = { n: 1 }; o.n++;', 'upd.js'), null);
		assert.equal(
			compileToBytecode(
				'var x = 0; for (var i = 0; i < 3; i++) { try { break; } finally { x++; } } x;',
				'brk.js',
			),
			null,
		);
		assert.equal(
			compileToBytecode(
				'var x = 0; for (var i = 0; i < 3; i++) { try { continue; } finally { x++; } } x;',
				'cont.js',
			),
			null,
		);
		assert.equal(
			compileToBytecode(
				'for (var i = 0; i < 3; i++) { try { break; } catch (e) {} }',
				'trybrk.js',
			),
			null,
		);

		// End-to-end StompVM fallback produces exact ECMA-262 results.
		const ctx = createContext({});
		try {
			assert.equal(
				new Script(
					'var x = 0; for (var i = 0; i < 3; i++) { try { break; } finally { x++; } } x;',
					{ executionMode: 'bytecode' },
				).runInContext(ctx),
				1,
			);
			assert.equal(
				new Script(
					'var x = 0; for (var i = 0; i < 3; i++) { try { continue; } finally { x++; } } x;',
					{ executionMode: 'bytecode' },
				).runInContext(ctx),
				3,
			);
		} finally {
			disposeContext(ctx);
		}
	});

	it('supports recursive named function expressions and hoists FuncDecl after return', () => {
		const modRec = compileToBytecode(
			'var f = function fact(n) { if (n <= 1) return 1; return n * fact(n - 1); }; f(5) + ":" + typeof fact;',
			'rec.js',
		);
		assert.ok(modRec !== null);
		assert.equal(
			new BytecodeEngine(modRec, { executionMode: 'bytecode' }).execute({}),
			'120:undefined',
		);

		const modHoist = compileToBytecode(
			'function outer() { return inner(); function inner() { return 42; } } outer();',
			'hoist.js',
		);
		assert.ok(modHoist !== null);
		assert.equal(
			new BytecodeEngine(modHoist, { executionMode: 'bytecode' }).execute({}),
			42,
		);
	});

	it('hoists vars and mutual FuncDecls, preserves uninit var, ignores NFE reassign, and binds computed call this', () => {
		const run = (src) => {
			const mod = compileToBytecode(src, 'wave9.js');
			assert.ok(mod !== null, `expected bytecode compile for: ${src}`);
			return new BytecodeEngine(mod, { executionMode: 'bytecode' }).execute({
				String,
			});
		};

		// Two-pass FuncDecl hoisting supports mutual recursion.
		assert.equal(
			run(
				'(function(){ function a(n){ return n <= 0 ? "ok" : b(n - 1); } function b(n){ return a(n); } return a(3); })();',
			),
			'ok',
		);

		// var hoisting lets closures capture later var bindings as upvalues.
		assert.equal(
			run(
				'(function(){ var s = ""; function f(){ try { s += "t"; throw "x"; } catch (e) { s += "c:" + e; return "ret"; } finally { s += ":f"; } } return f() + "|" + s; })();',
			),
			'ret|tc:x:f',
		);
		assert.equal(
			run(
				'(function(){ function read(){ return x; } if (true) { var x = 123; } return read(); })();',
			),
			123,
		);
		assert.equal(
			run(
				'(function(){ var calls = 0; function tick(v){ calls++; return v; } var a = false && tick(1); var b = true || tick(2); var c = 0 ?? tick(3); var d = null ?? tick(4); return [a, b, c, d, calls].join(","); })();',
			),
			'false,true,0,4,1',
		);

		// Uninitialized var declarations do not overwrite existing values or params.
		assert.equal(run('(function(){ var x = 42; var x; return x; })();'), 42);
		assert.equal(
			run('(function(){ function f(x){ var x; return x; } return f(99); })();'),
			99,
		);

		// Named function expression self-binding is immutable in sloppy mode.
		assert.equal(
			run(
				'(function(){ var f = function self(){ var r = (self = 123); return r + ":" + typeof self; }; return f(); })();',
			),
			'123:function',
		);
		assert.equal(
			run(
				'(function(){ var f = function self(){ var self = 99; return self; }; return f(); })();',
			),
			99,
		);

		// Computed member calls preserve `this` receiver via OP.CALL_ELEM.
		assert.equal(
			run(
				'(function(){ var o = { v: 10, add: function(n){ return this.v + n; } }; var k = "add"; return o[k](5); })();',
			),
			15,
		);
		assert.equal(
			run(
				'(function(){ var o = { v: 42, get: function(){ return this.v; } }; var k = "get"; return o[k](); })();',
			),
			42,
		);
	});

	it('preserves hoisted var shadowing across eliminated dead branches and round-trips OP.CALL_ELEM in ESTG', () => {
		const run = (src) => {
			const mod = compileToBytecode(src, 'wave10.js');
			assert.ok(mod !== null, `expected bytecode compile for: ${src}`);
			return new BytecodeEngine(mod, { executionMode: 'bytecode' }).execute({});
		};

		// Dead-branch elimination must retain hoisted var names so outer bindings are shadowed.
		assert.equal(
			run(
				'(function(){ var x = "outer"; return (function(){ if (false) { var x = "inner"; } return x; })(); })();',
			),
			undefined,
		);
		assert.equal(
			run(
				'(function(){ var x = "outer"; return (function(){ if (true) { return x; } else { var x = "inner"; } })(); })();',
			),
			undefined,
		);
		assert.equal(
			run(
				'(function(){ var x = "outer"; return (function(){ while (false) { var x = "inner"; } return x; })(); })();',
			),
			undefined,
		);
		assert.equal(
			run(
				'(function(){ var x = "outer"; return (function(){ for (; false; ) { var x = "inner"; } return x; })(); })();',
			),
			undefined,
		);
		assert.equal(
			run(
				'(function(){ var x = "outer"; return (function(){ return x; var x = "inner"; })(); })();',
			),
			undefined,
		);

		// ESTG v1 binary round-trip preserves OP.CALL_ELEM receiver binding and immutable NFE self-binding.
		const src =
			'(function(){ var o = { v: 10, add: function(n){ return this.v + n; } }; var k = "add"; var f = function self(n){ self = 999; return n <= 1 ? 1 : n * self(n - 1); }; return o[k](5) + ":" + f(4); })();';
		const mod = compileToBytecode(src, 'estg_wave10.js');
		assert.ok(mod !== null);
		const reloaded = deserializeEstg(serializeEstg(mod), src);
		assert.ok(reloaded !== null);
		assert.equal(
			new BytecodeEngine(reloaded, { executionMode: 'bytecode' }).execute({}),
			'15:24',
		);
	});

	it('bails out on invalid assignment and update LHS inside dead branches', () => {
		assert.equal(
			compileToBytecode('if (false) { var x = (--1); }', 'bad_pre.js'),
			null,
		);
		assert.equal(compileToBytecode('if (false) { 1++; }', 'bad_post.js'), null);
		assert.equal(
			compileToBytecode('if (false) { 1 = 2; }', 'bad_assign.js'),
			null,
		);
	});

	it('compiles nested FuncDecl, bails on delete, and coerces ++/-- operands to numeric', () => {
		const run = (src) => {
			const mod = compileToBytecode(src, 'wave29.js');
			assert.ok(mod !== null, `expected bytecode for: ${src}`);
			return new BytecodeEngine(mod, { jit: false }).execute({
				NaN,
				Infinity,
				undefined,
				Object,
				String,
			});
		};

		// Nested function declarations inside if/else/try/block statements.
		assert.equal(
			run(
				'(function(){ var a = 1, b = 2, x = 0; if (false) { function helper(u){ return u + a; } x = helper(1); } else { function helper(u){ return u + b; } x = helper(2); } return x; })();',
			),
			4,
		);
		assert.equal(
			run(
				'(function(){ var a = 10, x = 0; try { function helper(u){ return u + a; } x = helper(5); } catch (e) { a = 99; } return a + ":" + x; })();',
			),
			'10:15',
		);
		assert.equal(
			run(
				'(function(){ var b = 3, y = 0; { function inner(v){ return v * 2 + b; } y = inner(4); } return y; })();',
			),
			11,
		);

		// delete must bail to native evaluation rather than misparse as an identifier.
		assert.equal(
			compileToBytecode(
				'var o = { p: 1 }; delete o.p; o.p === undefined;',
				'del.js',
			),
			null,
		);

		// Prefix and postfix ++/-- must coerce strings, arrays, and objects with ToNumber.
		assert.equal(
			run(
				'(function(){ var s = "number"; var old = s++; return String(old) + ":" + String(s); })();',
			),
			'NaN:NaN',
		);
		assert.equal(
			run(
				'(function(){ var n = "5"; var old = n++; return String(old) + ":" + String(n); })();',
			),
			'5:6',
		);
		assert.equal(
			run('(function(){ var a = [1, 2]; a++; return String(a); })();'),
			'NaN',
		);
		assert.equal(
			run('(function(){ var o = { p: 1 }; o++; return String(o); })();'),
			'NaN',
		);
	});

	it('evaluates compound member assignment receiver and key exactly once', () => {
		const run = (src) => {
			const mod = compileToBytecode(src, 'wave30.js');
			assert.ok(mod !== null, `expected bytecode for: ${src}`);
			return new BytecodeEngine(mod, { jit: false }).execute({
				NaN,
				Infinity,
				undefined,
				Object,
				String,
			});
		};

		assert.equal(
			run(
				'(function(){ var n = 0; var o = { p: 1 }; function getO(){ n++; return o; } var r = (getO().p += 2); return n + ":" + o.p + ":" + r; })();',
			),
			'1:3:3',
		);
		assert.equal(
			run(
				'(function(){ var no = 0, nk = 0; var o = { p: 10 }; function getO(){ no++; return o; } function getK(){ nk++; return "p"; } var r = (getO()[getK()] += 5); return no + ":" + nk + ":" + o.p + ":" + r; })();',
			),
			'1:1:15:15',
		);
		assert.equal(
			run(
				'var no = 0, nk = 0; var o = { p: 4 }; function getO(){ no++; return o; } function getK(){ nk++; return "p"; } getO()[getK()] *= 3; no + ":" + nk + ":" + o.p;',
			),
			'1:1:12',
		);
	});

	it('bails on for-let/const with closures and unshadowed arguments inside functions', () => {
		assert.equal(
			compileToBytecode(
				'(function(){ var fns = []; for (let i = 0; i < 3; i++) { fns.push(function(){ return i; }); } return fns[0](); })();',
				'for_let_closure.js',
			),
			null,
		);
		// Closure-free for(let ...) stays on the bytecode VM fast path.
		const fastForLet = compileToBytecode(
			'(function(){ var s = 0; for (let i = 0; i < 4; i++) { s += i; } return s; })();',
			'for_let_fast.js',
		);
		assert.ok(fastForLet !== null);
		assert.equal(new BytecodeEngine(fastForLet, { jit: false }).execute({}), 6);

		assert.equal(
			compileToBytecode(
				'(function(a, b){ return arguments.length + ":" + arguments[0]; })(10, 20, 30);',
				'args_len.js',
			),
			null,
		);
		assert.equal(
			compileToBytecode(
				'(function(){ return arguments.length; })(99);',
				'args_no_params.js',
			),
			null,
		);
		// Shadowed parameter named arguments still compiles and runs cleanly.
		const shadowedArgs = compileToBytecode(
			'(function(arguments){ return arguments + 1; })(41);',
			'args_shadowed.js',
		);
		assert.ok(shadowedArgs !== null);
		assert.equal(
			new BytecodeEngine(shadowedArgs, { jit: false }).execute({}),
			42,
		);
	});

	it('bails on lexical-this arrows, direct eval, shadowed catch, for-let init closures, and unparenthesized ?? mixing', () => {
		// Arrow referencing lexical `this` bails to native eval.
		assert.equal(
			compileToBytecode(
				'(function(){ var o = { v: 7, make: function(){ return () => this.v; } }; return o.make()(); })();',
				'arrow_this.js',
			),
			null,
		);
		// Arrow without `this` stays on bytecode VM.
		const fastArrow = compileToBytecode(
			'(function(){ var inc = (x) => x + 1; return inc(41); })();',
			'arrow_fast.js',
		);
		assert.ok(fastArrow !== null);
		assert.equal(new BytecodeEngine(fastArrow, { jit: false }).execute({}), 42);

		// Direct eval bails to native eval; shadowed eval compiles normally.
		assert.equal(
			compileToBytecode(
				'(function(){ var x = 1; return eval("x + 1"); })();',
				'direct_eval.js',
			),
			null,
		);
		const shadowedEval = compileToBytecode(
			'(function(eval){ return eval(41); })(function(n){ return n + 1; });',
			'shadowed_eval.js',
		);
		assert.ok(shadowedEval !== null);
		assert.equal(
			new BytecodeEngine(shadowedEval, { jit: false }).execute({}),
			42,
		);

		// Shadowed catch parameter bails so outer var/let is not overwritten.
		assert.equal(
			compileToBytecode(
				'(function(){ var e = "outer"; try { throw "inner"; } catch (e) { var inside = e; } return inside + ":" + e; })();',
				'catch_shadow.js',
			),
			null,
		);

		// Closure inside for(let ...) init bails.
		assert.equal(
			compileToBytecode(
				'(function(){ var f; for (let i = 0, fn = () => i; i < 1; i++) { f = fn; } return f(); })();',
				'for_let_init_fn.js',
			),
			null,
		);

		// Mixing ?? with || or && without parens must bail for SyntaxError.
		assert.equal(compileToBytecode('null ?? true || false;', 'mix1.js'), null);
		assert.equal(compileToBytecode('true && null ?? false;', 'mix2.js'), null);
		// Parenthesized forms stay valid on the VM.
		const parenNullish = compileToBytecode(
			'(null ?? undefined) || "ok";',
			'mix_paren.js',
		);
		assert.ok(parenNullish !== null);
		assert.equal(
			new BytecodeEngine(parenNullish, { jit: false }).execute({ undefined }),
			'ok',
		);
	});

	it('bails on with statements and shadowed block let/const declarations', () => {
		assert.equal(
			compileToBytecode(
				'(function(){ var o = { a: 7 }; with (o) { return a; } })();',
				'with_stmt.js',
			),
			null,
		);
		assert.equal(
			compileToBytecode(
				'(function(){ var x = "outer"; { let x = "inner"; } return x; })();',
				'block_let_shadow.js',
			),
			null,
		);
		assert.equal(
			compileToBytecode(
				'(function(){ var x = 1; { const x = 2; var r = x; } return r + ":" + x; })();',
				'block_const_shadow.js',
			),
			null,
		);
		// Non-shadowing block let stays on the bytecode VM.
		const fastBlock = compileToBytecode(
			'(function(){ { let y = 41; return y + 1; } })();',
			'block_let_fast.js',
		);
		assert.ok(fastBlock !== null);
		assert.equal(new BytecodeEngine(fastBlock, { jit: false }).execute({}), 42);
	});

	it('throws TypeError on assignment or update to local, top-level, or captured const bindings', () => {
		const run = (src) => {
			const mod = compileToBytecode(src, 'wave34_const.js');
			assert.ok(mod !== null, `expected bytecode for: ${src}`);
			return new BytecodeEngine(mod, { jit: false }).execute({ TypeError });
		};

		assert.equal(
			run(
				'(function(){ try { const x = 1; x = 2; return x; } catch (e) { return e.name; } })();',
			),
			'TypeError',
		);
		assert.equal(
			run(
				'(function(){ try { const x = 1; x += 2; return x; } catch (e) { return e.name; } })();',
			),
			'TypeError',
		);
		assert.equal(
			run(
				'(function(){ try { const x = 1; x++; return x; } catch (e) { return e.name; } })();',
			),
			'TypeError',
		);
		assert.equal(
			run(
				'var r = ""; try { const x = 1; x = 2; } catch (e) { r = e.name; } r;',
			),
			'TypeError',
		);
		assert.equal(
			run(
				'(function(){ const x = 1; return (function(){ try { x = 2; return x; } catch (e) { return e.name; } })(); })();',
			),
			'TypeError',
		);
		// Reassigning a let binding still succeeds.
		assert.equal(
			run('(function(){ let x = 1; x = 2; x += 3; x++; return x; })();'),
			6,
		);
	});

	it('evaluates const assignment RHS side effects before TypeError and bails on TDZ references', () => {
		const run = (src) => {
			const mod = compileToBytecode(src, 'wave35.js');
			assert.ok(mod !== null, `expected bytecode for: ${src}`);
			return new BytecodeEngine(mod, { jit: false }).execute({ TypeError });
		};

		assert.equal(
			run(
				'(function(){ var ran = 0; function s(){ ran = 1; return 2; } try { const x = 1; x = s(); } catch (e) { return e.name + ":" + ran; } return "no:" + ran; })();',
			),
			'TypeError:1',
		);
		assert.equal(
			run(
				'(function(){ var ran = 0; function s(){ ran = 1; return 2; } try { const x = 1; x += s(); } catch (e) { return e.name + ":" + ran; } return "no:" + ran; })();',
			),
			'TypeError:1',
		);

		// TDZ read/write/typeof before let/const must bail to native evaluation.
		assert.equal(
			compileToBytecode(
				'(function(){ var out = ""; for (var i = 0; i < 2; i++) { try { out += typeof z + ","; } catch (e) { out += e.name + ","; } let z = i; } return out; })();',
				'tdz_loop.js',
			),
			null,
		);
		assert.equal(
			compileToBytecode(
				'(function(){ try { var r = x; let x = 1; return r; } catch (e) { return e.name; } })();',
				'tdz_read.js',
			),
			null,
		);
		assert.equal(
			compileToBytecode(
				'(function(){ try { x = 2; let x = 1; return x; } catch (e) { return e.name; } })();',
				'tdz_write.js',
			),
			null,
		);
		// Self-referencing initializer triggers TDZ bailout.
		assert.equal(
			compileToBytecode(
				'(function(){ let x = x + 1; return x; })();',
				'tdz_self.js',
			),
			null,
		);
	});

	it('bails on BigInt, numeric separators, binary, and octal numeric literals', () => {
		assert.equal(
			compileToBytecode('(function(){ return 1n + 2n; })();', 'bigint.js'),
			null,
		);
		assert.equal(
			compileToBytecode('(function(){ return 0xffn; })();', 'bigint_hex.js'),
			null,
		);
		assert.equal(
			compileToBytecode(
				'(function(){ return 1_000n + 2n; })();',
				'bigint_sep.js',
			),
			null,
		);
		assert.equal(
			compileToBytecode('(function(){ return 1_000 + 2; })();', 'num_sep.js'),
			null,
		);
		assert.equal(
			compileToBytecode('(function(){ return 0b1010; })();', 'bin_lit.js'),
			null,
		);
		assert.equal(
			compileToBytecode('(function(){ return 0o77; })();', 'oct_lit.js'),
			null,
		);
		// Standard decimal/hex/sci literals stay on the VM.
		const mod = compileToBytecode(
			'(function(){ return 0xff + 1e2 + 3; })();',
			'valid_nums.js',
		);
		assert.ok(mod !== null);
		assert.equal(new BytecodeEngine(mod, { jit: false }).execute({}), 358);
	});

	it('decodes hex/unicode/control string escapes and bails on legacy octal escapes', () => {
		const run = (src) => {
			const mod = compileToBytecode(src, 'wave51_esc.js');
			assert.ok(mod !== null, `expected bytecode for: ${src}`);
			return new BytecodeEngine(mod, { jit: false }).execute({});
		};

		assert.equal(run('"\\x41\\x62";'), 'Ab');
		assert.equal(run('"\\u0041\\u00e9";'), 'A\u00e9');
		assert.equal(run('"\\u{41}\\u{1F600}";'), 'A\u{1F600}');
		assert.equal(
			run(
				'"\\b\\f\\v".charCodeAt(0) + "," + "\\b\\f\\v".charCodeAt(1) + "," + "\\b\\f\\v".charCodeAt(2);',
			),
			'8,12,11',
		);
		assert.equal(run('"\\0".charCodeAt(0);'), 0);

		// Legacy octal escapes and line continuations bail cleanly to native eval.
		assert.equal(compileToBytecode('"\\101";', 'oct_str.js'), null);
		assert.equal(compileToBytecode('"\\01";', 'nul_digit.js'), null);
		assert.equal(compileToBytecode('"a\\\nb";', 'line_cont.js'), null);
		assert.equal(compileToBytecode('"\\xZZ";', 'bad_hex.js'), null);
		assert.equal(compileToBytecode('"\\u{110000}";', 'bad_cp.js'), null);
	});

	it('bails on unparenthesized unary LHS before exponentiation while keeping valid ** forms', () => {
		assert.equal(compileToBytecode('-2 ** 2;', 'pow_neg.js'), null);
		assert.equal(compileToBytecode('+2 ** 2;', 'pow_pos.js'), null);
		assert.equal(compileToBytecode('!2 ** 2;', 'pow_not.js'), null);
		assert.equal(compileToBytecode('~2 ** 2;', 'pow_bnot.js'), null);
		assert.equal(compileToBytecode('typeof 2 ** 2;', 'pow_typeof.js'), null);
		assert.equal(compileToBytecode('void 2 ** 2;', 'pow_void.js'), null);

		const run = (src) => {
			const mod = compileToBytecode(src, 'pow_valid.js');
			assert.ok(mod !== null, `expected bytecode for: ${src}`);
			return new BytecodeEngine(mod, { jit: false }).execute({});
		};
		assert.equal(run('(-2) ** 2;'), 4);
		assert.equal(run('2 ** -1;'), 0.5);
		assert.equal(run('2 ** 3 ** 2;'), 512);
	});

	it('captures direct let/const bindings in hoisted functions and rejects new on arrow functions', () => {
		const env = { Object, Array, TypeError, Error };
		const run = (src) => {
			const mod = compileToBytecode(src, 'wave53.js');
			assert.ok(mod !== null, `expected bytecode for: ${src}`);
			return new BytecodeEngine(mod, { jit: false }).execute(env);
		};

		// Hoisted function declaration capturing a sibling let binding.
		assert.equal(
			run(
				'(function(){ let log = []; function g() { try { try { return 1; } finally { log.push("inner"); } } finally { log.push("outer"); } } return g() + ":" + log.join(","); })();',
			),
			'1:inner,outer',
		);

		// Arguments evaluate before TypeError when constructing a non-constructor.
		assert.equal(
			run(
				'(function(){ let log = []; function f() { log.push("arg"); return 1; } try { new (null)(f()); } catch (e) { log.push(e.name); } return log.join(","); })();',
			),
			'arg,TypeError',
		);

		// Arrow functions and bound arrow functions are not constructible (ECMA-262 15.3).
		assert.throws(
			() => run('const f = () => 1; new f();'),
			(e) => e instanceof TypeError,
		);
		assert.throws(
			() => run('const f = () => 1; const b = f.bind(null); new b();'),
			(e) => e instanceof TypeError,
		);
		// Regular functions remain constructible.
		assert.equal(
			run('function A(x) { this.x = x; } const a = new A(7); a.x;'),
			7,
		);
	});

	it('preserves Function.prototype.name and length on declarations, expressions, arrows, and object methods', () => {
		const env = { Object, Array, TypeError, Error };
		const run = (src) => {
			const mod = compileToBytecode(src, 'wave54.js');
			assert.ok(mod !== null, `expected bytecode for: ${src}`);
			return new BytecodeEngine(mod, { jit: false }).execute(env);
		};

		assert.equal(
			run(
				'function myFunc(a, b) { return a + b; } myFunc.name + ":" + myFunc.length;',
			),
			'myFunc:2',
		);
		assert.equal(
			run(
				'const x = function myExpr(a) { return a; }; x.name + ":" + x.length;',
			),
			'myExpr:1',
		);
		assert.equal(
			run('const x = function() {}; x.name + ":" + x.length;'),
			'x:0',
		);
		assert.equal(
			run('const x = (a, b) => a + b; x.name + ":" + x.length;'),
			'x:2',
		);
		assert.equal(
			run('const o = { foo: function() {} }; o.foo.name + ":" + o.foo.length;'),
			'foo:0',
		);
		assert.equal(
			run('const o = { bar: (a) => a }; o.bar.name + ":" + o.bar.length;'),
			'bar:1',
		);
		assert.equal(
			run('((a, b, c) => a).name + ":" + ((a, b, c) => a).length;'),
			':3',
		);
	});

	it('handles CR/LS/PS line terminators in return ASI and rejects newline after throw', () => {
		const run = (src) => {
			const mod = compileToBytecode(src, 'wave55.js');
			assert.ok(mod !== null, `expected bytecode for: ${src}`);
			return new BytecodeEngine(mod, { jit: false }).execute({ Error });
		};

		assert.equal(run('(function(){ return\r42; })();'), undefined);
		assert.equal(run('(function(){ return\r\n42; })();'), undefined);
		assert.equal(run('(function(){ return /*\r*/ 42; })();'), undefined);
		assert.equal(run('(function(){ return\u202842; })();'), undefined);
		assert.equal(run('(function(){ return\u202942; })();'), undefined);
		assert.equal(run('(function(){ return // hi\r42; })();'), undefined);
		assert.equal(run('(function(){ return 42; })();'), 42);

		// throw [no LineTerminator here] Expression bails for native SyntaxError.
		assert.equal(
			compileToBytecode('throw\nnew Error("x");', 'throw_nl.js'),
			null,
		);
		assert.equal(
			compileToBytecode('throw\rnew Error("x");', 'throw_cr.js'),
			null,
		);
	});

	it('bails on duplicate lexical declarations and var/param/function collisions', () => {
		assert.equal(compileToBytecode('let a = 1; let a = 2;', 'dup_ll.js'), null);
		assert.equal(
			compileToBytecode('let a = 1; const a = 2;', 'dup_lc.js'),
			null,
		);
		assert.equal(compileToBytecode('let a = 1; var a = 2;', 'dup_lv.js'), null);
		assert.equal(compileToBytecode('var a = 1; let a = 2;', 'dup_vl.js'), null);
		assert.equal(
			compileToBytecode('function a() {} let a = 2;', 'dup_fl.js'),
			null,
		);
		assert.equal(
			compileToBytecode('function f(a) { let a = 2; }', 'dup_pl.js'),
			null,
		);
		// Valid var redeclaration and distinct names stay on the VM.
		const okMod = compileToBytecode('var a = 1; var a = 2; a;', 'ok_vv.js');
		assert.ok(okMod !== null);
		assert.equal(new BytecodeEngine(okMod, { jit: false }).execute({}), 2);

		// Shadowed/duplicate let/const inside try/catch/finally and dead branches bail cleanly.
		assert.equal(
			compileToBytecode(
				'(function(){ let a = 1; try { let a = 2; } catch {} return a; })();',
				'try_shadow.js',
			),
			null,
		);
		assert.equal(
			compileToBytecode(
				'(function(){ let y = 0; try {} finally { const y = 1; } return y; })();',
				'fin_shadow.js',
			),
			null,
		);
		assert.equal(
			compileToBytecode(
				'(function(){ while (false) { { let a = 1; let a = 2; } } return 1; })();',
				'dead_while_dup.js',
			),
			null,
		);
		assert.equal(
			compileToBytecode(
				'(function(){ if (false) { let a = 1; let a = 2; } return 1; })();',
				'dead_if_dup.js',
			),
			null,
		);
	});

	it('rejects unknown ESTG header flag bits and keeps sentinel-like method names intact', () => {
		const src = 'const f = (a, b) => a + b; f(1, 2);';
		const mod = compileToBytecode(src, 'estg_flags.js');
		assert.ok(mod !== null);
		const valid = serializeEstg(mod);
		assert.ok(deserializeEstg(valid, src) !== null);
		for (let i = 8; i <= 11; i++) {
			const bad = new Uint8Array(valid);
			bad[i] ^= 0xff;
			assert.equal(
				deserializeEstg(bad, src),
				null,
				`accepted bad flag byte ${i}`,
			);
		}

		const env = { Object, Array, TypeError, Error };
		const runRt = (code) => {
			const m = compileToBytecode(code, 'sentinel_name.js');
			assert.ok(m !== null);
			const m2 = deserializeEstg(serializeEstg(m), code);
			assert.ok(m2 !== null);
			return new BytecodeEngine(m2, { jit: false }).execute(env);
		};
		assert.equal(
			runRt(
				'const o = { "<arrow>:foo": function() { return 1; } }; o["<arrow>:foo"].name;',
			),
			'<arrow>:foo',
		);
		assert.equal(
			runRt(
				'const o = { "<anonymous>": function() { return 1; } }; o["<anonymous>"].name;',
			),
			'<anonymous>',
		);
		assert.equal(
			runRt('const o = { "<arrow>:foo": () => 1 }; o["<arrow>:foo"].name;'),
			'<arrow>:foo',
		);
	});

	it('keeps arrow and bound-arrow non-constructible after Tier 2 JIT promotion', () => {
		const env = { Object, Array, TypeError, Error };
		const compileJit = (source) => {
			const keys = Object.keys(env);
			const fn = new Function(...keys, source);
			return (runtimeEnv) => fn(...keys.map((k) => runtimeEnv[k]));
		};
		for (const src of [
			'(function(){ const f = () => 1; try { new f(); return "BAD"; } catch (e) { return e.name; } })();',
			'(function(){ const f = () => 1; const b = f.bind(null); try { new b(); return "BAD"; } catch (e) { return e.name; } })();',
		]) {
			const mod = compileToBytecode(src, 'w63_jit_arrow.js');
			assert.ok(mod !== null);
			const interp = new BytecodeEngine(mod, {
				executionMode: 'bytecode',
			}).execute(env);
			const jitEng = new BytecodeEngine(mod, {
				executionMode: 'auto',
				hotThreshold: 1,
			});
			let jitOut;
			for (let i = 0; i < 3; i++) {
				jitOut = jitEng.execute(env, { compileJit });
			}
			assert.equal(interp, 'TypeError');
			assert.equal(jitOut, 'TypeError');
		}
	});
});
