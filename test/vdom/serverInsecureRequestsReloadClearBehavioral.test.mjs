import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadInsecureRequests() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					rememberUpgradeInsecure,
					upgradesInsecure,
				} from './src/server/insecureRequests.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('rememberUpgradeInsecure clears stale URL and client entries when disabled on reload', async () => {
	const { rememberUpgradeInsecure, upgradesInsecure } =
		await loadInsecureRequests();

	const urlA = 'https://proxy.example/page-a';
	const urlB = 'https://proxy.example/page-b';

	rememberUpgradeInsecure(`${urlA}#section-1`, 'client-a');
	rememberUpgradeInsecure(urlB, 'client-b');

	assert.equal(upgradesInsecure('client-a', urlA), true);
	assert.equal(upgradesInsecure(undefined, `${urlA}#other`), true);
	assert.equal(upgradesInsecure('client-b', urlB), true);

	// Reloading page-a without upgrade-insecure-requests clears only page-a / client-a
	rememberUpgradeInsecure(`${urlA}#section-2`, 'client-a', false);

	assert.equal(upgradesInsecure('client-a', urlA), false);
	assert.equal(upgradesInsecure(undefined, urlA), false);
	assert.equal(upgradesInsecure('client-a'), false);

	// Separate document and client remain upgrading
	assert.equal(upgradesInsecure('client-b', urlB), true);
	assert.equal(upgradesInsecure(undefined, urlB), true);

	// Re-enabling works cleanly and hash is ignored
	rememberUpgradeInsecure(urlA, undefined, true);
	assert.equal(upgradesInsecure('client-new', `${urlA}#hash`), true);
	// Client learned from URL hit is cleared when forgotten with that clientId
	rememberUpgradeInsecure(urlA, 'client-new', false);
	assert.equal(upgradesInsecure('client-new', urlA), false);
});
