import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/headers.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const {
	capitalizeHeader,
	capitalizeHeaders,
	isStandardHeader,
	rewriteLinkHeader,
} = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#headers-w767`
);

test('capitalizeHeader, capitalizeHeaders, and isStandardHeader map canonical names', () => {
	assert.equal(capitalizeHeader('content-type'), 'Content-Type');
	assert.equal(capitalizeHeader('accept-ch'), 'Accept-CH');
	assert.equal(capitalizeHeader('etag'), 'ETag');
	assert.equal(capitalizeHeader('x-custom-foo'), 'x-custom-foo');
	assert.equal(isStandardHeader('Content-Security-Policy'), true);
	assert.equal(isStandardHeader('x-custom-foo'), false);

	const h = new Headers([
		['content-type', 'text/html'],
		['x-custom-foo', 'bar'],
	]);
	assert.deepEqual(capitalizeHeaders(h), [
		['Content-Type', 'text/html'],
		['x-custom-foo', 'bar'],
	]);
});

test('rewriteLinkHeader handles multiple entries, commas in targets, quoted params, integrity stripping, and empty input', () => {
	const seen = [];
	const route = (target, params, raw) => {
		seen.push({ target, params, raw });
		return {
			href: `/p/${target}`,
			rewritten: params.as === 'style',
		};
	};

	assert.equal(rewriteLinkHeader('', route), '');
	assert.equal(rewriteLinkHeader('not-a-link', route), 'not-a-link');

	const input =
		'<https://cdn.example/a,b.css>; rel=preload; as=Style; integrity="sha256-AbC=", ' +
		'<https://cdn.example/font.woff2>; rel="preload"; as=font; integrity="sha256-XyZ=", ' +
		'<https://cdn.example/next>; rel=next; title="one, two; three"';

	const out = rewriteLinkHeader(input, route);
	assert.equal(
		out,
		'</p/https://cdn.example/a,b.css>; rel=preload; as=Style,' +
			'</p/https://cdn.example/font.woff2>; rel="preload"; as=font; integrity="sha256-XyZ=",' +
			'</p/https://cdn.example/next>; rel=next; title="one, two; three"',
	);

	assert.equal(seen.length, 3);
	assert.equal(seen[0].target, 'https://cdn.example/a,b.css');
	assert.equal(seen[0].params.as, 'style');
	assert.equal(seen[0].raw.integrity, 'sha256-AbC=');
	assert.equal(seen[0].params.integrity, 'sha256-abc=');
	assert.equal(seen[1].target, 'https://cdn.example/font.woff2');
	assert.equal(seen[1].params.rel, 'preload');
	assert.equal(seen[2].target, 'https://cdn.example/next');

	const throwing = rewriteLinkHeader(
		'<https://bad.example/x>; rel=preload',
		() => {
			throw new Error('boom');
		},
	);
	assert.equal(throwing, '<https://bad.example/x>; rel=preload');
});
