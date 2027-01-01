import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { installWorkerDomGlobals } from './src/vdom/WorkerDomBridge.ts';
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { ScopedStyleEngine } from './src/vdom/ScopedCSS.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { installWorkerDomGlobals, VirtualDocument, ScopedStyleEngine } =
	await import(
		`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
	);

test('WorkerDomBridge fallbackAtob matches native atob and rejects invalid inputs', () => {
	const origAtob = globalThis.atob;
	const target = {};
	try {
		globalThis.atob = undefined;
		const doc = new VirtualDocument('https://example.com/');
		const styleEngine = new ScopedStyleEngine({ doc });
		installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			url: 'https://example.com/',
			origin: 'https://example.com',
		});
	} finally {
		globalThis.atob = origAtob;
	}
	const fn = target.atob;
	assert.equal(typeof fn, 'function');

	for (const s of ['', 'a', 'ab', 'abc', 'abcd', '\x00\x7f\x80\xff']) {
		assert.equal(fn(btoa(s)), s);
	}
	assert.equal(fn('  YQ==\n '), 'a');

	const big = 'Z'.repeat(16384);
	assert.equal(fn(btoa(big)), big);

	for (const bad of ['a', 'ab=c', 'ab$c']) {
		assert.throws(
			() => fn(bad),
			(err) => err.name === 'InvalidCharacterError',
		);
	}
});
