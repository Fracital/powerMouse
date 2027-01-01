import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadXmlShell() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { xmlShellEncoding } from './src/xmlShell.ts';`,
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

test('xmlShellEncoding upgrades legacy encoding to utf-8 for non-ASCII root tags and attribute names', async () => {
	const { xmlShellEncoding } = await loadXmlShell();

	assert.equal(xmlShellEncoding('<\u3042 a="1"/>', 'shift_jis'), 'utf-8');
	assert.equal(
		xmlShellEncoding('<r\u00e9 \u00e0="1"/>', 'iso-8859-1'),
		'utf-8',
	);
	assert.equal(
		xmlShellEncoding('<?xml version="1.0"?><!-- c --><\u3042/>', 'shift_jis'),
		'utf-8',
	);

	// Non-ASCII solely inside quoted attribute value keeps legacy encoding
	assert.equal(
		xmlShellEncoding('<root a="\u3042"/>', 'shift_jis'),
		'shift_jis',
	);
	assert.equal(xmlShellEncoding('<root/>', 'shift_jis'), 'shift_jis');
	assert.equal(xmlShellEncoding('<\u3042/>', 'utf-16le'), 'utf-16le');
});
