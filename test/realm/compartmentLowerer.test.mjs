import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let realmMod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-lowerer-test-'));
	const outFile = join(tempDir, 'realm.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/realm/index.ts')],
		outfile: outFile,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});
	realmMod = await import(pathToFileURL(outFile).href);
	realmMod.initCompartmentLowererWasm(
		readFileSync(resolve('src/wasm/lowerer.wasm')),
	);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

function runLowered(code, opts = {}, state = {}) {
	const env =
		state.env ??
		Object.assign(Object.create(null), {
			Math,
			Array,
			Object,
			JSON,
			Number,
			String,
			Boolean,
			RegExp,
			Error,
			TypeError,
		});
	if (!('globalThis' in env)) env.globalThis = env;
	if (!('self' in env)) env.self = env;
	if (!('window' in env)) env.window = env;
	const lex = state.lex ?? Object.create(null);
	const normThis = (v) => (v === globalThis ? env : v);

	const res = realmMod.lowerCompartmentScript(code, opts);
	assert.equal(res.prelowered, true, `expected prelowered=true: ${res.reason}`);
	const fn = new Function(
		'__vdom_env__',
		'__vdom_this__',
		'__vdom_lex__',
		res.code,
	);
	return {
		result: fn.call(env, env, normThis, lex),
		code: res.code,
		env,
		lex,
	};
}

