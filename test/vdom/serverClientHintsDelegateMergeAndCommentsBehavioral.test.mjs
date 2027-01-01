import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadClientHints() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { parseDelegateCH, metaHints } from './src/server/clientHints.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('parseDelegateCH merges origins when a hint appears multiple times', async () => {
	const { parseDelegateCH } = await loadClientHints();

	const map = parseDelegateCH(
		'sec-ch-ua https://a.example; sec-ch-ua https://b.example ftp://drop.example; sec-ch-ua-model https://c.example',
	);
	assert.deepEqual(map.get('sec-ch-ua'), [
		'https://a.example',
		'https://b.example',
	]);
	assert.deepEqual(map.get('sec-ch-ua-model'), ['https://c.example']);
});

test('metaHints ignores HTML comments containing </head> or commented-out meta tags', async () => {
	const { metaHints } = await loadClientHints();

	const markup = [
		'<html><head>',
		'<!-- </head> -->',
		'<!-- <meta http-equiv="Accept-CH" content="Sec-CH-UA-Arch"> -->',
		'<meta http-equiv="Accept-CH" content="Sec-CH-UA-Model">',
		'<meta http-equiv="Delegate-CH" content="sec-ch-ua https://a.example; sec-ch-ua https://b.example">',
		'</head><body></body></html>',
	].join('');

	const res = metaHints(markup);
	assert.deepEqual(res.accept, ['sec-ch-ua-model']);
	assert.deepEqual(res.delegate.get('sec-ch-ua'), [
		'https://a.example',
		'https://b.example',
	]);
});
