import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadFastHelper() {
	const src = readFileSync(path.join(root, 'src/server/edgeBundle.ts'), 'utf8');
	const match = src.match(/function fastRootRelativeScriptUrl\([\s\S]*?\n\}/);
	assert.ok(match, 'fastRootRelativeScriptUrl helper should exist');
	assert.match(
		src,
		/const fastAbs = fastRootRelativeScriptUrl\(srcAttr, baseUrl\);/,
	);

	const built = esbuild.buildSync({
		entryPoints: [path.join(root, 'src/urlShape.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const urlShape = { exports: {} };
	new Function('require', 'module', 'exports', built.outputFiles[0].text)(
		require,
		urlShape,
		urlShape.exports,
	);
	const js = esbuild.transformSync(match[0], { loader: 'ts' }).code;
	return new Function(
		'fastCanonicalOrigin',
		`${js}; return fastRootRelativeScriptUrl;`,
	)(urlShape.exports.fastCanonicalOrigin);
}

test('edgeBundle fastRootRelativeScriptUrl matches URL resolution and rejects unsafe inputs', () => {
	const fastRootRelativeScriptUrl = loadFastHelper();
	const base = 'https://example.com/app/index.html';

	for (const raw of ['/js/app.js', '/bundle.mjs?v=2', '/']) {
		assert.equal(fastRootRelativeScriptUrl(raw, base), new URL(raw, base).href);
	}

	for (const unsafe of [
		'',
		'app.js',
		'//cdn.example.com/app.js',
		'/a/../b.js',
		'/a/./b.js',
		'/a\\b.js',
		'/a%20b.js',
		'/a.js#frag',
		'/a b.js',
		'/a\tb.js',
		'/café.js',
	]) {
		assert.equal(
			fastRootRelativeScriptUrl(unsafe, base),
			null,
			`expected null for ${JSON.stringify(unsafe)}`,
		);
	}

	assert.equal(
		fastRootRelativeScriptUrl('/app.js', 'https://EXAMPLE.COM:8443/'),
		null,
	);
});
