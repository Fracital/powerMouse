import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSameOrigin(filePath) {
	const built = await esbuild.build({
		entryPoints: ['src/urlShape.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const urlShapeSrc = built.outputFiles[0].text.replace(
		/export\s*\{[^}]*\};?/,
		'',
	);
	const src = fs.readFileSync(filePath, 'utf8');
	const start = src.indexOf('const sameOrigin =');
	const fnStart = start !== -1 ? start : src.indexOf('function sameOrigin(');
	const endMarker = filePath.includes('calledFrames')
		? '\nconst TOLD_OPS'
		: '\n/** a submission';
	const end = src.indexOf(endMarker, fnStart);
	assert.ok(
		fnStart > 0 && end > fnStart,
		`could not slice sameOrigin from ${filePath}`,
	);
	const snippet = `
${urlShapeSrc}
const originOf = (url) => {
	try { return new URL(url, 'https://host.example/base/').origin; } catch { return ''; }
};
${src.slice(fnStart, end)}
export { sameOrigin, fastCanonicalOrigin };
`;
	const transformed = await esbuild.transform(snippet, { loader: 'ts' });
	const b64 = Buffer.from(transformed.code).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

const CASES = [
	['https://example.com/a', 'https://example.com/b', true],
	['https://example.com', 'https://example.com/', true],
	['https://example.com/a', 'https://example.com/a', true],
	['https://example.com/a?x=1', 'https://example.com#h', true],
	['http://example.com/a', 'https://example.com/a', false],
	['https://a.example.com/', 'https://b.example.com/', false],
	['https://example.com/', 'https://example.com:443/', true],
	['https://example.com/', 'https://example.com:8443/', false],
	['https://EXAMPLE.COM/a', 'https://example.com/b', true],
	['http://127.0.0.1:8080/a', 'http://127.0.0.1:8080/b', true],
	['http://0x7f.1/a', 'http://127.0.0.1/b', true],
	['http://999.999.999.999/a', 'http://999.999.999.999/b', false],
	['https://[::1]:8443/a', 'https://[::1]:8443/b', true],
	['https://xn--/a', 'https://xn--/b', false],
	['data:text/plain,a', 'data:text/plain,a', false],
	['about:blank', 'about:blank', false],
	['not-a-url', 'not-a-url', false],
];

test('calledFrames.sameOrigin matches URL origin comparison across canonical and edge cases', async () => {
	const { sameOrigin, fastCanonicalOrigin } = await loadSameOrigin(
		'src/inject/dom/calledFrames.ts',
	);
	assert.equal(
		fastCanonicalOrigin('https://example.com/path'),
		'https://example.com',
	);
	assert.equal(fastCanonicalOrigin('http://127.0.0.1/path'), null);
	assert.equal(fastCanonicalOrigin('https://EXAMPLE.COM/'), null);
	assert.equal(fastCanonicalOrigin('https://xn--/a'), null);
	for (const [a, b, expected] of CASES) {
		assert.equal(
			sameOrigin(a, b),
			expected,
			`calledFrames mismatch: ${a} vs ${b}`,
		);
	}
});

test('justCallStomp.sameOrigin matches URL origin comparison including relative URLs', async () => {
	const { sameOrigin } = await loadSameOrigin(
		'src/controller/justCallStomp.ts',
	);
	for (const [a, b, expected] of CASES.slice(0, -1)) {
		assert.equal(
			sameOrigin(a, b),
			expected,
			`justCallStomp mismatch: ${a} vs ${b}`,
		);
	}
	// Relative URLs resolve against base URL via fallback.
	assert.equal(sameOrigin('/rel', 'https://host.example/other'), true);
	assert.equal(sameOrigin('/rel', 'https://other.example/'), false);
});
