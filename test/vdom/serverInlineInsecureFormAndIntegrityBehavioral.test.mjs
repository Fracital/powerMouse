import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

const inlineMod = await loadTsModule('src/server/inline.ts');
const formMod = await loadTsModule('src/server/insecureForm.ts');
const integrityMod = await loadTsModule('src/server/integrity.ts');

test('inline validates token format and stores/takes InlineDocument entries', async () => {
	assert.equal(inlineMod.INLINE_MAX, 4 * 1024 * 1024);
	const good = 'AbCdEfGhIjKlMnOpQrStUv';
	assert.equal(inlineMod.isInlineToken(good), true);
	assert.equal(inlineMod.isInlineToken('short'), false);
	assert.equal(inlineMod.isInlineToken('bad!chars!123456789012'), false);

	inlineMod.putInline(good, {
		directory: '/stomp/ctrl1/',
		markup: '<p>hello</p>',
		url: 'https://a.example/',
	});
	const wrongDir = await inlineMod.takeInline(good, '/stomp/other/');
	assert.equal(wrongDir, null);

	inlineMod.putInline(good, {
		directory: '/stomp/ctrl1/',
		markup: '<p>hello</p>',
		url: 'https://a.example/',
	});
	const taken = await inlineMod.takeInline(good, '/stomp/ctrl1/');
	assert.ok(taken !== null);
	assert.equal(taken.markup, '<p>hello</p>');
	assert.equal(taken.url, 'https://a.example/');
});

test('insecureForm parses formFields from Request and builds warning Response', async () => {
	const req = new Request('http://insecure.example/submit', {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: 'user=alice&note=hello+world',
	});
	const fields = await formMod.formFields(req);
	assert.deepEqual(fields, [
		['user', 'alice'],
		['note', 'hello world'],
	]);

	const res = formMod.insecureFormPage(
		'http://insecure.example/submit',
		'POST',
		fields,
		'application/x-www-form-urlencoded',
	);
	assert.equal(res.status, 200);
	const html = await res.text();
	assert.ok(html.includes('<!doctype html>'));
	assert.ok(html.includes('insecure.example'));
	assert.ok(html.includes('name="user" value="alice"'));
});

test('integrityHolds verifies 256/384 route marks and enforces strongest algorithm', async () => {
	const bytes = new TextEncoder().encode('console.log(42);');
	const sha256 = createHash('sha256').update(bytes).digest('base64url');
	const sha384 = createHash('sha384').update(bytes).digest('base64url');

	assert.equal(await integrityMod.integrityHolds(bytes, `256-${sha256}`), true);
	assert.equal(await integrityMod.integrityHolds(bytes, `384-${sha384}`), true);
	assert.equal(
		await integrityMod.integrityHolds(bytes, `256-${'A'.repeat(43)}`),
		false,
	);
	// strongest algorithm wins: bad 384 fails even with valid 256
	assert.equal(
		await integrityMod.integrityHolds(
			bytes,
			`256-${sha256}.384-${'A'.repeat(64)}`,
		),
		false,
	);
	// valid 384 passes even with bad 256
	assert.equal(
		await integrityMod.integrityHolds(
			bytes,
			`256-${'A'.repeat(43)}.384-${sha384}`,
		),
		true,
	);
	assert.equal(await integrityMod.integrityHolds(bytes, ''), true);
});
