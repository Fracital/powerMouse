import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSniff() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { sniffDocument } from './src/server/sniff.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('sniffDocument switch dispatch matches every tag in Chrome sniff table case-insensitively', async () => {
	const { sniffDocument } = await loadSniff();
	const enc = new TextEncoder();
	const cases = [
		['<?xml version="1.0"?>', 'xml'],
		['  \t\r\n<?XML', 'xml'],
		['<!DOCTYPE html>', 'html'],
		['<!doctype HTMLx>', 'html'],
		['<!-- comment -->', 'html'],
		['<script>', 'html'],
		['<STYLE>', 'html'],
		['<html>', 'html'],
		['<HEAD>', 'html'],
		['<H1>', 'html'],
		['<iframe>', 'html'],
		['<div>', 'html'],
		['<font>', 'html'],
		['<table>', 'html'],
		['<title>', 'html'],
		['<a>', 'html'],
		['<b>', 'html'],
		['<body>', 'html'],
		['<br>', 'html'],
		['<p>', 'html'],
		['<ax>', 'html'],
		['<bx>', 'html'],
		['<px>', 'html'],
		['<nothtml>', null],
		['<', null],
		['', null],
		['plain text', null],
		['\u00a0<html>', null],
		['\x00<html>', null],
		[`${' '.repeat(512)}<html>`, null],
		[`${' '.repeat(506)}<html>`, 'html'],
	];

	for (const [input, expected] of cases) {
		assert.equal(
			sniffDocument(enc.encode(input)),
			expected,
			`mismatch for ${JSON.stringify(input)}`,
		);
	}
});
