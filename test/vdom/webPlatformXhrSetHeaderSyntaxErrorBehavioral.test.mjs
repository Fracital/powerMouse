import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualXMLHttpRequest } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('VirtualXMLHttpRequest.setRequestHeader throws SyntaxError on invalid name/value and TypeError on non-ISO-8859-1', async () => {
	const { VirtualXMLHttpRequest } = await loadWebPlatform();
	const xhr = new VirtualXMLHttpRequest();
	xhr.open('GET', 'https://example.test/x');

	// Invalid header names -> SyntaxError (code 12).
	for (const badName of ['bad name', '', 'a:b', 'X-Foo\r']) {
		assert.throws(
			() => xhr.setRequestHeader(badName, 'ok'),
			(err) => err.name === 'SyntaxError' && err.code === 12,
			JSON.stringify(badName),
		);
	}

	// Invalid header values (NUL/CR/LF) -> SyntaxError (code 12).
	for (const badVal of ['1\r\n2', '1\x002', 'a\nb', 'a\rb']) {
		assert.throws(
			() => xhr.setRequestHeader('X-Test', badVal),
			(err) => err.name === 'SyntaxError' && err.code === 12,
			JSON.stringify(badVal),
		);
	}

	// Non-ISO-8859-1 code points -> TypeError.
	assert.throws(() => xhr.setRequestHeader('X-Test', '1\u01002'), TypeError);

	// Valid header still succeeds.
	assert.doesNotThrow(() => xhr.setRequestHeader('X-Valid', 'value'));
});
