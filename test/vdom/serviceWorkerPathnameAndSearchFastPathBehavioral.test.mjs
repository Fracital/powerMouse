import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadPathnameAndSearch() {
	const src = fs.readFileSync('src/server/serviceWorker.ts', 'utf8');
	const start = src.indexOf('function pathnameAndSearch(');
	const end = src.indexOf('\nexport function isHttpOrHttpsUrl(');
	assert.ok(start >= 0 && end > start, 'missing pathnameAndSearch');
	const out = await esbuild.transform(`export ${src.slice(start, end)}`, {
		loader: 'ts',
		format: 'esm',
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(out.code).toString('base64')}#${Math.random()}`
	);
	return mod.pathnameAndSearch;
}

function refPathnameAndSearch(url) {
	const { pathname, search } = new URL(url);
	return `${pathname}${search}`;
}

describe('src/server/serviceWorker pathnameAndSearch fast path', () => {
	test('matches new URL() across canonical URLs and all 5 P899 divergence cases', async () => {
		const pathnameAndSearch = await loadPathnameAndSearch();
		const cases = [
			'https://example.com/path/page.html?id=42#section',
			'https://example.com/path/page.html?id=42',
			'http://cdn.example.org/assets/app.js',
			'https://example.com/',
			'https://example.com',
			'https://example.com/a/%2e%2e/b?x=1#h',
			"https://example.com/a/b?x='1'#h",
			'https://example.com/a/../b?x=1',
			'https://example.com/a/./b?x=1',
			'https://example.com/a\\b?x=1',
			'https://example.com?foo=bar/baz',
			'https://example.com#frag/slash',
			'https://example.com/space here?a=1',
			'https://example.com/encoded%20ok?a=1#h',
			'https://example.com/{id}?a=1',
			'https://user:pass@example.com/p?q=1',
			'https://example.com:8443/p?q=1#h',
			'https://xn--99999999.com/a',
		];
		for (const url of cases) {
			let expected;
			try {
				expected = refPathnameAndSearch(url);
			} catch {
				assert.throws(() => pathnameAndSearch(url));
				continue;
			}
			assert.equal(pathnameAndSearch(url), expected, `mismatch for ${url}`);
		}
	});
});
