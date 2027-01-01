import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBridge() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { installWorkerDomGlobals } from './src/vdom/WorkerDomBridge.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { ScopedStyleEngine } from './src/vdom/ScopedCSS.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('WorkerDomBridge: HTMLImageElement.src and startImageLoad match new URL parity', async () => {
	const { installWorkerDomGlobals, VirtualDocument, ScopedStyleEngine } =
		await loadBridge();
	const base = 'https://app.example/dir/page.html';
	const doc = new VirtualDocument(base);
	const styleEngine = new ScopedStyleEngine();
	const fetched = [];
	const globalObj = {};
	const bridge = installWorkerDomGlobals(globalObj, {
		doc,
		styleEngine,
		url: base,
		origin: 'https://app.example',
		binaryFetchFn: async (url) => {
			fetched.push(url);
			return {
				ok: false,
				status: 404,
				bytes: new Uint8Array(),
				contentType: '',
			};
		},
	});

	const img = globalObj.document.createElement('img');
	const cases = [
		'/assets/logo.png',
		'/assets/logo.png?v=1#top',
		'/a/b/../c.png',
		'/a/./b.png',
		'//cdn.example/img.png',
		'https://other.example/x.png',
		'relative/pic.png',
		'/path with space.png',
		'/bad\\slash.png',
		'/a/b\t/c.png',
	];
	for (const raw of cases) {
		img.src = raw;
		const expected = new URL(raw, base).href;
		assert.equal(
			img.src,
			expected,
			`getter mismatch for ${JSON.stringify(raw)}`,
		);
	}
	await new Promise((r) => setTimeout(r, 20));
	for (let i = 0; i < cases.length; i++) {
		const expected = new URL(cases[i], base).href;
		assert.equal(
			fetched[i],
			expected,
			`startImageLoad mismatch for ${JSON.stringify(cases[i])}`,
		);
	}

	// data: and blob: pass through unchanged
	img.src = 'data:image/png;base64,AA==';
	assert.equal(img.src, 'data:image/png;base64,AA==');
	img.src = 'blob:https://app.example/1234';
	assert.equal(img.src, 'blob:https://app.example/1234');

	bridge.dispose?.();
});
