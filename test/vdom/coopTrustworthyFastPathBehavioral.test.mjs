import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadCoop() {
	const built = await esbuild.build({
		entryPoints: [path.resolve('src/coop.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('coop trustworthy fast-path matches loopback/https/invalid edge cases exactly', async () => {
	const { trustworthy, openerPolicy } = await loadCoop();

	// Loopback fast-path positives.
	for (const origin of [
		'http://localhost',
		'http://localhost:8080',
		'http://localhost:65535/',
		'http://app.localhost',
		'http://a.b-1.localhost:3000/x?y=1#z',
		'http://127.0.0.1',
		'http://127.0.0.1:80',
		'http://127.0.0',
		'http://127.255.255.254:443/',
		'http://[::1]',
		'http://[::1]:9222/json',
		'https://example.com',
		'HTTPS://EXAMPLE.COM',
		'HTTP://LOCALHOST:8080',
	]) {
		assert.equal(trustworthy(origin), true, origin);
	}

	// Verify exact parity with WHATWG URL semantics for both ..localhost and .localhost.
	for (const origin of ['http://..localhost', 'http://.localhost']) {
		assert.equal(
			trustworthy(origin),
			new URL(origin).hostname.endsWith('.localhost'),
			origin,
		);
	}

	// Negatives and fallback edges.
	for (const origin of [
		'',
		'ftp://localhost',
		'http://example.com',
		'http://localhost.evil.com',
		'http://127.0.0.1.evil.com',
		'http://127.999.0.1',
		'http://[::2]',
		'http://[::1]:99999',
		'http://localhost:99999',
		'http://localhost:abc',
		'http://not a host',
		'http://',
	]) {
		assert.equal(trustworthy(origin), false, origin);
	}

	// openerPolicy respects trustworthy() on loopback vs plain http.
	assert.equal(
		openerPolicy('same-origin; report-to="g"', 'http://127.0.0.1:8080'),
		'same-origin',
	);
	assert.equal(
		openerPolicy('same-origin', 'http://localhost:3000'),
		'same-origin',
	);
	assert.equal(openerPolicy('same-origin', 'http://[::1]:8080'), 'same-origin');
	assert.equal(openerPolicy('same-origin', 'http://example.com'), '');
	assert.equal(openerPolicy('unknown', 'https://example.com'), '');
});
