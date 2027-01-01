import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * as inline from './src/server/inline.ts';
				export * as cm from './src/server/cacheMarks.ts';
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
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('inline validates base64url tokens, handles put-before-take and take-before-put, and rejects foreign dirs', async () => {
	const { inline } = await loadModules();

	const tok1 = 'AbCdEfGhIjKlMnOpQrSt_1';
	const tok2 = 'AbCdEfGhIjKlMnOpQrSt-2';
	assert.equal(inline.isInlineToken(tok1), true);
	assert.equal(inline.isInlineToken('short'), false);
	assert.equal(inline.isInlineToken('AbCdEfGhIjKlMnOpQrSt+1'), false);

	const doc1 = {
		directory: '/a/',
		markup: '<p>one</p>',
		url: 'https://a.test/',
	};
	inline.putInline(tok1, doc1);
	// Foreign directory consumes the token and returns null.
	assert.equal(await inline.takeInline(tok1, '/b/'), null);

	inline.putInline(tok1, doc1);
	const got1 = await inline.takeInline(tok1, '/a/');
	assert.equal(got1?.markup, '<p>one</p>');

	// Take before put wakes waiter with matching directory.
	const pending = inline.takeInline(tok2, '/a/');
	inline.putInline(tok2, {
		directory: '/a/',
		markup: '<p>two</p>',
		url: 'https://a.test/2',
	});
	const got2 = await pending;
	assert.equal(got2?.markup, '<p>two</p>');
});

test('cacheMarks generates 64-hex secrets, derives per-site marks, ignores bad secrets, and rotates cleanly', async () => {
	const { cm } = await loadModules();

	assert.equal(cm.cacheMarkOf('https://a.test'), '');
	let kept = '';
	cm.keepCacheSecretWith(async (s) => {
		kept = s;
	});

	const s1 = cm.newCacheSecret();
	assert.match(s1, /^[0-9a-f]{64}$/);
	cm.useCacheSecret('bad-secret');
	assert.equal(cm.cacheMarkOf('https://a.test'), '');

	cm.useCacheSecret(s1);
	assert.equal(cm.cacheMarkOf(null), '');
	const mA = cm.cacheMarkOf('https://a.test');
	const mACtrl = cm.cacheMarkOf('https://a.test', 'sw1');
	const mB = cm.cacheMarkOf('https://b.test');
	assert.equal(mA.length, 16);
	assert.match(mA, /^[A-Za-z0-9_-]{16}$/);
	assert.notEqual(mA, mACtrl);
	assert.notEqual(mA, mB);
	// Cached hit returns identical value.
	assert.equal(cm.cacheMarkOf('https://a.test'), mA);

	await cm.renewCacheSecret();
	assert.match(kept, /^[0-9a-f]{64}$/);
	assert.notEqual(kept, s1);
	assert.notEqual(cm.cacheMarkOf('https://a.test'), mA);
});