describe('compartmentLowerer static lexical pre-lowering', () => {
	test('rewrites free global reads/writes, typeof, shorthand properties, calls, and new', () => {
		const env = Object.assign(Object.create(null), {
			Math,
			Object,
			JSON,
			counter: 10,
			tag: (strings, ...vals) => strings.join('|') + ':' + vals.join(','),
			Box: class Box {
				constructor(v) {
					this.v = v;
				}
			},
		});
		env.globalThis = env;

		const { result } = runLowered(
			`
			counter += 5;
			var obj = { counter, fixed: 1, [missingKey]: 2 };
			var t = typeof neverDeclaredGlobal;
			var b = new Box(counter);
			var tagged = tag\`a-\${counter}-b\`;
			JSON.stringify({ objCounter: obj.counter, t, box: b.v, tagged, sameGlobal: globalThis === window });
		`,
			{},
			{ env: Object.assign(env, { missingKey: 'dyn', window: env }) },
		);

		assert.deepEqual(JSON.parse(result), {
			objCounter: 15,
			t: 'undefined',
			box: 15,
			tagged: 'a-|-b:15',
			sameGlobal: true,
		});
	});

	test('tracks local scopes: var hoisting, let/const/class blocks, params, destructuring, arrow, catch, for', () => {
		const env = Object.assign(Object.create(null), {
			globalVal: 100,
			Object,
			JSON,
		});

		const { result, lex } = runLowered(
			`
			function outer(p, { a, b: [c, d = globalVal] }, ...rest) {
				hoisted = 7;
				var hoisted;
				let blkOut = 'outer';
				{
					let blkOut = 'inner';
					const blkConst = 3;
					if (blkOut !== 'inner' || blkConst !== 3) throw new Error('block');
				}
				const arrFn = (x) => x + p + a + c + d + rest[0];
				const single = y => y * 2;
				const asyncSingle = async z => z + 1;
				const asyncMulti = async (u, v = globalVal) => u + v;
				let caught = 0;
				try {
					throw { msg: 11 };
				} catch ({ msg }) {
					caught = msg;
				}
				let sum = 0;
				for (let i = 0; i < 4; i++) sum += i;
				for (const item of [1, 2]) sum += item;
				const named = function selfFn(n) { return n <= 1 ? 1 : n * selfFn(n - 1); };
				const ClsExpr = class InnerCls { static val() { return InnerCls.name; } };
				return JSON.stringify({
					hoisted,
					blkOut,
					arr: arrFn(1),
					single: single(5),
					caught,
					sum,
					fact: named(4),
					clsName: ClsExpr.val(),
					hasAsync: typeof asyncSingle === 'function' && typeof asyncMulti === 'function',
				});
			}
			outer(2, { a: 3, b: [4] }, 5);
		`,
			{},
			{ env },
		);

		assert.deepEqual(JSON.parse(result), {
			hoisted: 7,
			blkOut: 'outer',
			arr: 115,
			single: 10,
			caught: 11,
			sum: 9,
			fact: 24,
			clsName: 'InnerCls',
			hasAsync: true,
		});
		// Block-scoped `let loopIdx` inside top-level `for` must not leak to __vdom_lex__
		runLowered(
			'for (let loopIdx = 0; loopIdx < 2; loopIdx++) {}\n;undefined;',
			{},
			{ env, lex },
		);
		assert.equal('loopIdx' in lex, false);
	});

	test('hoists top-level var/function onto __vdom_env__ and class/let/const onto __vdom_lex__', () => {
		const env = Object.assign(Object.create(null), { JSON });
		env.globalThis = env;
		const lex = Object.create(null);

		// Script 1: declarations + pre-call hoisting + destructuring var/const + strict prologue
		const r1 = runLowered(
			`
			'use strict';
			var earlyCall = greet('world');
			var uninitTop;
			var { x: topX, y = 20 } = { x: 10 };
			var [arrA, ...arrRest] = [1, 2, 3];
			function greet(who) { return 'hi ' + who; }
			async function asyncGreet(who) { return 'async ' + who; }
			function* gen() { yield 1; yield 2; }
			let topLet = 5;
			const topConst = 7;
			class TopClass { m() { return topLet + topConst; } }
			JSON.stringify({ earlyCall, topX, y, arrA, arrRest, genFirst: gen().next().value, hasAsync: typeof asyncGreet });
		`,
			{ allowSloppy: false },
			{ env, lex },
		);
		assert.deepEqual(JSON.parse(r1.result), {
			earlyCall: 'hi world',
			topX: 10,
			y: 20,
			arrA: 1,
			arrRest: [2, 3],
			genFirst: 1,
			hasAsync: 'function',
		});
		assert.equal('uninitTop' in env, true);
		assert.equal(env.uninitTop, undefined);
		assert.equal('topLet' in env, false);
		assert.equal('topConst' in env, false);
		assert.equal('TopClass' in env, false);
		assert.equal(lex.topLet, 5);
		assert.equal(lex.topConst, 7);

		// Script 2: cross-script persistence + non-clobbering uninitialized var
		const r2 = runLowered(
			`
			var topX;
			topLet += 3;
			for (var fk in { a: 1 }) {}
			for (var { fv } of [{ fv: 9 }]) {}
			JSON.stringify({ topX, topLet, topConst, cls: new TopClass().m(), fk, fv });
		`,
			{ allowSloppy: false },
			{ env, lex },
		);
		assert.deepEqual(JSON.parse(r2.result), {
			topX: 10,
			topLet: 8,
			topConst: 7,
			cls: 15,
			fk: 'a',
			fv: 9,
		});
	});

	test('handles tokenizer edge cases: nested templates, regex vs division, numbers, labels, private fields, ASI', () => {
		const env = Object.assign(Object.create(null), {
			Math,
			JSON,
			String,
			a: 10,
			b: 2,
			c: 1,
			s: 'target=1',
			fn: () => 42,
			fn2: () => 99,
		});

		const { result } = runLowered(
			`
			var nested = \`x-\${\`y-\${a + b}-\${{ a }.a}\`}-z\`;
			var re1 = /[,;}"']/, re2 = /[/\\\\]target=/i;
			var div1 = (a + b) / 2;
			var div2 = ({ v: 8 }).v / 2;
			var tern = c ? .5 : 0;
			var optTern = c?.5:0;
			var num = 0xff + 0b10 + 0o10 + 1_000 + 1e2 + (1..toString() === '1' ? 1 : 0);
			var big = 10n + 2n;
			function testCondRegex(x) {
				if (x) /abc/.test('abc');
				while (false) /def/.test('def');
				{ let z = 1; } /ghi/.test('ghi');
				return true;
			}
			var lblSum = 0;
			outer: for (let i = 0; i < 3; i++) {
				if (i === 1) continue outer;
				lblSum += i;
			}
			class WithPriv {
				#secret = 7;
				static { /* static block */ }
				read() { return this.#secret; }
			}
			// ASI hazards: newline before bare call and destructuring var
			var prev = fn()
			fn2()
			var prev2 = 123
			var { d } = { d: 88 }
			var objKw = { with: 1, eval: 2, export: 3, import: 4, this: 5, get: 6, set: 7, async: 8 };
			JSON.stringify({
				nested,
				reOk: re1.test(',') && re2.test('/target='),
				div1,
				div2,
				tern,
				optTern,
				num,
				big: String(big),
				condRe: testCondRegex(true),
				lblSum,
				priv: new WithPriv().read(),
				d,
				objKwSum: objKw.with + objKw.eval + objKw.export + objKw.import + objKw.this + objKw.get + objKw.set + objKw.async,
			});
		`,
			{},
			{ env },
		);

		assert.deepEqual(JSON.parse(result), {
			nested: 'x-y-12-10-z',
			reOk: true,
			div1: 6,
			div2: 4,
			tern: 0.5,
			optTern: 0.5,
			num: 1366,
			big: '12',
			condRe: true,
			lblSum: 2,
			priv: 7,
			d: 88,
			objKwSum: 36,
		});
	});

	test('normalizes sloppy bare this while preserving strict scopes, .this, { this: ... }, and class bodies', () => {
		const env = Object.assign(Object.create(null), { JSON });
		env.globalThis = env;

		const { result } = runLowered(
			`
			function sloppyFn() { return this === globalThis; }
			function sloppyArrow() { return (() => this === globalThis)(); }
			function strictFn() { 'use strict'; return this === undefined; }
			function strictArrow() { 'use strict'; return (() => this === undefined)(); }
			var obj = { this: 7, m() { return this.this; } };
			var holder = { this: function() { this.ok = true; } };
			var inst = new holder.this();
			class StrictCls { m() { return (() => this instanceof StrictCls)(); } }
			JSON.stringify({
				top: this === globalThis,
				sloppy: sloppyFn(),
				sloppyArr: sloppyArrow(),
				strict: strictFn(),
				strictArr: strictArrow(),
				propThis: obj.m(),
				instOk: inst.ok,
				clsArr: new StrictCls().m(),
			});
		`,
			{ allowSloppy: true },
			{ env },
		);

		assert.deepEqual(JSON.parse(result), {
			top: true,
			sloppy: true,
			sloppyArr: true,
			strict: true,
			strictArr: true,
			propThis: 7,
			instOk: true,
			clsArr: true,
		});
	});

	test('bails out safely on direct eval, with statements, unlowered ESM, unterminated literals, and reserved internal bindings', () => {
		const bailCases = [
			['eval("1 + 1")', 'direct-eval'],
			['(eval)("1 + 1")', 'direct-eval'],
			['with (obj) { a + b; }', 'with-statement'],
			['import x from "mod";', 'esm-syntax'],
			['export const a = 1;', 'esm-syntax'],
			['export default 42;', 'esm-syntax'],
			['const __vdom_env__ = 1;', 'reserved-internal-name'],
			[
				'function f(__vdom_lex__) { return __vdom_lex__; }',
				'reserved-internal-name',
			],
			['const s = "unterminated', 'unterminated-string'],
			['const t = `unterminated', 'unterminated-template'],
			['const r = /unterminated', 'unterminated-regex'],
			['function (', 'unclosed-delimiter'],
		];

		for (const [src, expectedReason] of bailCases) {
			const res = realmMod.lowerCompartmentScript(src);
			assert.equal(res.prelowered, false, `expected bailout for: ${src}`);
			assert.equal(res.code, src);
			assert.equal(res.reason, expectedReason);
		}

		// Indirect eval, dynamic import, and keyword property keys do NOT bail out.
		for (const okSrc of [
			'(0, eval)("1 + 1")',
			'obj.eval("1")',
			'eval?.("1")',
			'const m = import("./mod.js");',
			'const o = { eval: 1, with: 2, export: 3, import: 4 };',
			'obj.with + obj.export + obj.import',
		]) {
			const res = realmMod.lowerCompartmentScript(okSrc);
			assert.equal(
				res.prelowered,
				true,
				`unexpected bailout for ${okSrc}: ${res.reason}`,
			);
		}

		// import.meta bails out as esm-syntax so StompRealm does not emit invalid new Function syntax.
		const metaRes = realmMod.lowerCompartmentScript(
			'const u = import.meta.url;',
		);
		assert.equal(metaRes.prelowered, false);
		assert.equal(metaRes.reason, 'esm-syntax');
	});

	test('prevents top-level arguments and internal wrapper parameter leakage', () => {
		const env = Object.assign(Object.create(null), { JSON });
		env.globalThis = env;

		// Top-level `arguments` and `__vdom_env__` / `__vdom_lex__` / `__vdom_this__`
		// must resolve against the compartment environment (undefined), never the host wrapper args!
		const { result } = runLowered(
			`
			JSON.stringify({
				topArgs: typeof arguments,
				arrowArgs: typeof (() => arguments)(),
				fnArgs: (function(a) { return arguments[0]; })(77),
				envLeak: typeof __vdom_env__,
				lexLeak: typeof __vdom_lex__,
				thisLeak: typeof __vdom_this__,
			});
		`,
			{},
			{ env },
		);

		assert.deepEqual(JSON.parse(result), {
			topArgs: 'undefined',
			arrowArgs: 'undefined',
			fnArgs: 77,
			envLeak: 'undefined',
			lexLeak: 'undefined',
			thisLeak: 'undefined',
		});
	});

	test('recognizes regex literals after all multi-char REGEX_PRECEDERS', () => {
		const { result } = runLowered(`
			function checkAll(s, o) {
				let v = s && /a/;
				v = s || /b/;
				v = s ?? /c/;
				let cmp = (1 <= /a/.source.length) && (2 >= /a/.source.length) && (1 == /a/.source.length) && (1 === /a/.source.length) && (2 != /a/.source.length) && (2 !== /a/.source.length);
				let arrow = () => /arrow/i;
				let ret = (function() { return /ret/; })();
				let th = false;
				try { throw /err/; } catch (e) { th = e.test('err'); }
				let sw = false;
				switch ('x') { case /x/.source: sw = true; }
				let ops = [
					typeof /a/,
					void /a/,
					delete o.k,
					'a' in { a: 1 },
					(/a/ instanceof RegExp),
					new RegExp(/a/),
				];
				let n = 1;
				n += /a/.source.length;
				n -= /a/.source.length;
				n *= /a/.source.length;
				n **= /a/.source.length;
				n /= /a/.source.length;
				n %= 2;
				n &= 1;
				n |= 1;
				n ^= 0;
				n <<= 1;
				n >>= 1;
				n >>>= 0;
				n &&= /a/.source.length;
				n ||= /a/.source.length;
				n ??= /a/.source.length;
				let sh = (1 << /a/.source.length) + (4 >> /a/.source.length) + (4 >>> /a/.source.length) + (2 ** /a/.source.length);
				let cond = false ? 0 : /else/.test('else');
				if (false) ; else /elseRe/.test('elseRe');
				do /doRe/.test('doRe'); while (false);
				for (const item of /ofRe/.exec('ofRe')) { if (!item) break; }
				function* g() { yield /yieldRe/; }
				async function af() { return await /awaitRe/; }
				class Base extends (/ext/.constructor) {}
				return Boolean(v && cmp && arrow().test('ARROW') && ret.test('ret') && th && sw && ops.length === 6 && n >= 0 && sh > 0 && cond && g().next().value.test('yieldRe') && typeof af === 'function' && Base);
			}
			checkAll('s', { k: 1 });
		`);
		assert.equal(result, true);
	});

	test('LRU cache returns identical results, separates allowSloppy keys, skips >2MB scripts, and delivers massive cache-hit speedup', () => {
		// Build a realistic ~250KB script with many hoisted functions and free global refs.
		const fnParts = [];
		for (let i = 0; i < 1800; i++) {
			fnParts.push(
				`function fn_${i}(a, b) { var x = Math.imul(a, ${i + 1}) ^ (b & 255); return x + globalCounter + (a > 0 ? fn_${i > 0 ? i - 1 : 0}(a - 1, b) : 0); }\n`,
			);
		}
		fnParts.push('var globalCounter = 1;\nfn_10(3, 7);\n');
		const largeScript = fnParts.join('');
		assert.ok(largeScript.length > 200_000, 'expected large script > 200KB');

		// Ensure cache separates allowSloppy: false vs true.
		const strictRes = realmMod.lowerCompartmentScript(largeScript, {
			allowSloppy: false,
		});
		const sloppyRes = realmMod.lowerCompartmentScript(largeScript, {
			allowSloppy: true,
		});
		assert.equal(strictRes.prelowered, true);
		assert.equal(sloppyRes.prelowered, true);
		assert.notEqual(strictRes.code, sloppyRes.code);
		assert.ok(strictRes.code.startsWith("'use strict';\n"));

		// Measure cold lowering time on unique ~250KB scripts (uncached).
		const uniqueColdScripts = [];
		for (let k = 0; k < 5; k++) {
			uniqueColdScripts.push(`${largeScript}/* unique-cold-${k} */\n`);
		}
		const tCold0 = performance.now();
		for (const s of uniqueColdScripts) {
			const r = realmMod.lowerCompartmentScript(s, { allowSloppy: false });
			assert.equal(r.prelowered, true);
		}
		const coldMs = (performance.now() - tCold0) / uniqueColdScripts.length;

		// Measure warm LRU cache-hit time on the same large script.
		const hitIters = 100;
		const tHit0 = performance.now();
		for (let k = 0; k < hitIters; k++) {
			const r = realmMod.lowerCompartmentScript(largeScript, {
				allowSloppy: false,
			});
			assert.equal(r, strictRes);
		}
		const hitMs = (performance.now() - tHit0) / hitIters;
		const speedup = coldMs / Math.max(hitMs, 0.0001);
		console.log(
			`[bench] compartmentLowerer (${Math.round(largeScript.length / 1024)}KB): cold=${coldMs.toFixed(2)}ms vs LRU-hit=${hitMs.toFixed(3)}ms (${speedup.toFixed(1)}x)`,
		);
		assert.ok(
			speedup > 2,
			`Expected LRU cache hit to be faster than cold lowering, got ${speedup.toFixed(2)}x`,
		);

		// Eviction beyond 256 entries stays bounded and still returns valid results.
		for (let i = 0; i < 300; i++) {
			const r = realmMod.lowerCompartmentScript(`var evict_${i} = ${i};`);
			assert.equal(r.prelowered, true);
		}

		// Huge >4MB strings bypass the LRU cache without error.
		const huge = `var huge = "${'a'.repeat(4 * 1024 * 1024 + 64)}";`;
		const rHuge1 = realmMod.lowerCompartmentScript(huge);
		const rHuge2 = realmMod.lowerCompartmentScript(huge);
		assert.equal(rHuge1.prelowered, true);
		assert.equal(rHuge2.prelowered, true);
		assert.notEqual(
			rHuge1,
			rHuge2,
			'Expected >4MB script to bypass LRU cache (fresh result object)',
		);
	});

	test('parenthesizes sloppy this for new this(), new this, new this.Foo(), new this[k](), this?.x, and ASI safety', () => {
		const realm = new realmMod.StompRealm({
			isolationMode: 'compartment',
			allowSloppyScripts: true,
		});
		try {
			const res = realm.evaluate(`
				function Box(v) { this.v = v === undefined ? 42 : v; }
				function makeSelf(v) { return new this(v); }
				function makeSelfNoArgs() { return new this; }
				function makeMember(v) { return new this.Box(v); }
				function makeComputed(v) { return new this['Box'](v); }
				function optRead() { return this?.marker; }
				function asiTest() {
					var a = 1
					this.touched = a + 1
					return this.touched;
				}
				const inst1 = makeSelf.call(Box, 7);
				const inst2 = makeSelfNoArgs.call(Box);
				const inst3 = makeMember.call({ Box }, 9);
				const inst4 = makeComputed.call({ Box }, 11);
				const opt1 = optRead.call({ marker: 'ok' });
				const opt2 = optRead.call(null);
				const holder = {};
				const asi = asiTest.call(holder);
				JSON.stringify({
					v1: inst1.v,
					v2: inst2.v,
					v3: inst3.v,
					v4: inst4.v,
					opt1,
					opt2: opt2 === undefined,
					asi,
					touched: holder.touched,
				});
			`);
			assert.deepEqual(JSON.parse(res), {
				v1: 7,
				v2: 42,
				v3: 9,
				v4: 11,
				opt1: 'ok',
				opt2: true,
				asi: 2,
				touched: 2,
			});
		} finally {
			realm.dispose();
		}
	});

	test('window, self, globalThis, and document are always defined across default params, strict/sloppy/bailout, Function, indirect eval, and modules', async () => {
		for (const allowSloppyScripts of [false, true]) {
			const realm = new realmMod.StompRealm({
				isolationMode: 'compartment',
				allowSloppyScripts,
				moduleLoader: () =>
					'export function check(w = window, d = document) { return w === self && w === globalThis && typeof d === "object"; }',
			});
			try {
				const out = realm.evaluate(`
					function fnDef(w = window, s = self, g = globalThis, d = document) {
						return w === s && s === g && typeof d === 'object';
					}
					const arrowDef = (w = window, { d = document } = window) => w === globalThis && typeof d === 'object';
					const fnCtor = new Function('w = window', 'return w === self && w === globalThis && typeof document === "object";');
					const indirectEvalOk = (0, eval)('window === self && window === globalThis && typeof document === "object"');
					const directEvalOk = eval('window === self && window === globalThis && typeof document === "object"');
					JSON.stringify({
						fnDef: fnDef(),
						arrowDef: arrowDef(),
						fnCtor: fnCtor(),
						indirectEvalOk,
						directEvalOk,
					});
				`);
				assert.deepEqual(JSON.parse(out), {
					fnDef: true,
					arrowDef: true,
					fnCtor: true,
					indirectEvalOk: true,
					directEvalOk: true,
				});

				// Bailout path (with statement) also keeps window/self/globalThis/document defined.
				if (allowSloppyScripts) {
					const bailOut = realm.evaluate(`
						var obj = { k: 1 };
						var ok = false;
						with (obj) {
							ok = window === self && window === globalThis && typeof document === 'object' && k === 1;
						}
						ok;
					`);
					assert.equal(bailOut, true);
				}

				const modCheck = await realm.importValue('mod:check', 'check');
				assert.equal(modCheck(), true);
			} finally {
				realm.dispose();
			}
		}
	});

	test('rewriteTypeofDocumentAll and lowerCompartmentScript normalize typeof document.all safely', () => {
		const cases = [
			'typeof document.all',
			'typeof window.document.all',
			"typeof document['all']",
			'typeof (document.all)',
			'typeof document?.all',
			"typeof (window?.document)?.['all']",
		];
		for (const expr of cases) {
			const rewritten = realmMod.rewriteTypeofDocumentAll(expr);
			assert.notEqual(rewritten, expr, `expected rewrite for ${expr}`);
			assert.match(rewritten, /globalThis\.document/);

			const lowered = realmMod.lowerCompartmentScript(expr, {
				allowSloppy: true,
			});
			assert.equal(lowered.prelowered, true);
			assert.match(lowered.code, /__vdom_env__\.document/);
		}

		for (const untouched of [
			'typeof document.all.length',
			'const s = "typeof document.all";',
			'// typeof document.all\nconst ok = 1;',
			'const o = { typeof: document.all };',
			"typeof ['all']",
		]) {
			assert.equal(
				realmMod.rewriteTypeofDocumentAll(untouched),
				untouched,
				`expected no rewrite for ${untouched}`,
			);
		}
	});

	test('CRIT-5 parens/optional-call, uninit var semi, class self-ref, and static block var', () => {
		const env = Object.assign(Object.create(null), {
			Math,
			Array,
			Object,
			JSON,
			Number,
			String,
			Boolean,
			RegExp,
			Error,
			TypeError,
			foo() {
				return this === undefined ? 'strict-ok' : 'leaked';
			},
			tag(strings) {
				return this === undefined ? strings[0] : 'leaked';
			},
			deletable: 123,
		});
		env.globalThis = env;
		env.self = env;
		env.window = env;

		const out = runLowered(
			'JSON.stringify([ (foo)(), foo?.(), (tag)`hi` ])',
			{},
			{ env },
		).result;
		assert.deepEqual(JSON.parse(out), ['strict-ok', 'strict-ok', 'hi']);

		const delStrict = realmMod.lowerCompartmentScript('delete (deletable);');
		assert.equal(delStrict.prelowered, false);
		assert.equal(delStrict.reason, 'delete-unqualified');

		runLowered('delete (deletable);', { allowSloppy: true }, { env });
		assert.equal('deletable' in env, false);

		const ifRes = realmMod.lowerCompartmentScript(
			'if (false) var u1\n"after-if"\n;undefined;',
		);
		assert.equal(ifRes.prelowered, true);
		assert.equal(
			runLowered(
				'let r = ""; if (false) var u1\nr = "after-if"; r',
				{},
				{ env },
			).result,
			'after-if',
		);
		assert.equal(
			runLowered(
				'let r = ""; if (false) var u2\nelse r = "in-else"; r',
				{},
				{ env },
			).result,
			'in-else',
		);
		assert.equal(
			runLowered(
				'let n = 0; let r = ""; while (n++ < 1) var u3\nr = "after-while"; r',
				{},
				{ env },
			).result,
			'after-while',
		);

		const clsOut = runLowered(
			'class C { static selfRef = C; static { var localS = 41; C.val = localS + 1; } } JSON.stringify([C.selfRef === C, C.val, "localS" in globalThis])',
			{},
			{ env },
		).result;
		assert.deepEqual(JSON.parse(clsOut), [true, 42, false]);
	});

	test('direct WASM UTF-8 encoding handles 2/3/4-byte chars, surrogate pairs, and lone surrogates', () => {
		const env = Object.assign(Object.create(null), {
			Math,
			Object,
			JSON,
			String,
		});
		env.globalThis = env;
		env.self = env;
		env.window = env;

		const out = runLowered(
			'var café = "héllo"; var 中 = "世界"; var e = "🚀🎉"; JSON.stringify([café, 中, e]);',
			{},
			{ env },
		).result;
		assert.deepEqual(JSON.parse(out), ['héllo', '世界', '🚀🎉']);

		// Lone high and low surrogates become U+FFFD (3 UTF-8 bytes) in TextEncoder.
		const loneHigh = `var s = "${String.fromCharCode(0xd800)}"; s.length;`;
		const loneLow = `var s = "${String.fromCharCode(0xdc00)}"; s.length;`;
		assert.equal(runLowered(loneHigh, {}, { env }).result, 1);
		assert.equal(runLowered(loneLow, {}, { env }).result, 1);
	});

	test('LRU cache never collides on >512KB scripts differing only at offset 511', () => {
		const env = Object.assign(Object.create(null), { Object, JSON });
		env.globalThis = env;
		env.self = env;
		env.window = env;

		const prefix = 'var x = ';
		const pad = ' '.repeat(614_400);
		const a = `${prefix}111;${pad.slice(0, 500)}/*a*/${pad.slice(505)}x;`;
		const b = `${prefix}222;${pad.slice(0, 500)}/*b*/${pad.slice(505)}x;`;
		assert.equal(a.length, b.length);
		assert.ok(a.length > 512 * 1024);

		// Also construct exact offset-511 diff where head/mid/tail/windows match.
		const lead = `var r = 0;${' '.repeat(501)}`;
		const tail = ' '.repeat(614_411 - lead.length - 4);
		const s1 = `${lead}r=1;${tail}`;
		const s2 = `${lead}r=2;${tail}`;
		assert.equal(s1.length, 614_411);
		assert.equal(s2.length, 614_411);

		assert.equal(runLowered(s1, {}, { env }).result, 1);
		assert.equal(runLowered(s2, {}, { env }).result, 2);
		assert.equal(runLowered(s1, {}, { env }).result, 1);
		assert.equal(runLowered(s2, {}, { env }).result, 2);
		assert.equal(runLowered(a, {}, { env }).result, 111);
		assert.equal(runLowered(b, {}, { env }).result, 222);
	});

	test('parameter expressions resolve against outer scope instead of body var or host globals', () => {
		const env = Object.assign(Object.create(null), {
			Object,
			JSON,
			extX: 99,
			extKey: 'k',
		});
		env.globalThis = env;
		env.self = env;
		env.window = env;

		const res = runLowered(
			[
				'function f1(a = extX) { var extX = 1; return a; }',
				'function f2(g = () => extX) { var extX = 2; return g(); }',
				'function f3({ x = extX } = {}) { var extX = 3; return x; }',
				'function f4({ [extKey]: x }) { var extKey = "wrong"; return x; }',
				'const f5 = (a = extX) => { var extX = 5; return a; };',
				'class C { m(a = extX) { var extX = 6; return a; } }',
				'JSON.stringify([f1(), f2(), f3(), f4({ k: 42 }), f5(), new C().m()]);',
			].join('\n'),
			{},
			{ env },
		).result;
		assert.deepEqual(JSON.parse(res), [99, 99, 99, 42, 99, 99]);

		// Verify host global `process` cannot leak through a param default shadowed by body `var`.
		const realm = new realmMod.StompRealm({
			isolationMode: 'compartment',
			allowSloppyScripts: false,
		});
		try {
			assert.equal(
				realm.evaluate(
					'function leak(a = process) { var process = 1; return typeof a; } leak();',
				),
				'undefined',
			);
			assert.equal(
				realm.evaluate(
					'var outerVal = 77; function readOuter(g = () => outerVal) { var outerVal = 1; return g(); } readOuter();',
				),
				77,
			);
		} finally {
			realm.dispose();
		}
	});

	test('catch parameter expressions resolve against outer scope instead of catch block bindings or host globals', () => {
		const env = Object.assign(Object.create(null), {
			Object,
			JSON,
			extX: 99,
			extKey: 'k',
		});
		env.globalThis = env;
		env.self = env;
		env.window = env;

		const res = runLowered(
			[
				'const out = [];',
				'try { throw {}; } catch ({ a = extX }) { let extX = 1; out.push(a); }',
				'try { throw {}; } catch ({ a = extX }) { const extX = 2; out.push(a); }',
				'try { throw {}; } catch ({ a = extX }) { class extX {} out.push(a); }',
				'try { throw {}; } catch ({ a = extX }) { function extX() {} out.push(a); }',
				'try { throw { k: 42 }; } catch ({ [extKey]: a }) { let extKey = "wrong"; out.push(a); }',
				'JSON.stringify(out);',
			].join('\n'),
			{},
			{ env },
		).result;
		assert.deepEqual(JSON.parse(res), [99, 99, 99, 99, 42]);

		const realm = new realmMod.StompRealm({
			isolationMode: 'compartment',
			allowSloppyScripts: false,
		});
		try {
			for (const decl of [
				'let process = 1;',
				'const process = 1;',
				'class process {}',
				'function process() {}',
			]) {
				assert.equal(
					realm.evaluate(
						`(function(){ try { throw {}; } catch ({ a = process }) { ${decl} return typeof a; } })()`,
					),
					'undefined',
				);
			}
		} finally {
			realm.dispose();
		}
	});
});
