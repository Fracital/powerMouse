import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCrossOrigin(selfOrigin, opaqueRequests = false) {
	const built = await esbuild.build({
		entryPoints: ['src/urlShape.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const urlShapeSrc = built.outputFiles[0].text;
	const src = fs.readFileSync('src/inject/dom/modules/CanvasTaint.ts', 'utf8');
	const start = src.indexOf('const own = () =>');
	const end = src.indexOf('\n\t\t// a load of the page', start);
	assert.ok(start > 0 && end > start, 'could not slice crossOrigin block');
	const snippet = `
${urlShapeSrc.replace(/export\s*\{[^}]*\};?/, '')}
const opaqueCopies = new Set(['https://opaque.example/img.png']);
const blobLoads = new Map([['blob:https://page.example/1', 'https://cdn.example/a.png']]);
const unrouteURL = (_c, u) => u;
const client = { opaqueRequests: ${opaqueRequests}, url: { url: { origin: ${JSON.stringify(selfOrigin)} } } };
${src.slice(start, end)}
export { crossOrigin, fastCanonicalOrigin };
`;
	const transformed = await esbuild.transform(snippet, { loader: 'ts' });
	const b64 = Buffer.from(transformed.code).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('CanvasTaint crossOrigin matches URL.origin comparison across canonical and edge cases', async () => {
	const { crossOrigin, fastCanonicalOrigin } = await loadCrossOrigin(
		'https://app.example.com',
	);
	assert.equal(
		fastCanonicalOrigin('https://app.example.com/a.png'),
		'https://app.example.com',
	);
	assert.equal(fastCanonicalOrigin('http://127.0.0.1/a.png'), null);
	assert.equal(fastCanonicalOrigin('https://APP.EXAMPLE.COM/a.png'), null);

	const cases = [
		['', false],
		['data:image/png;base64,AA==', false],
		['https://opaque.example/img.png', true],
		['blob:https://app.example.com/local', false],
		['blob:https://page.example/1', true],
		['https://app.example.com/img.png', false],
		['https://app.example.com/a/b?x=1#h', false],
		['https://cdn.example.com/img.png', true],
		['http://app.example.com/img.png', true],
		['https://APP.EXAMPLE.COM/img.png', false],
		['https://app.example.com:443/img.png', false],
		['https://app.example.com:8443/img.png', true],
		['http://127.0.0.1:8080/img.png', true],
		['not-a-url', false],
	];

	for (const [url, expected] of cases) {
		assert.equal(crossOrigin(url), expected, `mismatch for ${url}`);
	}

	// Opaque document origin treats canonical http/https loads as cross-origin.
	const opaque = await loadCrossOrigin('https://app.example.com', true);
	assert.equal(opaque.crossOrigin('https://app.example.com/img.png'), true);
});
