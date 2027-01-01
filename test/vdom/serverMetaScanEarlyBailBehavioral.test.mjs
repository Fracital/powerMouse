import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadMetaScan() {
	const result = await esbuild.build({
		entryPoints: ['src/server/metaScan.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { collectMetaTags, metaAttr } = await loadMetaScan();

describe('server/metaScan collectMetaTags early bail and comment guard', () => {
	test('returns [] for empty, nometa, and custom-element <metadata> markup', () => {
		assert.deepEqual(collectMetaTags(''), []);
		assert.deepEqual(
			collectMetaTags(
				'<!doctype html><html><head><title>Hi</title></head><body><div>text</div></body></html>',
			),
			[],
		);
		assert.deepEqual(
			collectMetaTags('<metadata attr="1">not a meta</metadata>'),
			[],
		);
	});

	test('keeps skipping comments, script, style, title, and textarea when a real or fake <meta> exists', () => {
		const html = [
			'<!doctype html><html><head>',
			'<!-- <meta name="commented" content="no"> -->',
			'<title><meta name="titled" content="no"></title>',
			'<script>const s = "<meta name=scripted content=no>";</script>',
			'<style>/* <meta name="styled" content="no"> */</style>',
			'<textarea><meta name="ta" content="no"></textarea>',
			'<META charset="utf-8">',
			'<meta name="viewport" content="width=device-width"/>',
			'</head></html>',
		].join('');
		const tags = collectMetaTags(html);
		assert.equal(tags.length, 2);
		assert.equal(metaAttr(tags[0], 'charset'), 'utf-8');
		assert.equal(metaAttr(tags[1], 'name'), 'viewport');
	});
});
