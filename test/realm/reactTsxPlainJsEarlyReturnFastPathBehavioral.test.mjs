import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { transformReactTsx } from './src/realm/reactTsxRuntime.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('transformReactTsx early-returns plain JS when !stripTypes && !fastRefresh && (!isTsx || no <)', async () => {
	const { transformReactTsx } = await loadModule();

	// Plain JS with 'use client' directive and no '<'.
	const plain = `'use client';\nexport function add(a, b) { return a + b; }\n`;
	const r1 = transformReactTsx(plain, { stripTypes: false, isTsx: true });
	assert.equal(r1.code, plain);
	assert.equal(r1.isClientModule, true);
	assert.equal(r1.isServerModule, false);
	assert.deepEqual(r1.directives, ['use client']);
	assert.equal(r1.usedJsx, false);
	assert.equal(r1.usedJsxs, false);
	assert.equal(r1.usedJsxDev, false);
	assert.equal(r1.usedFragment, false);
	assert.deepEqual(r1.registeredComponents, []);
	assert.deepEqual(r1.hookSignatures, {});

	// !isTsx early-returns even if '<' is present (comparison operator).
	const withLt = `'use server';\nexport const lt = (a, b) => a < b;\n`;
	const r2 = transformReactTsx(withLt, { stripTypes: false, isTsx: false });
	assert.equal(r2.code, withLt);
	assert.equal(r2.isServerModule, true);
	assert.equal(r2.usedJsx, false);

	// Real JSX with stripTypes: false MUST still transform when '<' is present.
	const jsx = `export function App() { return <div>hi</div>; }\n`;
	const r3 = transformReactTsx(jsx, { stripTypes: false, isTsx: true });
	assert.equal(r3.usedJsx, true);
	assert.ok(r3.code.includes('_jsx("div"'));

	// stripTypes: true MUST still strip types even without '<'.
	const ts = `export const n: number = 42;\n`;
	const r4 = transformReactTsx(ts, { stripTypes: true, isTsx: false });
	assert.ok(!r4.code.includes(': number'));
	assert.ok(r4.code.includes('42'));

	// fastRefresh: true MUST still run even without '<'.
	const fr = `export function Comp() { return null; }\n`;
	const r5 = transformReactTsx(fr, {
		stripTypes: false,
		isTsx: false,
		fastRefresh: true,
	});
	assert.deepEqual(r5.registeredComponents, ['module.tsx#Comp']);
});

test('transformReactTsx early return beats full transform on 24KB plain JS (15r paired/rotated)', async () => {
	const { transformReactTsx } = await loadModule();
	const chunk =
		'export function helper(a, b, c) { const sum = a + b + c; return sum * 2; }\n';
	const plain = chunk.repeat(320);
	assert.ok(plain.length >= 23000);

	// Compare early-return path (stripTypes: false) vs full scan (stripTypes: true).
	const fast = () =>
		transformReactTsx(plain, { stripTypes: false }).code.length;
	const full = () => transformReactTsx(plain, { stripTypes: true }).code.length;

	assert.equal(fast(), full());

	let sink = 0;
	for (let i = 0; i < 10; i++) sink += fast() + full();
	const tf = [];
	const ts = [];
	const iters = 30;
	for (let r = 0; r < 15; r++) {
		const mf = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += fast();
			return ((performance.now() - t0) * 1000) / iters;
		};
		const ms = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += full();
			return ((performance.now() - t0) * 1000) / iters;
		};
		if (r % 2 === 0) {
			ts.push(ms());
			tf.push(mf());
		} else {
			tf.push(mf());
			ts.push(ms());
		}
	}
	ts.sort((a, b) => a - b);
	tf.sort((a, b) => a - b);
	assert.ok(sink > 0);
	assert.ok(
		tf[7] < ts[7],
		`expected early-return p50 (${tf[7].toFixed(2)}us) < full scan p50 (${ts[7].toFixed(2)}us)`,
	);
});
