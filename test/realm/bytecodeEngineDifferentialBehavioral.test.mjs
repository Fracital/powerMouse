import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { BytecodeEngine, compileToBytecode } from './src/realm/BytecodeEngine.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { BytecodeEngine, compileToBytecode } = mod;

const PROGRAMS = [
	['arith', 'var a = 7; var b = 5; return (a * b + 10) % 13;'],
	[
		'closure',
		'function make(x) { return function (y) { return x + y; }; } var add3 = make(3); return add3(4) + add3(10);',
	],
	[
		'loop-break-cont',
		'var sum = 0; for (var i = 0; i < 10; i++) { if (i % 2 === 0) continue; if (i === 7) break; sum += i; } return sum;',
	],
	[
		'try-catch-finally',
		'var out = ""; try { out += "t"; throw new Error("boom"); } catch (e) { out += "c"; } finally { out += "f"; } return out;',
	],
	[
		'short-circuit',
		'var hits = 0; function bump(v) { hits++; return v; } var r1 = false && bump(1); var r2 = true || bump(2); return r1 + "|" + r2 + "|" + hits;',
	],
	[
		'nullish',
		'var a = null; var b = undefined; var c = 0; return (a ?? 1) + (b ?? 2) + (c ?? 3);',
	],
	[
		'recursion',
		'function fib(n) { return n <= 1 ? n : fib(n - 1) + fib(n - 2); } return fib(7);',
	],
	[
		'ternary-nested',
		'var x = 3; return x === 1 ? "one" : x === 2 ? "two" : x === 3 ? "three" : "other";',
	],
	['typeof-undeclared', 'return typeof definitelyMissingGlobalVarXYZ;'],
];

describe('src/realm/BytecodeEngine.ts differential checks vs native Function', () => {
	test('matches native Function() output across 9 core language programs in bytecode mode', () => {
		for (const [name, body] of PROGRAMS) {
			const script = `function __run() { ${body} } __run();`;
			const compiled = compileToBytecode(script);
			assert.ok(compiled, `expected ${name} to compile to bytecode`);
			const engine = new BytecodeEngine(compiled, {
				executionMode: 'bytecode',
			});
			const expected = Function(body)();
			const actual = engine.execute({ Error });
			assert.deepEqual(actual, expected, `mismatch in ${name}`);
		}
	});
});
