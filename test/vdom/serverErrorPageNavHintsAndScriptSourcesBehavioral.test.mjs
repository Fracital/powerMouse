import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const errorPageMod = await loadTsModule('src/server/errorPage.ts');
const navHintsMod = await loadTsModule('src/server/navigationHints.ts');
const scriptSourcesMod = await loadTsModule('src/server/scriptSources.ts');

test('errorPage classifies document destinations and builds safe report script', () => {
	assert.equal(errorPageMod.isDocumentDestination('document'), true);
	assert.equal(errorPageMod.isDocumentDestination('iframe'), true);
	assert.equal(errorPageMod.isDocumentDestination('frame'), true);
	assert.equal(errorPageMod.isDocumentDestination('script'), false);
	assert.equal(errorPageMod.isDocumentDestination(''), false);

	const script = errorPageMod.errorReportScript(
		'https://example.com/a</script><script>alert(1)</script>',
		'client-1',
	);
	assert.ok(script.startsWith('<script>'));
	assert.ok(script.endsWith('</script>'));
	assert.equal(script.includes('</script><script>'), false);
});

test('navigationHints records, peeks, takes hints, chains, and initiators', () => {
	const url = 'https://example.com/nav#section';
	assert.equal(navHintsMod.peekNavigationHint(url), null);
	assert.equal(navHintsMod.takeNavigationHint(url), null);

	navHintsMod.recordNavigationHint(url, {
		origin: 'https://ref.example',
		site: 'https://ref.example',
		userActivation: true,
	});
	const peeked = navHintsMod.peekNavigationHint('https://example.com/nav');
	assert.ok(peeked !== null);
	assert.equal(peeked.origin, 'https://ref.example');

	const taken = navHintsMod.takeNavigationHint('https://example.com/nav');
	assert.ok(taken !== null);
	assert.equal(taken.userActivation, true);
	assert.equal(navHintsMod.takeNavigationHint('https://example.com/nav'), null);

	navHintsMod.recordNavigationChain('https://example.com/hop', [
		'https://a.example',
	]);
	assert.ok(navHintsMod.navigationChain('https://example.com/hop') !== null);

	navHintsMod.recordNavigationInitiator('https://example.com/init', {
		clientId: 'c-init',
		origin: 'https://a.example',
	});
	const init = navHintsMod.takeNavigationInitiator('https://example.com/init');
	assert.ok(init !== null);
	assert.equal(init.clientId, 'c-init');
	assert.equal(
		navHintsMod.takeNavigationInitiator('https://example.com/init'),
		null,
	);
});

test('scriptSources stores blob and serves full text or slice range', async () => {
	assert.equal(scriptSourcesMod.LAZY_SOURCE_MIN_BYTES, 64 * 1024);
	assert.equal(scriptSourcesMod.SOURCE_ROUTE, 'fsrc/');

	const key = 'abc123def';
	scriptSourcesMod.storeScriptSource(key, new Blob(['0123456789abcdef']));

	const full = await scriptSourcesMod.matchScriptSource(key);
	assert.equal(full.status, 200);
	assert.equal(await full.text(), '0123456789abcdef');

	const slice = await scriptSourcesMod.matchScriptSourceSlice(key, 4, 10);
	assert.equal(slice, '456789');

	const badKey = await scriptSourcesMod.matchScriptSource('bad-key');
	assert.equal(badKey.status, 404);
	assert.equal(
		await scriptSourcesMod.matchScriptSourceSlice('bad-key', 0, 4),
		null,
	);
	const missing = await scriptSourcesMod.matchScriptSource('zzz999yyy');
	assert.equal(missing.status, 404);
});
