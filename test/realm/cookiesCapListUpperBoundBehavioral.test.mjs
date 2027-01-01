import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadCookies() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/server/Cookies.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

const { BrowserCookieArray } = loadCookies();

function mk(name, value, extra = {}) {
	return {
		name,
		value,
		domain: 'example.test',
		path: '/',
		created: 1,
		bytes: false,
		...extra,
	};
}

test('BrowserCookieArray.header() fast-skips small jars and accurately caps oversized jars', () => {
	const small = new BrowserCookieArray(
		mk('a', '1'),
		mk('b', '2'),
		mk('', 'bare'),
	);
	assert.equal(small.header(), 'a=1; b=2; bare');

	const big = new BrowserCookieArray(
		mk('drop', 'x'.repeat(70000), { path: '/', created: 1 }),
		mk('keep', 'y'.repeat(100), { path: '/app', created: 2 }),
		mk('uni', '🚀', { path: '/app/sub', created: 3 }),
	);
	const hdr = big.header();
	assert.ok(hdr.includes('keep='));
	assert.ok(hdr.includes('uni='));
	assert.ok(!hdr.includes('drop='));
});
