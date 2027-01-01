import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMetaScan() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { collectMetaTags, metaAttr } from './src/server/metaScan.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('collectMetaTags skips comments, quoted values, and script/style raw text case-insensitively', async () => {
	const { collectMetaTags, metaAttr } = await loadMetaScan();

	const html = [
		'<!DOCTYPE html><html><head>',
		'<!-- <meta charset="latin1"> -->',
		'<SCRIPT type="text/javascript">const s = "<meta charset=fake>"; const e = "</scriptX>";</Script>',
		'<STYLE>/* <meta name="fake" content="1"> */</StYlE >',
		'<META charset="utf-8">',
		'<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; a>b">',
		"<meta name='viewport' content=width=device-width>",
		'</head></html>',
	].join('\n');

	const tags = collectMetaTags(html);
	assert.equal(tags.length, 3);
	assert.equal(metaAttr(tags[0], 'charset'), 'utf-8');
	assert.equal(metaAttr(tags[1], 'http-equiv'), 'Content-Security-Policy');
	assert.equal(metaAttr(tags[1], 'content'), "default-src 'self'; a>b");
	assert.equal(metaAttr(tags[2], 'name'), 'viewport');
	assert.equal(metaAttr(tags[2], 'content'), 'width=device-width');
	assert.equal(metaAttr(tags[2], 'missing'), null);
});

test('collectMetaTags handles unclosed script/style and unclosed comments safely', async () => {
	const { collectMetaTags } = await loadMetaScan();
	assert.deepEqual(
		collectMetaTags('<meta charset="utf-8"><script><meta name="no">'),
		['<meta charset="utf-8">'],
	);
	assert.deepEqual(
		collectMetaTags('<meta charset="utf-8"><!-- <meta name="no">'),
		['<meta charset="utf-8">'],
	);
	assert.deepEqual(collectMetaTags(''), []);
});
