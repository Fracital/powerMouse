import assert from 'node:assert/strict';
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

test('insecureRequests tracks URL/client flags, strips fragments, promotes clientId, and clears', () => {
	const { rememberUpgradeInsecure, upgradesInsecure } = loadTs(
		'src/server/insecureRequests.ts',
	);

	assert.equal(upgradesInsecure('c1', 'https://proxy.test/doc'), false);

	rememberUpgradeInsecure('https://proxy.test/doc#frag1', undefined, true);
	assert.equal(upgradesInsecure('c1', 'https://proxy.test/doc#frag2'), true);
	// Client id was promoted by URL match.
	assert.equal(upgradesInsecure('c1', 'https://proxy.test/other'), true);

	rememberUpgradeInsecure('https://proxy.test/doc', 'c1', false);
	assert.equal(upgradesInsecure('c1', 'https://proxy.test/doc'), false);
});

test('insecureForm extracts safe formFields and escapes interstitial HTML', async () => {
	const { formFields, insecureFormPage } = loadTs('src/server/insecureForm.ts');

	assert.deepEqual(
		await formFields(new Request('https://example.test/submit')),
		[],
	);

	const post = new Request('https://example.test/submit', {
		method: 'POST',
		headers: {
			'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
		},
		body: 'a=1&b=two',
	});
	assert.deepEqual(await formFields(post), [
		['a', '1'],
		['b', 'two'],
	]);

	const jsonReq = new Request('https://example.test/submit', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: '{}',
	});
	assert.equal(await formFields(jsonReq), null);

	const page = insecureFormPage(
		'https://proxy.test/a"b<c>',
		'POST',
		[['k&1', 'v<>"\'']],
		'text/plain"',
	);
	assert.equal(page.status, 200);
	assert.equal(page.headers.get('cache-control'), 'no-store');
	const html = await page.text();
	assert.match(html, /action="https:\/\/proxy\.test\/a&quot;b&lt;c&gt;"/);
	assert.match(html, /enctype="text\/plain&quot;"/);
	assert.match(html, /name="k&amp;1" value="v&lt;&gt;&quot;&#39;"/);
	assert.doesNotMatch(html, /value="v<>"/);

	const noSend = await insecureFormPage(
		'https://proxy.test/',
		'POST',
		null,
		'',
	).text();
	assert.doesNotMatch(noSend, /id="proceed-button"/);
});
