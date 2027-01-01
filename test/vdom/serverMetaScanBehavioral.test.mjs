import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { collectMetaTags, metaAttr } = await loadModule(
	'src/server/metaScan.ts',
);

describe('src/server/metaScan collectMetaTags', () => {
	test('skips comments and raw text elements while finding real meta tags', () => {
		const html = [
			'<!-- <meta name="in-comment" content="1"> -->',
			'<script>const s = "</scriptx><meta name=in-script>";</script>',
			'<STYLE>.a::before { content: "<meta name=in-style>"; }</STYLE>',
			'<title><meta name="in-title"></title>',
			'<textarea><meta name="in-textarea"></textarea>',
			'<meta charset="utf-8">',
			'<META HTTP-EQUIV="Content-Security-Policy" content="default-src \'self\'; >">',
			'<meta name="viewport" content="width=device-width" />',
		].join('\n');

		assert.deepEqual(collectMetaTags(html), [
			'<meta charset="utf-8">',
			'<META HTTP-EQUIV="Content-Security-Policy" content="default-src \'self\'; >">',
			'<meta name="viewport" content="width=device-width" />',
		]);
	});

	test('returns empty array for empty input or unclosed comments and tags', () => {
		assert.deepEqual(collectMetaTags(''), []);
		assert.deepEqual(collectMetaTags('<div>no meta here</div>'), []);
		assert.deepEqual(collectMetaTags('<!-- <meta name="unclosed">'), []);
		assert.deepEqual(collectMetaTags('<meta name="unclosed"'), []);
	});
});

describe('src/server/metaScan metaAttr', () => {
	test('parses quoted, unquoted, and boolean attributes without matching nested text', () => {
		const tag =
			'<META data-fake=\'content="wrong"\' HTTP-EQUIV="refresh" content=0;url=/next disabled />';
		assert.equal(metaAttr(tag, 'http-equiv'), 'refresh');
		assert.equal(metaAttr(tag, 'content'), '0;url=/next');
		assert.equal(metaAttr(tag, 'disabled'), '');
		assert.equal(metaAttr(tag, 'charset'), null);
		assert.equal(metaAttr(tag, 'data-fake'), 'content="wrong"');
	});
});
