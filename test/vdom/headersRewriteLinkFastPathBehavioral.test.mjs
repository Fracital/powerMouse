import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHeaders() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { rewriteLinkHeader } from './src/headers.ts';`,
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

test('rewriteLinkHeader scan fast path handles multi-entry, internal commas, integrity stripping, and invalid entries', async () => {
	const { rewriteLinkHeader } = await loadHeaders();

	const header =
		'<https://cdn.example.com/a,b.css>; rel=preload; as=style; crossorigin, ' +
		'<https://cdn.example.com/app.js>; rel=preload; as=script; integrity="sha256-AbCd", ' +
		'<https://cdn.example.com/raw.png>; rel=preload; as=image; integrity="sha256-Keep", ' +
		'\u00a0<https://cdn.example.com/ws.woff2>; rel=preload; as=font, ' +
		'malformed-entry';

	const seen = [];
	const out = rewriteLinkHeader(header, (target, params, raw) => {
		seen.push({ target, as: params.as, integrity: raw.integrity });
		if (params.as === 'image')
			return { href: `/raw/${target}`, rewritten: false };
		return { href: `/p/${target}`, rewritten: true };
	});

	assert.deepEqual(seen, [
		{
			target: 'https://cdn.example.com/a,b.css',
			as: 'style',
			integrity: undefined,
		},
		{
			target: 'https://cdn.example.com/app.js',
			as: 'script',
			integrity: 'sha256-AbCd',
		},
		{
			target: 'https://cdn.example.com/raw.png',
			as: 'image',
			integrity: 'sha256-Keep',
		},
		{
			target: 'https://cdn.example.com/ws.woff2',
			as: 'font, malformed-entry',
			integrity: undefined,
		},
	]);
	assert.equal(
		out,
		'</p/https://cdn.example.com/a,b.css>; rel=preload; as=style; crossorigin,' +
			'</p/https://cdn.example.com/app.js>; rel=preload; as=script,' +
			'</raw/https://cdn.example.com/raw.png>; rel=preload; as=image; integrity="sha256-Keep",' +
			'</p/https://cdn.example.com/ws.woff2>; rel=preload; as=font, malformed-entry',
	);
});
