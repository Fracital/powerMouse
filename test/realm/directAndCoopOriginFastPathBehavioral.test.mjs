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

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('coop trustworthy and openerPolicy preserve semantics on fast and fallback paths', () => {
	const { openerPolicy, realPolicy, switchesGroup, trustworthy } =
		loadTs('src/coop.ts');

	assert.equal(trustworthy('https://example.com'), true);
	assert.equal(trustworthy('https://sub.example.com/path'), true);
	assert.equal(trustworthy('HTTPS://EXAMPLE.COM:8443'), true);
	assert.equal(trustworthy('http://example.com'), false);
	assert.equal(trustworthy('http://sub.localhost'), true);
	assert.equal(trustworthy('http://localhost'), true);
	assert.equal(trustworthy('http://127.0.0.1'), true);
	assert.equal(trustworthy('http://127.0.0.1:8080'), true);
	assert.equal(trustworthy('http://[::1]'), true);
	assert.equal(trustworthy('http://127.0.0.1.evil.com'), false);
	assert.equal(trustworthy('ftp://example.com'), false);
	assert.equal(trustworthy('https://bad host'), false);
	assert.equal(trustworthy(''), false);

	assert.equal(
		openerPolicy('same-origin; report-to="default"', 'https://example.com'),
		'same-origin',
	);
	assert.equal(openerPolicy('same-origin', 'http://example.com'), '');
	assert.equal(openerPolicy('unknown', 'https://example.com'), '');
	assert.equal(openerPolicy(null, 'https://example.com'), '');

	assert.equal(
		switchesGroup([false, '', 'https://a.test'], '', 'https://b.test'),
		false,
	);
	assert.equal(
		switchesGroup(
			[true, 'same-origin-allow-popups', 'https://a.test'],
			'',
			'https://b.test',
		),
		false,
	);
	assert.equal(
		switchesGroup(
			[false, 'same-origin', 'https://a.test'],
			'same-origin',
			'https://a.test',
		),
		false,
	);
	assert.equal(
		switchesGroup(
			[false, 'same-origin', 'https://a.test'],
			'same-origin',
			'https://b.test',
		),
		true,
	);
	assert.equal(
		switchesGroup(
			[false, '', 'https://a.test'],
			'noopener-allow-popups',
			'https://a.test',
		),
		true,
	);
	assert.equal(realPolicy('', true), 'same-origin');
	assert.equal(realPolicy('same-origin', true), '');
	assert.equal(realPolicy('same-origin', false), 'same-origin');
});

test('direct/index.ts uses fastCanonicalOrigin for referrer Origin header with URL fallback', () => {
	const src = readFileSync(path.join(root, 'src/direct/index.ts'), 'utf8');
	assert.match(src, /import \{ fastCanonicalOrigin \} from '\.\.\/urlShape';/);
	assert.match(src, /fastCanonicalOrigin\(init\.referrer\)/);
	assert.match(src, /new URL\(init\.referrer\)\.origin/);
});
