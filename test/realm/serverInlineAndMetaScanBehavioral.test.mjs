import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBundle(entrySource) {
	const result = await esbuild.build({
		stdin: {
			contents: entrySource,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('inline: token validation, put-before-take, take-before-put wakeup, and directory isolation', async () => {
	const { isInlineToken, putInline, takeInline } = await loadBundle(
		`export * from './src/server/inline.ts';`,
	);

	assert.equal(isInlineToken('abcdefghij0123456789-_'), true);
	assert.equal(isInlineToken('short'), false);
	assert.equal(isInlineToken('abcdefghij0123456789+/'), false);

	const t1 = 'aaaaaaaaaaaaaaaaaaaaaa';
	putInline(t1, {
		directory: '/stomp/dir1/',
		markup: '<p>one</p>',
		url: 'https://a.example/',
	});
	// wrong directory consumes token and returns null
	assert.equal(await takeInline(t1, '/stomp/other/'), null);

	const t2 = 'bbbbbbbbbbbbbbbbbbbbbb';
	putInline(t2, {
		directory: '/stomp/dir1/',
		markup: '<p>two</p>',
		url: 'https://a.example/',
	});
	const got = await takeInline(t2, '/stomp/dir1/');
	assert.equal(got?.markup, '<p>two</p>');

	// take before put wakes up when registration arrives
	const t3 = 'cccccccccccccccccccccc';
	const waiter = takeInline(t3, '/stomp/dir2/');
	setTimeout(() => {
		putInline(t3, {
			directory: '/stomp/dir2/',
			markup: '<p>late</p>',
			url: 'https://b.example/',
		});
	}, 10);
	assert.equal((await waiter)?.markup, '<p>late</p>');
});

test('metaScan: collects real meta tags and skips comments, script, style, title, and textarea', async () => {
	const { collectMetaTags, metaAttr } = await loadBundle(
		`export * from './src/server/metaScan.ts';`,
	);

	const html = [
		'<!-- <meta name="commented" content="no"> -->',
		'<script>const s = "<meta name=\\"scripted\\" content=\\"no\\">";</script>',
		'<style>/* <meta name="styled" content="no"> */</style>',
		'<title><meta name="titled" content="no"></title>',
		'<textarea><meta name="texted" content="no"></textarea>',
		'<META name="real1" content="yes">',
		'<meta http-equiv="Accept-CH" content="DPR, Width" />',
	].join('\n');

	const tags = collectMetaTags(html);
	assert.equal(tags.length, 2);
	assert.equal(metaAttr(tags[0], 'name'), 'real1');
	assert.equal(metaAttr(tags[0], 'content'), 'yes');
	assert.equal(metaAttr(tags[1], 'http-equiv'), 'Accept-CH');
	assert.equal(metaAttr(tags[1], 'content'), 'DPR, Width');
});
