import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					bucketKey,
					domainHash,
					suffixHashes,
					hostSuffixes,
				} from './src/extensions/dnr/domains.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

test('bucketKey strips leading and trailing dots without allocating when clean', () => {
	assert.equal(mod.bucketKey('example.com'), 'example.com');
	assert.equal(mod.bucketKey('..sub.example.com..'), 'sub.example.com');
	assert.equal(mod.bucketKey('...'), '');
	assert.equal(mod.bucketKey(''), '');
});

test('suffixHashes matches domainHash of every hostSuffixes entry and respects buffer capacity', () => {
	for (const host of [
		'',
		'localhost',
		'a.b.c.example.com',
		'sub.example.com...',
		'a.b.c.d.e.f.g',
	]) {
		const suffixes = mod.hostSuffixes(host, []);
		const expected = suffixes.map((s) => mod.domainHash(s)).reverse();
		const buf = new Int32Array(16);
		const count = mod.suffixHashes(host, buf);
		assert.equal(count, suffixes.length, `count mismatch for ${host}`);
		assert.deepEqual(
			Array.from(buf.slice(0, count)),
			expected,
			`hash mismatch for ${host}`,
		);
	}

	// Capacity truncation keeps the shortest (rightmost) suffixes first
	const tiny = new Int32Array(2);
	const count = mod.suffixHashes('a.b.c.example.com', tiny);
	assert.equal(count, 2);
	assert.deepEqual(Array.from(tiny), [
		mod.domainHash('com'),
		mod.domainHash('example.com'),
	]);
});
