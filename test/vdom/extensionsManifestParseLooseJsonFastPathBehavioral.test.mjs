import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadManifest() {
	const entry = path.join(ROOT, 'src/extensions/manifest.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { parseLooseJson, parseManifest } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/extensions/manifest.ts parseLooseJson handles clean, BOM, comments, trailing commas, and strings', async () => {
	const { parseLooseJson, parseManifest } = await loadManifest();

	// Clean strict JSON fast path
	assert.deepEqual(parseLooseJson('{"name":"ext","count":2}'), {
		name: 'ext',
		count: 2,
	});

	// Leading BOM fast path
	assert.deepEqual(parseLooseJson('\ufeff{"name":"bom"}'), { name: 'bom' });

	// Comments and trailing commas still work
	assert.deepEqual(
		parseLooseJson(
			'\ufeff{\n// line comment\n"name": "ext", /* block */\n"items": [1, 2,],\n}',
		),
		{ name: 'ext', items: [1, 2] },
	);

	// Strings containing comment-like sequences or comma-brace stay intact
	assert.deepEqual(
		parseLooseJson(
			'{"matches":["*://*/*"],"note":"a, } b // not comment /* nope */"}',
		),
		{
			matches: ['*://*/*'],
			note: 'a, } b // not comment /* nope */',
		},
	);

	// Invalid JSON still throws SyntaxError
	assert.throws(() => parseLooseJson('{bad'), SyntaxError);

	// parseManifest validates name and version
	assert.deepEqual(parseManifest('{"name":"ok","manifest_version":3}'), {
		name: 'ok',
		manifest_version: 3,
	});
	assert.throws(
		() => parseManifest('{"name":"bad","manifest_version":4}'),
		/manifest_version/,
	);
});
