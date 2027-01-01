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
			contents: `export { metaHints } from './src/server/clientHints.ts';`,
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
	const mod = await import(url);
	return mod.metaHints;
}

test('metaHints fast-exits on empty and fragment markup without client hint tags', async () => {
	const metaHints = await loadClientHints();

	const empty = metaHints('');
	assert.deepEqual(empty.accept, []);
	assert.equal(empty.delegate.size, 0);

	const fragment = '<div>' + 'x'.repeat(64 * 1024) + '</div>';
	const res = metaHints(fragment);
	assert.deepEqual(res.accept, []);
	assert.equal(res.delegate.size, 0);
	assert.notEqual(res.accept, empty.accept);
	assert.notEqual(res.delegate, empty.delegate);
});

test('metaHints parses and merges multiple accept-ch and delegate-ch tags across quote styles', async () => {
	const metaHints = await loadClientHints();

	const markup = [
		'<meta http-equiv="refresh" content="5">',
		'<meta http-equiv="accept-ch">',
		'<meta http-equiv="Accept-CH" content="Sec-CH-UA-Full-Version, Sec-CH-UA-Arch">',
		"<meta http-equiv='accept-ch' content='sec-ch-ua-arch, sec-ch-ua-model'>",
		'<meta http-equiv=delegate-ch content="sec-ch-ua-full-version https://a.example">',
		'<meta http-equiv="delegate-ch" content="sec-ch-ua-full-version https://b.example">',
	].join('');

	const res = metaHints(markup);
	assert.deepEqual(res.accept, [
		'sec-ch-ua-full-version',
		'sec-ch-ua-arch',
		'sec-ch-ua-model',
	]);
	assert.deepEqual(res.delegate.get('sec-ch-ua-full-version'), [
		'https://a.example',
		'https://b.example',
	]);
});
