import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { badPort } = await loadModule('src/server/badPorts.ts');
const { blinkHeaderHash, blinkHeaderMapOrder } = await loadModule(
	'src/server/blinkHeaderMap.ts',
);

describe('src/server/badPorts', () => {
	test('blocks restricted Fetch spec ports and allows default and normal web ports', () => {
		assert.equal(badPort(new URL('http://example.com:22/')), true);
		assert.equal(badPort(new URL('https://example.com:25/')), true);
		assert.equal(badPort(new URL('http://example.com:6667/')), true);
		assert.equal(badPort(new URL('http://example.com:10080/')), true);
		assert.equal(badPort(new URL('http://example.com/')), false);
		assert.equal(badPort(new URL('https://example.com/')), false);
		assert.equal(badPort(new URL('https://example.com:8443/')), false);
		assert.equal(badPort(new URL('http://example.com:8080/')), false);
	});
});

describe('src/server/blinkHeaderMap', () => {
	test('hashes header names case-insensitively within 24 bits and returns deterministic table order', () => {
		const hLower = blinkHeaderHash('user-agent');
		const hUpper = blinkHeaderHash('User-Agent');
		assert.equal(hLower, hUpper);
		assert.ok(hLower > 0 && hLower <= 0xffffff);

		const hSmall = blinkHeaderHash('a');
		assert.equal(hSmall, blinkHeaderHash('A'));
		assert.ok(hSmall > 0 && hSmall <= 0xffffff);

		// Long header name (>48 UTF-16 bytes) exercises rapidhash multi-lane loop
		const longName = 'x-very-long-custom-request-header-name-for-hashing';
		const hLong = blinkHeaderHash(longName);
		assert.ok(hLong > 0 && hLong <= 0xffffff);

		assert.deepEqual(blinkHeaderMapOrder(['accept']), ['accept']);
		const names = [
			'sec-ch-ua',
			'sec-ch-ua-mobile',
			'user-agent',
			'sec-ch-ua-platform',
			'accept',
			'accept-language',
		];
		const orderedA = blinkHeaderMapOrder(names);
		const orderedB = blinkHeaderMapOrder([...names]);
		assert.deepEqual(orderedA, orderedB);
		assert.equal(orderedA.length, names.length);
		assert.deepEqual([...orderedA].sort(), [...names].sort());
	});
});
