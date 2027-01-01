import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadClientHints() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					parseDelegateCH,
					metaHints,
				} from './src/server/clientHints.ts';
			`,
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

test('metaHints merges duplicate delegate-ch hints and deduplicates accept-ch hints', async () => {
	const { metaHints } = await loadClientHints();

	const markup = [
		'<!doctype html><html><head>',
		'<meta http-equiv="Accept-CH" content="Sec-CH-UA-Platform-Version, Sec-CH-UA-Arch">',
		'<meta http-equiv="accept-ch" content="sec-ch-ua-arch, sec-ch-ua-model">',
		'<meta http-equiv="delegate-ch" content="sec-ch-ua-arch https://a.example; sec-ch-ua-model https://m.example">',
		'<meta http-equiv="Delegate-CH" content="Sec-CH-UA-Arch https://b.example https://c.example">',
		'</head><body></body></html>',
	].join('');

	const result = metaHints(markup);
	assert.deepEqual(result.accept, [
		'sec-ch-ua-platform-version',
		'sec-ch-ua-arch',
		'sec-ch-ua-model',
	]);
	assert.deepEqual(result.delegate.get('sec-ch-ua-arch'), [
		'https://a.example',
		'https://b.example',
		'https://c.example',
	]);
	assert.deepEqual(result.delegate.get('sec-ch-ua-model'), [
		'https://m.example',
	]);
});

test('parseDelegateCH drops unknown hints and non-http(s) origins', async () => {
	const { parseDelegateCH } = await loadClientHints();

	const parsed = parseDelegateCH(
		'sec-ch-ua-arch https://a.example/path ftp://bad.example not-a-url; ' +
			'unknown-hint https://x.example; ' +
			'sec-ch-ua-model http://b.example:8080/sub',
	);

	assert.equal(parsed.has('unknown-hint'), false);
	assert.deepEqual(parsed.get('sec-ch-ua-arch'), ['https://a.example']);
	assert.deepEqual(parsed.get('sec-ch-ua-model'), ['http://b.example:8080']);
});
