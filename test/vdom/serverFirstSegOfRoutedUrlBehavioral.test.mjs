import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFirstSegmentOfRouted() {
	const src = fs.readFileSync('src/server/rewrites.ts', 'utf8');
	const start = src.indexOf('function firstSegment(');
	const end = src.indexOf('\nfunction coerceSyntheticMime(', start);
	assert.ok(start > 0 && end > start, 'could not slice firstSegmentOfRouted');
	const code = `${src.slice(start, end)}\nexport { firstSegment, firstSegmentOfRouted };`;
	const transformed = await esbuild.transform(code, { loader: 'ts' });
	const b64 = Buffer.from(transformed.code).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('firstSegmentOfRouted matches new URL(routed).pathname + firstSegment across canonical and edge cases', async () => {
	const { firstSegment, firstSegmentOfRouted } =
		await loadFirstSegmentOfRouted();
	const dir = '/stomp/abc123/';

	const cases = [
		'https://proxy.example/stomp/abc123/js:generic/https://cdn.example/app.js',
		'https://proxy.example/stomp/abc123/html/https://site.example/',
		'https://proxy.example/stomp/abc123/sw:v1?x=1#h',
		'https://proxy.example/stomp/abc123/binary;m=1234/https://img.example/a.png',
		'https://proxy.example/stomp/abc123/',
		'https://proxy.example/stomp/other/html/x',
		'https://proxy.example/stomp/abc123/../other/html/x',
		'https://proxy.example/stomp/abc123/%68tml/x',
		'https://proxy.example/stomp/abc123/html\\x',
		'https://proxy.example/stomp/abc123/a?b=1/c',
		'not-a-url',
	];

	for (const routed of cases) {
		let expected = null;
		try {
			const pathname = new URL(routed).pathname;
			if (pathname.startsWith(dir))
				expected = firstSegment(pathname, dir.length);
		} catch {
			expected = null;
		}
		assert.equal(
			firstSegmentOfRouted(routed, dir),
			expected,
			`mismatch for ${routed}`,
		);
	}
});
