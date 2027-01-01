import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

test('serviceWorker siteOf fast path matches URL-based same-origin/same-site/cross-site semantics', async () => {
	const src = fs.readFileSync(
		path.resolve('src/server/serviceWorker.ts'),
		'utf8',
	);
	const start = src.indexOf('function canonicalHostStart(');
	assert.notEqual(start, -1, 'canonicalHostStart not found');
	const end = src.indexOf('/**\n * one controller per address', start);
	assert.notEqual(end, -1, 'siteOf block end not found');
	const snippet = src.slice(start, end) + '\nexport { siteOf };';

	const res = await esbuild.build({
		stdin: {
			contents: snippet,
			loader: 'ts',
			sourcefile: 'siteOf.ts',
		},
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});

	const siteBetween = (from, to) => {
		if (from.origin === to.origin) return 'same-origin';
		if (from.protocol !== to.protocol) return 'cross-site';
		const a = from.hostname.split('.').slice(-2).join('.');
		const b = to.hostname.split('.').slice(-2).join('.');
		return a === b ? 'same-site' : 'cross-site';
	};
	const refSiteOf = (initiator, url) => {
		try {
			const from = new URL(initiator);
			const to = new URL(url);
			for (const u of [from, to]) {
				if (u.protocol === 'ws:') u.protocol = 'http:';
				else if (u.protocol === 'wss:') u.protocol = 'https:';
			}
			return siteBetween(from, to);
		} catch {
			return 'cross-site';
		}
	};

	const mod = { exports: {} };
	new Function('module', 'exports', 'siteBetween', res.outputFiles[0].text)(
		mod,
		mod.exports,
		siteBetween,
	);
	const { siteOf } = mod.exports;

	const cases = [
		['https://example.com/app', 'wss://example.com/ws', 'same-origin'],
		['http://example.com/app', 'ws://example.com/ws', 'same-origin'],
		['https://example.com/app', 'https://example.com/api', 'same-origin'],
		['wss://example.com/ws', 'https://example.com/app', 'same-origin'],
		['https://example.com/app', 'ws://example.com/ws', 'cross-site'],
		['http://example.com/app', 'wss://example.com/ws', 'cross-site'],
		['https://example.com/app', 'wss://sub.example.com/ws', 'same-site'],
		['https://example.com/app', 'wss://other.example/ws', 'cross-site'],
		['https://EXAMPLE.COM/app', 'wss://example.com/ws', 'same-origin'],
		['https://example.com:443/app', 'wss://example.com/ws', 'same-origin'],
		['https://example.com:8443/app', 'wss://example.com/ws', 'same-site'],
		['http://127.0.0.1/app', 'ws://127.0.0.1/ws', 'same-origin'],
		['https://example.com./app', 'wss://example.com./ws', 'same-origin'],
		['https://example.com./app', 'wss://example.com/ws', 'cross-site'],
		['not-a-url', 'wss://example.com/ws', 'cross-site'],
		['https://example.com/app', 'not-a-url', 'cross-site'],
	];

	for (const [from, to, expected] of cases) {
		assert.equal(refSiteOf(from, to), expected, `ref(${from}, ${to})`);
		assert.equal(siteOf(from, to), expected, `fast(${from}, ${to})`);
	}
});
