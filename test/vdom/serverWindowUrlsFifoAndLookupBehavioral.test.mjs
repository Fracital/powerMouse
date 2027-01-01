import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadWindowURLs() {
	const result = await esbuild.build({
		entryPoints: ['src/server/windowURLs.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

describe('server/windowURLs lookup, caching, and eviction', () => {
	test('handles empty/special schemes, multi-reader lookup, and invalid URLs', async () => {
		const { addWindowRoutes, windowURL } = await loadWindowURLs();
		assert.equal(windowURL(''), null);
		assert.equal(windowURL('https://host.test/p'), null);

		let calls = 0;
		addWindowRoutes('/a/', (url) => {
			calls += 1;
			if (url.startsWith('https://host.test/a/')) {
				return 'https://real-a.example/page';
			}
			return undefined;
		});
		addWindowRoutes('/b/', (url) => {
			if (url.startsWith('https://host.test/b/bad')) return 'not a :// url';
			if (url.startsWith('https://host.test/b/null')) return null;
			return undefined;
		});

		assert.equal(windowURL('about:blank'), null);
		assert.equal(windowURL('blob:https://host.test/123'), null);
		assert.equal(calls, 0);

		const hit1 = windowURL('https://host.test/a/1');
		const hit2 = windowURL('https://host.test/a/1');
		assert.equal(hit1?.href, 'https://real-a.example/page');
		assert.equal(hit2, hit1);
		assert.equal(calls, 1);

		assert.equal(windowURL('https://host.test/b/bad'), null);
		assert.equal(windowURL('https://host.test/b/null'), null);
		assert.equal(windowURL('https://host.test/other'), null);
	});

	test('evicts past SEEN_LIMIT (2048) and clears cache when reader changes', async () => {
		const { addWindowRoutes, windowURL } = await loadWindowURLs();
		let calls = 0;
		const reader = (url) => {
			calls += 1;
			return `https://site.example/${url.slice(-4)}`;
		};
		addWindowRoutes('/s/', reader);
		// Re-registering identical reader does not clear cache.
		windowURL('https://host.test/s/0000');
		addWindowRoutes('/s/', reader);
		windowURL('https://host.test/s/0000');
		assert.equal(calls, 1);

		for (let i = 1; i <= 2050; i++) {
			windowURL(`https://host.test/s/${String(i).padStart(4, '0')}`);
		}
		assert.equal(calls, 2051);
		// Entry 0001 was evicted when reaching 2048+ entries.
		windowURL('https://host.test/s/0001');
		assert.equal(calls, 2052);

		// Replacing the reader clears the seen cache.
		addWindowRoutes('/s/', () => 'https://new.example/');
		assert.equal(
			windowURL('https://host.test/s/2050')?.href,
			'https://new.example/',
		);
	});
});
