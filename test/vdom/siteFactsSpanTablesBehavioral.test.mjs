import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/siteFacts.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { siteFacts, readSiteFacts } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#site-facts-w789`
);

const mockLookups = {
	getDomain(host) {
		if (host === 'www.example.co.uk' || host === 'example.co.uk') {
			return 'example.co.uk';
		}
		return null;
	},
	getPublicSuffix(host) {
		if (host.endsWith('co.uk')) return 'co.uk';
		if (host === 'uk') return 'uk';
		return null;
	},
};

test('siteFacts and readSiteFacts encode and decode domain/public-suffix span tables', () => {
	assert.equal(siteFacts('', mockLookups), null);
	assert.equal(
		siteFacts('example.com', {
			getDomain: () => 'unrelated.org',
			getPublicSuffix: () => 'com',
		}),
		null,
	);

	const encoded = siteFacts('www.example.co.uk', mockLookups);
	assert.ok(encoded);
	assert.equal(encoded[0], 'www.example.co.uk');

	const decoded = readSiteFacts(encoded);
	assert.deepEqual(decoded, [
		['www.example.co.uk', ['example.co.uk', 'co.uk']],
		['example.co.uk', ['example.co.uk', 'co.uk']],
		['co.uk', [null, 'co.uk']],
		['uk', [null, 'uk']],
	]);
});

test('readSiteFacts rejects malformed tables and caps deep hostnames at 12 names', () => {
	assert.equal(readSiteFacts(null), null);
	assert.equal(readSiteFacts(['']), null);
	assert.equal(readSiteFacts(['example.com', 0, 1]), null);
	assert.equal(readSiteFacts(['a.uk', 99, 100, -1, -1, -1, -1, -1, -1]), null);
	assert.equal(readSiteFacts(['a.uk', 0, 2, -1, -1, 0, 1, -1, -1]), null);

	const deepHost = Array.from({ length: 16 }, (_, i) => `l${i}`).join('.');
	const deepLookups = {
		getDomain: () => null,
		getPublicSuffix: (h) => h.slice(h.lastIndexOf('.') + 1),
	};
	const deepFacts = siteFacts(deepHost, deepLookups);
	assert.ok(deepFacts);
	const deepDecoded = readSiteFacts(deepFacts);
	assert.ok(deepDecoded);
	assert.equal(deepDecoded.length, 12);
	assert.equal(deepDecoded[0][0], deepHost);
	assert.equal(deepDecoded[11][0], 'l15');
});
