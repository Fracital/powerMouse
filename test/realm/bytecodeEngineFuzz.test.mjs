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
});
