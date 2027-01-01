import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const built = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('navigationAnswer classifies 204/205, redirects, attachments, and MIME types', async () => {
	const { navigationAnswer } = await loadModule('src/navigationAnswer.ts');

	assert.equal(navigationAnswer(204, 'text/html', null), 'nothing');
	assert.equal(navigationAnswer(205, null, null), 'nothing');
	assert.equal(
		navigationAnswer(302, 'application/octet-stream', 'attachment'),
		null,
	);
	assert.equal(
		navigationAnswer(200, 'text/html', 'attachment; filename="a.html"'),
		'download',
	);
	assert.equal(
		navigationAnswer(200, 'application/octet-stream', null),
		'download',
	);
	assert.equal(navigationAnswer(200, 'application/pdf', null), null);
	assert.equal(navigationAnswer(200, 'application/vnd.api+json', null), null);
	assert.equal(navigationAnswer(200, 'image/png', null), null);
	assert.equal(navigationAnswer(200, 'text/html; charset=utf-8', null), null);
	assert.equal(navigationAnswer(200, null, null), null);
});

test('namedRefusal round-trips with refusalNamed and truncates long URLs to origin', async () => {
	const { namedRefusal } = await loadModule('src/refusalName.ts');
	const { refusalNamed } = await loadModule('src/csp.ts');

	const shortUrl = 'https://blocked.test/path?a=1#frag';
	const shortNamed = namedRefusal(shortUrl);
	assert.equal(
		refusalNamed(new URL(shortNamed).hostname),
		'https://blocked.test/path?a=1',
	);

	const longUrl = `https://blocked.test/${'x'.repeat(200)}`;
	const longNamed = namedRefusal(longUrl);
	assert.equal(
		refusalNamed(new URL(longNamed).hostname),
		'https://blocked.test/',
	);
});

test('mixedContentNotices formats typeName and all 7 notice kinds', async () => {
	const { typeName, noticeText } = await loadModule(
		'src/mixedContentNotices.ts',
	);
	assert.equal(typeName('script'), 'script');
	assert.equal(typeName('style'), 'stylesheet');
	assert.equal(typeName('iframe'), 'frame');
	assert.equal(typeName('sharedworker'), 'Shared Worker script');
	assert.equal(typeName('unknown'), 'resource');

	const page = 'https://app.test/';
	const url = 'http://insecure.test/res';
	assert.equal(
		noticeText({ kind: 'blocked', destination: 'script', url }, page).level,
		'error',
	);
	assert.equal(
		noticeText({ kind: 'websocket', url: 'ws://insecure.test/ws' }, page).level,
		'error',
	);
	for (const kind of [
		'upgraded',
		'not-upgraded-ip',
		'not-upgraded-local',
		'should-also',
		'form',
	]) {
		const out = noticeText({ kind, destination: 'image', url }, page);
		assert.equal(out.level, 'warn', `kind=${kind}`);
		assert.ok(out.text.includes(url), `url missing for kind=${kind}`);
	}
});
