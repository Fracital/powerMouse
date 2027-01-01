import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadMetaScan() {
	const entry = path.join(ROOT, 'src/server/metaScan.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { collectMetaTags, metaAttr } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/server/metaScan.ts collectMetaTags handles abrupt empty comments and --!> close (E2644)', async () => {
	const { collectMetaTags, metaAttr } = await loadMetaScan();

	const c1 = collectMetaTags(
		'<!--><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><!-->',
	);
	assert.equal(c1.length, 1);
	assert.equal(metaAttr(c1[0], 'content'), "default-src 'none'");

	const c2 = collectMetaTags(
		'<!---><meta name="referrer" content="no-referrer">',
	);
	assert.equal(c2.length, 1);
	assert.equal(metaAttr(c2[0], 'content'), 'no-referrer');

	const c3 = collectMetaTags(
		'<!--x--!><meta http-equiv="refresh" content="0">',
	);
	assert.equal(c3.length, 1);
	assert.equal(metaAttr(c3[0], 'content'), '0');

	// --!> appearing earlier than --> closes the comment first
	const c4 = collectMetaTags(
		'<!-- a --!><meta name="first" content="1"><!-- b -->',
	);
	assert.equal(c4.length, 1);
	assert.equal(metaAttr(c4[0], 'name'), 'first');

	// Normal comment still hides meta tags inside it
	const c5 = collectMetaTags(
		'<!-- <meta name="hidden" content="1"> --><meta name="shown" content="2">',
	);
	assert.equal(c5.length, 1);
	assert.equal(metaAttr(c5[0], 'name'), 'shown');
});
