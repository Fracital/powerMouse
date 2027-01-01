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

function loadNormalizeOrigin() {
	const src = readFileSync(
		path.join(root, 'src/realm/mdnIndexedDbAndWorkers.ts'),
		'utf8',
	);
	assert.match(src, /import \{ fastCanonicalOrigin \} from '\.\.\/urlShape';/);
	const match = src.match(/function normalizeOrigin\([\s\S]*?\n\}/);
	assert.ok(match, 'normalizeOrigin helper should exist');
	assert.match(match[0], /fastCanonicalOrigin\(raw\)/);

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
	return new Function('fastCanonicalOrigin', `${js}; return normalizeOrigin;`)(
		urlShape.exports.fastCanonicalOrigin,
	);
}

test('mdnIndexedDbAndWorkers normalizeOrigin uses fastCanonicalOrigin with URL fallback', () => {
	const normalizeOrigin = loadNormalizeOrigin();

	assert.equal(normalizeOrigin(''), 'null');
	assert.equal(normalizeOrigin('   '), 'null');
	assert.equal(normalizeOrigin('https://example.com'), 'https://example.com');
	assert.equal(
		normalizeOrigin('https://sub.example.com/a/b?c=1#d'),
		'https://sub.example.com',
	);
	assert.equal(
		normalizeOrigin('  http://example.com/path  '),
		'http://example.com',
	);
	assert.equal(
		normalizeOrigin('HTTPS://EXAMPLE.COM:8443/path'),
		'https://example.com:8443',
	);
	assert.equal(
		normalizeOrigin('http://127.0.0.1:8080/x'),
		'http://127.0.0.1:8080',
	);
	assert.equal(normalizeOrigin('data:text/plain,hi'), 'null');
	assert.equal(normalizeOrigin('Not-A-URL'), 'not-a-url');
});
