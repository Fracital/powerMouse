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

function loadFastRootRelative() {
	const src = readFileSync(path.join(root, 'src/vdom/ViewportHost.ts'), 'utf8');
	const tailMatch = src.match(/function isSafeCssUrlTail\([\s\S]*?\n\}/);
	const relMatch = src.match(/function fastRootRelativeUrl\([\s\S]*?\n\}/);
	assert.ok(tailMatch, 'isSafeCssUrlTail helper should exist');
	assert.ok(relMatch, 'fastRootRelativeUrl helper should exist');
	assert.match(
		src,
		/const fast = fastRootRelativeUrl\(trimmed, this\.baseUrl\);/,
	);
	assert.match(src, /let abs = fastRootRelativeUrl\(rawUrl, effectiveBase\);/);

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
	const js = esbuild.transformSync(`${tailMatch[0]}\n${relMatch[0]}`, {
		loader: 'ts',
	}).code;
	return new Function(
		'fastCanonicalOrigin',
		`${js}; return fastRootRelativeUrl;`,
	)(urlShape.exports.fastCanonicalOrigin);
}

test('ViewportHost fastRootRelativeUrl matches URL resolution and rejects unsafe inputs', () => {
	const fastRootRelativeUrl = loadFastRootRelative();
	const base = 'https://example.com/dir/page.html?x=1';

	for (const raw of ['/img/a.png', '/a/b?q=1', '/']) {
		assert.equal(fastRootRelativeUrl(raw, base), new URL(raw, base).href);
	}

	for (const unsafe of [
		'',
		'relative.png',
		'//cdn.example.com/a.png',
		'/a/../b.png',
		'/a/./b.png',
		'/a\\b.png',
		'/a%20b.png',
		'/a#frag',
		'/a\tb.png',
		'/a b.png',
		'/café.png',
	]) {
		assert.equal(
			fastRootRelativeUrl(unsafe, base),
			null,
			`expected null for ${JSON.stringify(unsafe)}`,
		);
	}

	assert.equal(
		fastRootRelativeUrl('/a.png', 'https://EXAMPLE.COM:8443/dir/'),
		null,
	);
});
