import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadBridge() {
	const bridgeEntry = path.join(ROOT, 'src/vdom/WorkerDomBridge.ts');
	const vdomEntry = path.join(ROOT, 'src/vdom/VirtualDOM.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { installWorkerDomGlobals } from ${JSON.stringify(bridgeEntry)}; export { VirtualDocument } from ${JSON.stringify(vdomEntry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('EXTRA_SUPPORTED_CSS_PROPS is hoisted to module scope and CSS.supports preserves modern property behavior', async () => {
	const source = fs.readFileSync(
		path.join(ROOT, 'src/vdom/WorkerDomBridge.ts'),
		'utf8',
	);
	assert.match(
		source,
		/^const EXTRA_SUPPORTED_CSS_PROPS = new Set\(\[/m,
		'EXTRA_SUPPORTED_CSS_PROPS must be declared at module scope',
	);
	assert.doesNotMatch(
		source,
		/^\tconst EXTRA_SUPPORTED_CSS_PROPS = new Set\(\[/m,
		'EXTRA_SUPPORTED_CSS_PROPS must not be recreated inside installWorkerDomGlobals',
	);

	const { installWorkerDomGlobals, VirtualDocument } = await loadBridge();
	const doc = new VirtualDocument('https://example.test/');
	const target = {};
	const bridge = installWorkerDomGlobals(target, {
		doc,
		url: 'https://example.test/',
		origin: 'https://example.test',
	});
	try {
		const { CSS } = target;
		assert.ok(CSS && typeof CSS.supports === 'function');

		// Modern properties from EXTRA_SUPPORTED_CSS_PROPS
		assert.equal(CSS.supports('accent-color', 'red'), true);
		assert.equal(CSS.supports('-webkit-backdrop-filter', 'blur(4px)'), true);
		assert.equal(CSS.supports('text-wrap', 'balance'), true);
		assert.equal(CSS.supports('word-wrap', 'break-word'), true);

		// Rejects unbalanced delimiters or braces/semicolons
		assert.equal(CSS.supports('backdrop-filter', 'blur(4px'), false);
		assert.equal(CSS.supports('accent-color', 'red; color: blue'), false);

		// Unknown property remains false
		assert.equal(CSS.supports('not-a-real-prop-xyz', 'value'), false);
	} finally {
		bridge?.dispose?.();
	}
});
