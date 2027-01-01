import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFilterHeaders() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { filterResponseHeaders } from './src/server/filterHeaders.ts';
				export { default as StompURL } from './src/StompURL.ts';
				export { XORCodec } from './src/Codecs.ts';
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

test('filterResponseHeaders charsetOf fast path preserves charset across duplicate Content-Type headers', async () => {
	const { filterResponseHeaders, StompURL, XORCodec } =
		await loadFilterHeaders();
	const codec = new XORCodec('0123456789abcdef');
	const url = new StompURL('https://example.com/app.js', codec, '/stomp/k/');
	const route = (r) => `/stomp/k/binary/${r.url.href}`;

	const cases = [
		[
			'text/javascript; charset=utf-8, text/javascript',
			'text/javascript;charset=utf-8',
		],
		[
			'application/javascript; charset=utf-8, text/javascript',
			'text/javascript',
		],
		[
			'text/javascript; charset="UTF-8", text/javascript',
			'text/javascript;charset="UTF-8"',
		],
		[
			'text/javascript; foo=bar; CHARSET = iso-8859-1, text/javascript',
			'text/javascript;charset=iso-8859-1',
		],
		['text/javascript; boundary=abc, text/javascript', 'text/javascript'],
		[
			'text/javascript;\u00a0charset=latin1, text/javascript',
			'text/javascript;charset=latin1',
		],
		['text/javascript; charset=, text/javascript', 'text/javascript;charset='],
	];

	for (const [input, expected] of cases) {
		const res = filterResponseHeaders(
			new Headers({ 'content-type': input }),
			200,
			url,
			route,
		);
		assert.equal(
			res.get('content-type'),
			expected,
			`mismatch for ${JSON.stringify(input)}`,
		);
	}
});
