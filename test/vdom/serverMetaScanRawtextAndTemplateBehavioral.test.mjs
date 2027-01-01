import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadMetaScan() {
	const result = await esbuild.build({
		entryPoints: ['src/server/metaScan.ts'],
		bundle: true,
		format: 'esm',
		write: false,
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].text).toString('base64');
	return await import(url);
}

test('collectMetaTags skips rawtext iframe/noembed/noframes/xmp and collects meta after close', async () => {
	const { collectMetaTags } = await loadMetaScan();
	const html = [
		'<meta name="before">',
		'<iframe src="a"><meta name="in-iframe"></iframe>',
		'<IFRAME><meta name="in-upper-iframe"></IFRAME >',
		'<noembed><meta name="in-noembed"></noembed>',
		'<noframes><meta name="in-noframes"></noframes>',
		'<xmp><meta name="in-xmp"></xmp>',
		'<meta name="after">',
	].join('');
	assert.deepEqual(collectMetaTags(html), [
		'<meta name="before">',
		'<meta name="after">',
	]);
});

test('collectMetaTags handles plaintext as consuming until EOF', async () => {
	const { collectMetaTags } = await loadMetaScan();
	const html =
		'<meta name="before"><plaintext><meta name="in-plaintext"></plaintext><meta name="still-plaintext">';
	assert.deepEqual(collectMetaTags(html), ['<meta name="before">']);
});

test('collectMetaTags skips inert template subtrees including nested templates and rawtext inside', async () => {
	const { collectMetaTags } = await loadMetaScan();
	const html = [
		'<meta name="before">',
		'<template><meta name="in-tpl">',
		'<template><meta name="in-nested"></template>',
		'<script>"</template>"</script>',
		'<!-- </template> -->',
		'<meta name="still-in-tpl">',
		'</template>',
		'<meta name="after">',
	].join('');
	assert.deepEqual(collectMetaTags(html), [
		'<meta name="before">',
		'<meta name="after">',
	]);
});

test('collectMetaTags keeps script self-close syntax non-self-closing', async () => {
	const { collectMetaTags } = await loadMetaScan();
	const html =
		'<script/><meta name="inside-script"></script><meta name="after-script">';
	assert.deepEqual(collectMetaTags(html), ['<meta name="after-script">']);
});
