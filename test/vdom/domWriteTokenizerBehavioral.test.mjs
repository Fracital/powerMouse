import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleWriteTokenizer() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/writeTokenizer.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('completeLength returns full length for complete markup, comments, doctype, and CDATA', async () => {
	const { completeLength } = await bundleWriteTokenizer();
	const cases = [
		'',
		'hello world',
		'1 < 2 && 3 > 2',
		'<div id="a" class=\'b\' data=c/><span>ok</span>',
		'<!DOCTYPE html><p>hi</p>',
		'<!-->text',
		'<!--->text',
		'<!-- comment --!>done',
		'<![CDATA[<not a tag>]]>after',
		'<?xml version="1.0"?>ok',
	];
	for (const text of cases) {
		assert.equal(completeLength(text), text.length, JSON.stringify(text));
	}
});

test('completeLength holds back incomplete tags, attributes, declarations, comments, and CDATA', async () => {
	const { completeLength } = await bundleWriteTokenizer();
	const cases = [
		['ok<scr', 2],
		['hi<div id="unclosed', 2],
		["a<span x='1", 1],
		['pre<!', 3],
		['pre<!-', 3],
		['pre<!doc', 3],
		['pre<![cda', 3],
		['pre<!-- open comment', 3],
		['pre<![CDATA[open', 3],
		['pre<?pi', 3],
	];
	for (const [text, expected] of cases) {
		assert.equal(completeLength(text), expected, JSON.stringify(text));
	}
});

test('completeLength handles raw text tags, plaintext, and script escape states', async () => {
	const { completeLength } = await bundleWriteTokenizer();

	const okScript = 'a<script>const x = "</scriptx";</script>b';
	assert.equal(completeLength(okScript), okScript.length);

	const okStyle = '<style>.a { content: "<b>"; }</style>';
	assert.equal(completeLength(okStyle), okStyle.length);

	const openTextarea = 'hi<textarea>draft';
	assert.equal(completeLength(openTextarea), 2);

	const plaintext = 'hi<plaintext>never closes';
	assert.equal(completeLength(plaintext), 2);

	// Double-escaped <script> inside HTML comment inside <script>
	const doubleEscComplete = '<script><!-- <script></script> --></script>end';
	assert.equal(completeLength(doubleEscComplete), doubleEscComplete.length);

	const doubleEscOpen = 'x<script><!-- <script></script>';
	assert.equal(completeLength(doubleEscOpen), 1);
});
