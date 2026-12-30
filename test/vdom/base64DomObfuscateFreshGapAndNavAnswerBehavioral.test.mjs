import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('base64 round-trips empty, short, and pair-table (>48 byte) payloads matching Buffer', async () => {
	const { encodeBase64, decodeBase64 } = await load('src/base64.ts');

	for (const len of [0, 1, 2, 3, 4, 47, 48, 49, 50, 51, 100]) {
		const bytes = Uint8Array.from(
			{ length: len },
			(_, i) => (i * 37 + 13) & 255,
		);
		const encoded = encodeBase64(bytes);
		assert.equal(encoded, Buffer.from(bytes).toString('base64'));
		assert.deepEqual(decodeBase64(encoded), bytes);
	}
});

test('domObfuscate round-trips tokens, ids, custom element tags, HTML tags, classes, and attrs idempotently', async () => {
	const obf = await load('src/domObfuscate.ts');
	const key = '0123456789abcdef';

	const tok = obf.obfuscateToken('hero-banner', key);
	assert.notEqual(tok, 'hero-banner');
	assert.match(tok, /^[a-z]{2}[a-z2-7]+$/);
	assert.equal(obf.obfuscateToken(tok, key), tok);
	assert.equal(obf.deobfuscateToken(tok, key), 'hero-banner');
	assert.equal(obf.deobfuscateToken(tok, 'fedcba9876543210'), null);

	const uni = obf.obfuscateToken('café-🚀', key);
	assert.equal(obf.deobfuscateToken(uni, key), 'café-🚀');

	assert.equal(obf.isCustomElementTag('my-widget'), true);
	assert.equal(obf.isCustomElementTag('font-face'), false);
	assert.equal(obf.isCustomElementTag('div'), false);

	const tag = obf.obfuscateTagName('my-widget', key);
	assert.match(tag, /^[a-z]{2}-[a-z2-7]+$/);
	assert.equal(obf.obfuscateTagName(tag, key), tag);
	assert.equal(obf.deobfuscateTagName(tag, key), 'my-widget');
	assert.equal(obf.deobfuscateTagName(tag.toUpperCase(), key), 'MY-WIDGET');

	const html =
		'<my-widget><div is="my-button">ok</div><script>const x = "<my-fake>";</script></my-widget>';
	const obfHtml = obf.obfuscateHTMLTags(html, key);
	assert.ok(!obfHtml.includes('<my-widget>'));
	assert.ok(obfHtml.includes('<script>const x = "<my-fake>";</script>'));
	assert.equal(obf.deobfuscateHTMLTags(obfHtml, key), html);

	const cls = obf.obfuscateClassList('btn primary', key);
	assert.equal(obf.obfuscateClassList(cls, key), cls);
	assert.equal(obf.deobfuscateClassList(cls, key), 'btn primary');

	assert.equal(obf.isDataAttr('data-user-id'), true);
	assert.equal(obf.isDataAttr('data-stomp-x', 'data-stomp-'), false);
	assert.equal(obf.isObfuscatedAttrName('jscontroller'), true);
	assert.equal(obf.isObfuscatedAttrName('href'), false);
	const dataObf = obf.obfuscateAttrName('data-user-id', key);
	assert.ok(dataObf.startsWith('data-'));
	assert.equal(obf.obfuscateAttrName(dataObf, key), dataObf);
});

test('freshFrame emits escaped script and closeGapView removes only own gap getters', async () => {
	const [{ FRESH_FRAME_EVENT, freshFrameDocument }, { closeGapView }] =
		await Promise.all([load('src/freshFrame.ts'), load('src/gapView.ts')]);

	const doc = freshFrameDocument('https://proxy.test/a</script>');
	assert.ok(doc.includes(FRESH_FRAME_EVENT));
	assert.ok(doc.includes('\\u003c/script>'));
	assert.ok(!doc.includes('a</script>'));

	const fakeDoc = Object.create({ URL: 'proto' });
	for (const key of ['URL', 'documentURI', 'baseURI', 'referrer', 'domain']) {
		Object.defineProperty(fakeDoc, key, {
			configurable: true,
			get: () => 'gap',
		});
	}
	fakeDoc.custom = 'keep';
	closeGapView(fakeDoc);
	assert.equal(Object.hasOwn(fakeDoc, 'URL'), false);
	assert.equal(fakeDoc.URL, 'proto');
	assert.equal(fakeDoc.custom, 'keep');
});

test('navigationAnswer classifies 204/205, redirects, attachments, documents, and downloads', async () => {
	const { navigationAnswer } = await load('src/navigationAnswer.ts');

	assert.equal(navigationAnswer(204, null, null), 'nothing');
	assert.equal(navigationAnswer(205, 'text/html', null), 'nothing');
	assert.equal(navigationAnswer(302, 'application/octet-stream', null), null);
	assert.equal(
		navigationAnswer(200, 'text/html', 'attachment; filename="a.html"'),
		'download',
	);
	assert.equal(navigationAnswer(200, 'text/html; charset=utf-8', null), null);
	assert.equal(navigationAnswer(200, 'application/json', null), null);
	assert.equal(navigationAnswer(200, 'application/pdf', null), null);
	assert.equal(navigationAnswer(200, 'image/png', null), null);
	assert.equal(
		navigationAnswer(200, 'application/octet-stream', null),
		'download',
	);
	assert.equal(navigationAnswer(200, null, null), null);
});
