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
	const src = readFileSync(path.join(root, 'src/vdom/vdomWorker.ts'), 'utf8');
	assert.match(src, /import \{[^}]*\bfastCanonicalOrigin\b[^}]*\} from '\.\.\/urlShape';/);
	const match = src.match(/function fastRootRelativeWorkerUrl\([\s\S]*?\n\}/);
	assert.ok(match, 'fastRootRelativeWorkerUrl helper should exist');
	assert.match(
		src,
		/const fast = fastRootRelativeWorkerUrl\(trimmedSrc, baseUrl\);/,
	);
	assert.match(src, /const fast = fastRootRelativeWorkerUrl\(raw, baseUrl\);/);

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
		`${js}; return fastRootRelativeWorkerUrl;`,
	)(urlShape.exports.fastCanonicalOrigin);
}

test('vdomWorker fastRootRelativeWorkerUrl matches URL resolution and rejects unsafe inputs', () => {
	const fastRootRelativeWorkerUrl = loadFastHelper();
	const base = 'https://example.com/app/page.html';

	for (const raw of ['/js/app.js', '/img/a.png?v=1', '/']) {
		assert.equal(fastRootRelativeWorkerUrl(raw, base), new URL(raw, base).href);
	}

	for (const unsafe of [
		'',
		'rel.js',
		'//cdn.example.com/a.js',
		'/a/../b.js',
		'/a/./b.js',
		'/a\\b.js',
		'/a%20b.js',
		'/a#frag',
		'/a\tb.js',
		'/a b.js',
		'/café.js',
	]) {
		assert.equal(
			fastRootRelativeWorkerUrl(unsafe, base),
			null,
			`expected null for ${JSON.stringify(unsafe)}`,
		);
	}

	assert.equal(fastRootRelativeWorkerUrl('/a.js', undefined), null);
	assert.equal(
		fastRootRelativeWorkerUrl('/a.js', 'https://EXAMPLE.COM:8443/'),
		null,
	);
});
