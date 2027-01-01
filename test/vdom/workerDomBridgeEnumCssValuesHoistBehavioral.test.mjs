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

test('ENUM_CSS_VALUES, isCssWideKeyword, and IMPORTANT_CSS_SUFFIX_RE are hoisted and preserve CSS.supports semantics', async () => {
	const source = fs.readFileSync(
		path.join(ROOT, 'src/vdom/WorkerDomBridge.ts'),
		'utf8',
	);
	assert.match(source, /^const ENUM_CSS_VALUES:/m);
	assert.doesNotMatch(source, /^\tconst ENUM_CSS_VALUES:/m);
	assert.match(source, /^const isCssWideKeyword =/m);
	assert.doesNotMatch(source, /^\tconst isCssWideKeyword =/m);
	assert.match(source, /^const IMPORTANT_CSS_SUFFIX_RE =/m);
	assert.doesNotMatch(source, /^\tconst IMPORTANT_CSS_SUFFIX_RE =/m);
	assert.match(
		source,
		/\(unprefixed !== lowerProp && EXTRA_SUPPORTED_CSS_PROPS\.has\(unprefixed\)\)/,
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
		assert.equal(CSS.supports('position', 'sticky'), true);
		assert.equal(CSS.supports('position', 'sticky !important'), true);
		assert.equal(CSS.supports('position', 'invalid-pos'), false);
		assert.equal(CSS.supports('position', 'inherit'), true);
		assert.equal(CSS.supports('container-type', 'inline-size'), true);
		assert.equal(CSS.supports('flex-direction', 'row-reverse'), true);
		assert.equal(CSS.supports('text-wrap', 'pretty'), true);
		assert.equal(CSS.supports('text-wrap', 'bogus'), false);
		assert.equal(CSS.supports('box-sizing', 'var(--bs)'), true);
		assert.equal(CSS.supports('-webkit-box-sizing', 'border-box'), true);
		assert.equal(CSS.supports('unknown-prop', 'x'), false);
	} finally {
		bridge?.dispose?.();
	}
});
