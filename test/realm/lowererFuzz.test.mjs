import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const { initCompartmentLowererWasm, lowerCompartmentScript, StompRealm } =
	await import('../../dist/realm.mjs');

const lowererWasmBytes = fs.readFileSync(
	new URL('../../src/wasm/lowerer.wasm', import.meta.url),
);
initCompartmentLowererWasm(lowererWasmBytes);

function makeRng(seed) {
	let s = seed >>> 0;
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0;
		return s / 0x100000000;
	};
}

describe('compartmentLowerer WASM differential fuzz regression', () => {
	it('matches native eval across 500 deterministic programs with 100% lowering', () => {
		const rng = makeRng(20261241);
		const pick = (arr) => arr[(rng() * arr.length) | 0];

		const blocks = [
			() => 'var s = 0; for (let i = 0; i < 3; i++) { s += i; } out.push(s);',
			() =>
				'var fns = []; for (let i = 0; i < 3; i++) { fns.push(() => i); } out.push(fns[0]() + fns[2]());',
			() =>
				'var t = 0; try { throw 7; } catch (e) { t = e; } finally { t += 1; } out.push(t);',
			() =>
				`var r = ""; switch (${pick(['0', '1', '2'])}) { case 0: r = "a"; break; case 1: r = "b"; default: r += "c"; } out.push(r);`,
			() =>
				'var o = { v: 5, m() { return (() => this.v)(); } }; out.push(o.m());',
			() =>
				'function f(a = 2, { b = a + 3 } = {}) { return a * b; } out.push(f());',
			() =>
				`var obj = ${pick(['null', '{ x: { y: 9 } }'])}; out.push(obj?.x?.y ?? -1);`,
			() =>
				'{ class A { #n = 4; getN() { return this.#n; } } class B extends A { getN() { return super.getN() + 1; } } out.push(new B().getN()); }',
			() =>
				`var c = (function(n) { return function(m) { return n + m; }; })(${pick(['2', '3'])}); out.push(c(4));`,
			() =>
				'var g = 10; var def = (function(x = g) { var g = 99; return x; })(); out.push(def);',
			() =>
				'var obj2 = { a: 1, b: 2 }; var { a, ...rest } = obj2; out.push(a + rest.b);',
			() =>
				'var arr = [10, 20, 30]; var [first, , third] = arr; out.push(first + third);',
			() => 'var h = { p: 1 }; h.p ||= 9; h.q ??= 5; out.push(h.p + h.q);',
			() =>
				'var m = 0; L: for (var i = 0; i < 3; i++) { for (var j = 0; j < 3; j++) { m++; if (j === 1) break L; } } out.push(m);',
		];

		const realm = new StompRealm({
			mode: 'compartment',
			origin: 'https://lowerer-fuzz.test',
			allowSloppyScripts: true,
		});
		let lowered = 0;
		try {
			for (let i = 0; i < 500; i++) {
				const n = 2 + ((rng() * 3) | 0);
				const parts = [];
				for (let j = 0; j < n; j++) parts.push(pick(blocks)());
				const src = `(function(){ var out = [];\n${parts.join('\n')}\nreturn out.join(","); })()`;
				const res = lowerCompartmentScript(src, { allowSloppy: true });
				assert.equal(
					res.prelowered,
					true,
					`expected program #${i} to lower: ${res.reason ?? 'unknown'}`,
				);
				lowered++;

				const expected = new Function(`return ${src}`)();
				const actual = realm.evaluate(src);
				assert.equal(actual, expected, `semantic diff at program #${i}`);
			}
		} finally {
			realm.dispose();
		}
		assert.equal(lowered, 500);
	});
});
