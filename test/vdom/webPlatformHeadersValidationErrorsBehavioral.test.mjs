import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualHeaders } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('VirtualHeaders rejects invalid header names and values matching native Headers TypeError', async () => {
	const { VirtualHeaders } = await loadWebPlatform();
	const vh = new VirtualHeaders();
	const nh = new Headers();

	for (const badName of ['X A', 'X:A', '', 'X\nA', 'X\u0100']) {
		assert.throws(() => nh.append(badName, 'ok'), TypeError);
		assert.throws(
			() => vh.append(badName, 'ok'),
			TypeError,
			`expected TypeError for header name ${JSON.stringify(badName)}`,
		);
	}

	for (const badValue of ['a\nb', 'a\rb', 'a\x00b', 'a\u0100b']) {
		assert.throws(() => nh.append('X-Test', badValue), TypeError);
		assert.throws(
			() => vh.append('X-Test', badValue),
			TypeError,
			`expected TypeError for header value ${JSON.stringify(badValue)}`,
		);
	}

	// Leading/trailing HTTP whitespace (SP, HTAB, CR, LF) is trimmed before validation.
	const trimmedVh = new VirtualHeaders([['X-A', '\t hello \r\n']]);
	const trimmedNh = new Headers([['X-A', '\t hello \r\n']]);
	assert.equal(trimmedVh.get('x-a'), trimmedNh.get('x-a'));
	assert.equal(trimmedVh.get('x-a'), 'hello');
});
