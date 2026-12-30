import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const { BytecodeEngine, compileToBytecode } =
	await import('../../dist/realm.mjs');

function makeRng(seed) {
	let s = seed >>> 0;
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0;
		return s / 0x100000000;
	};
}

describe('BytecodeEngine vs native eval differential fuzz regression', () => {
	it('matches native eval across 500 deterministic programs covering W28-W35 fixes', () => {
		const rng = makeRng(20261233);
		const pick = (arr) => arr[(rng() * arr.length) | 0];
		const vars = ['a', 'b', 'c', 'x', 'y'];
		const lits = [
			'0',
			'1',
			'2',
			'-1',
			'true',
			'false',
			'null',
			'undefined',
			'""',
			'"num"',
			'NaN',
			'Infinity',
		];
		const env = {
			NaN,
			Infinity,
			undefined,
			String,
			Object,
			TypeError,
			Error,
			RangeError,
			ReferenceError,
			SyntaxError,
			Array,
			Math,
			Number,
			Boolean,
		};

		function expr(d = 0) {
			if (d >= 2) return pick([...vars, ...lits]);
			const k = pick([
				'lit',
				'var',
				'bin',
				'un',
				'tern',
				'logic',
				'nullish',
				'obj',
				'arr',
				'call',
				'typeof',
				'void',
			]);
			switch (k) {
				case 'lit':
					return pick(lits);
				case 'var':
					return pick(vars);
				case 'bin':
					return `(${expr(d + 1)} ${pick(['+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>', '>>>', '==', '!=', '===', '!==', '<', '<=', '>', '>='])} ${expr(d + 1)})`;
				case 'un':
					return `(${pick(['!', '~', '+', '-'])}${expr(d + 1)})`;
				case 'tern':
					return `(${expr(d + 1)} ? ${expr(d + 1)} : ${expr(d + 1)})`;
				case 'logic':
					return `(${expr(d + 1)} ${pick(['&&', '||'])} ${expr(d + 1)})`;
				case 'nullish':
					return `(${expr(d + 1)} ?? ${expr(d + 1)})`;
				case 'obj':
					return `({p: ${expr(d + 1)}, q: ${expr(d + 1)}})`;
				case 'arr':
					return `[${expr(d + 1)}, ${expr(d + 1)}]`;
				case 'call':
					return `(function(u){ return u + ${pick(['1', 'a', 'b'])}; })(${expr(d + 1)})`;
				case 'typeof':
					return `typeof ${pick([...vars, 'undeclared_fuzz'])}`;
				case 'void':
					return `(void ${expr(d + 1)})`;
			}
		}

		function stmt(d = 0) {
			if (d >= 2) return `${pick(vars)} = ${expr(1)};`;
			const k = pick([
				'assign',
				'var',
				'ifFn',
				'tryCatchConst',
				'tryCatchConstFn',
				'blockLet',
				'forLet',
				'arrow',
				'compoundMember',
				'compoundComputed',
				'inc',
				'closure',
				'tryFin',
			]);
			switch (k) {
				case 'assign':
					return `${pick(vars)} = ${expr(1)};`;
				case 'var':
					return `var ${pick(vars)} = ${expr(1)};`;
				case 'ifFn':
					return `if (${expr(1)}) { function helper(u){ return u + a; } x = helper(1); } else { function helper(u){ return u + b; } x = helper(2); }`;
				case 'tryCatchConst':
					return 'try { const k = 1; k = 2; } catch (err) { x = err.name; }';
				case 'tryCatchConstFn':
					return 'var ran = 0; function sf(){ ran = 1; return 2; } try { const k2 = 1; k2 += sf(); } catch (err) { x = err.name + ":" + ran; }';
				case 'blockLet':
					return `{ let bl = ${pick(['1', '2'])}; y = bl + a; }`;
				case 'forLet':
					return 'for (let fi = 0; fi < 3; fi++) { c = fi; }';
				case 'arrow':
					return 'var af = (u) => u + a; x = af(3);';
				case 'compoundMember':
					return 'var n = 0; var co = { p: 1 }; function go(){ n++; return co; } go().p += 2; y = n + ":" + co.p;';
				case 'compoundComputed':
					return 'var n = 0, nk = 0; var co = { p: 1 }; function go(){ n++; return co; } function gk(){ nk++; return "p"; } go()[gk()] *= 3; y = n + ":" + nk + ":" + co.p;';
				case 'inc':
					return `${pick(vars)}++; --${pick(vars)};`;
				case 'closure':
					return `var g = (function(n){ return function(m){ return n + m; }; })(${pick(['1', '2'])}); y = g(3);`;
				case 'tryFin':
					return `try { ${stmt(d + 1)} } catch (err2) { a = 99; } finally { c = 7; }`;
			}
		}

		let tested = 0;
		for (let i = 0; i < 500; i++) {
			const n = 2 + ((rng() * 3) | 0);
			const body = [];
			for (let j = 0; j < n; j++) body.push(stmt(0));
			const src = `function __run() {\nvar a = 1, b = 2, c = true, x = 4, y = 5;\n${body.join('\n')}\nreturn [a, b, c, x, y].map(String).join(',');\n}\n__run();`;
			const mod = compileToBytecode(src, `bc_fuzz_${i}.js`);
			if (!mod) continue;
			tested++;
			let expected;
			let actual;
			try {
				expected = {
					ok: true,
					value: new Function(src.replace(/__run\(\);$/, 'return __run();'))(),
				};
			} catch (e) {
				expected = { ok: false, name: e?.name || 'Error' };
			}
			try {
				actual = {
					ok: true,
					value: new BytecodeEngine(mod, { jit: false }).execute(env),
				};
			} catch (e) {
				actual = { ok: false, name: e?.name || 'Error' };
			}
			assert.deepEqual(
				actual,
				expected,
				`semantic diff at program #${i}:\n${src}`,
			);
		}
		assert.ok(
			tested >= 350,
			`expected >=350 VM-executed programs, got ${tested}`,
		);
	});

	it('matches native eval across W57/W58 fresh and colliding-name lexical/ASI/closure fuzz', () => {
		const env = {
			Object,
			Array,
			TypeError,
			ReferenceError,
			SyntaxError,
			Symbol,
			Error,
			Math,
			String,
			Number,
			Boolean,
		};
		const eols = ['\n', '\r', '\r\n', '\u2028', '\u2029', '; '];
		const baseVars = ['a', 'b', 'c', 'x', 'y'];
		const fmt = (r) => {
			if (!r.ok) return `THROW:${r.name}`;
			const v = r.value;
			if (typeof v === 'number' && Number.isNaN(v)) return 'OK:NaN';
			if (typeof v === 'number' && Object.is(v, -0)) return 'OK:-0';
			if (typeof v === 'function') return 'OK:FN';
			if (Array.isArray(v)) {
				return (
					'OK:[' +
					v
						.map((e) =>
							typeof e === 'function'
								? 'FN'
								: typeof e === 'number' && Number.isNaN(e)
									? 'NaN'
									: typeof e === 'number' && Object.is(e, -0)
										? '-0'
										: String(e),
						)
						.join(',') +
					']'
				);
			}
			return `OK:${String(v)}`;
		};

		function runSuite(seed, count, freshNames) {
			const rng = makeRng(seed);
			const pick = (arr) => arr[(rng() * arr.length) | 0];
			let seq = 0;
			const declName = () => (freshNames ? `v${seq++}` : pick(baseVars));

			function genLit() {
				return pick([
					'0',
					'1',
					'2',
					'-1',
					'0.5',
					'true',
					'false',
					'null',
					'undefined',
					'"\\x41\\u0042"',
					'"\\u{41}"',
					'"\\b\\f\\v"',
					'"\\101"',
					'10n',
					'1_000',
					'0b101',
					'0o17',
					'0xff',
					'[]',
					'[1, 2]',
					'[1, , 3]',
					'{ a: 1, b: 2 }',
				]);
			}

			function genExpr(d = 0) {
				if (d >= 2) return pick([genLit(), pick(baseVars)]);
				switch ((rng() * 11) | 0) {
					case 0:
						return genLit();
					case 1:
						return pick(baseVars);
					case 2:
						return `(${genExpr(d + 1)} ${pick(['+', '-', '*', '**', '===', '&&', '||', '??'])} ${genExpr(d + 1)})`;
					case 3:
						return `${pick(['-', '+', '!', '~', 'typeof ', 'void '])}${genExpr(d + 1)} ** 2`;
					case 4:
						return `(${pick(['-', '+', '!', '~'])}${genExpr(d + 1)}) ** 2`;
					case 5:
						return `((p, q) => ${genExpr(d + 1)})`;
					case 6:
						return `(function ${pick(['', 'fn1'])}(${pick(['', 'p', 'p, q'])}) { return ${genExpr(d + 1)}; })`;
					case 7:
						return `new ((p) => p)(1)`;
					case 8:
						return `{ m: function(p) { return p; } }.m.name`;
					case 9:
						return `{ k: (p, q) => p }.k.length`;
					default:
						return `(${genExpr(d + 1)} ? ${genExpr(d + 1)} : ${genExpr(d + 1)})`;
				}
			}

			function genStmt(d = 0) {
				const eol = pick(eols);
				if (d >= 2) {
					switch ((rng() * 4) | 0) {
						case 0:
							return `${pick(['let', 'const', 'var'])} ${declName()} = ${genExpr(1)}${eol}`;
						case 1:
							return `${pick(baseVars)} = ${genExpr(1)}${eol}`;
						case 2:
							return `return${pick([' ', '\n', '\r', '\r\n', '\u2028', '\u2029'])}${genExpr(1)}${eol}`;
						default:
							return `${genExpr(1)}${eol}`;
					}
				}
				switch ((rng() * 8) | 0) {
					case 0:
						return `${pick(['let', 'const', 'var'])} ${declName()} = ${genExpr(1)}${eol}`;
					case 1:
						return `try { ${genStmt(d + 1)} } catch (e) { ${pick(baseVars)} = 2; } finally { ${genStmt(d + 1)} }${eol}`;
					case 2:
						return `try { throw${pick([' ', '\n', '\r'])}new Error("x"); } catch { ${pick(baseVars)} = 3; }${eol}`;
					case 3:
						return `while (false) { ${genStmt(d + 1)} }${eol}`;
					case 4:
						return `if (false) { ${genStmt(d + 1)} }${eol}`;
					case 5:
						return `{ let ${declName()} = ${genExpr(1)}; ${genStmt(d + 1)} }${eol}`;
					case 6: {
						const nv = freshNames ? `h${seq++}` : pick(baseVars);
						const hf = freshNames ? `hf${seq++}` : 'h';
						return `let ${nv} = ${genExpr(1)}; function ${hf}() { return ${nv}; } ${hf}();${eol}`;
					}
					default:
						return `if (${genExpr(1)}) { ${genStmt(d + 1)} } else { ${genStmt(d + 1)} }${eol}`;
				}
			}

			let executed = 0;
			for (let i = 0; i < count; i++) {
				seq = 0;
				const n = 1 + ((rng() * 3) | 0);
				const parts = [
					'let a = 1; let b = 2; let c = 3; let x = 0; let y = 0;',
				];
				for (let j = 0; j < n; j++) parts.push(genStmt(0));
				parts.push('return [a, b, c, x, y, typeof a];');
				const body = parts.join('\n');
				const mod = compileToBytecode(
					`(function(){\n${body}\n})();`,
					`w59_${freshNames ? 'fresh' : 'coll'}_${i}.js`,
				);
				if (!mod) continue;
				executed++;
				let actual;
				try {
					actual = {
						ok: true,
						value: new BytecodeEngine(mod, { jit: false }).execute(env),
					};
				} catch (e) {
					actual = { ok: false, name: e?.name || 'Error' };
				}
				const runNative = (strict) => {
					try {
						const prefix = strict ? '"use strict";\n' : '';
						return {
							ok: true,
							value: new Function(
								...Object.keys(env),
								`${prefix}return (function(){\n${body}\n})();`,
							)(...Object.values(env)),
						};
					} catch (e) {
						return { ok: false, name: e?.name || 'Error' };
					}
				};
				const fa = fmt(actual);
				const fs = fmt(runNative(false));
				const ft = fmt(runNative(true));
				assert.ok(
					fa === fs || fa === ft,
					`semantic diff (${freshNames ? 'fresh' : 'colliding'} #${i}): vm=${fa} sloppy=${fs} strict=${ft}\n${body}`,
				);
			}
			return executed;
		}

		const freshExec = runSuite(0x5700cafe, 500, true);
		const collExec = runSuite(0x5700cafe, 500, false);
		assert.ok(freshExec >= 150, `expected >=150 fresh runs, got ${freshExec}`);
		assert.ok(collExec >= 15, `expected >=15 colliding runs, got ${collExec}`);
	});
});
