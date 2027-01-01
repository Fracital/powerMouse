import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWindowUrls() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/server/windowURLs.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('windowURL checks seen cache first, skips special schemes, and clears cache on route changes', async () => {
	const { addWindowRoutes, windowURL } = await loadWindowUrls();

	let calls = 0;
	const reader1 = (u) => {
		calls++;
		return u.startsWith('https://proxy.test/p/')
			? 'https://origin.test/page'
			: undefined;
	};
	addWindowRoutes('/p/', reader1);

	assert.equal(windowURL(''), null);
	assert.equal(windowURL('about:srcdoc'), null);
	assert.equal(windowURL('blob:https://proxy.test/1'), null);
	assert.equal(calls, 0);

	const u1 = windowURL('https://proxy.test/p/1');
	const u2 = windowURL('https://proxy.test/p/1');
	assert.equal(u1?.href, 'https://origin.test/page');
	assert.equal(u2, u1);
	assert.equal(calls, 1);

	// Re-adding the same reader keeps cache intact.
	addWindowRoutes('/p/', reader1);
	assert.equal(windowURL('https://proxy.test/p/1'), u1);
	assert.equal(calls, 1);

	// Replacing reader clears seen cache.
	addWindowRoutes('/p/', () => 'https://other.test/page');
	assert.equal(
		windowURL('https://proxy.test/p/1')?.href,
		'https://other.test/page',
	);
});
