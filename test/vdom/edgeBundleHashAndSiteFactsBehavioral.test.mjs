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

const { fnv1a64UrlHash } = await loadModule('src/edgeBundleHash.ts');
const { readSiteFacts, siteFacts } = await loadModule('src/siteFacts.ts');

function refFnv1a64(str) {
	let h = 0xcbf29ce484222325n;
	const prime = 0x100000001b3n;
	const mask = 0xffffffffffffffffn;
	for (const byte of new TextEncoder().encode(str)) {
		h ^= BigInt(byte);
		h = (h * prime) & mask;
	}
	return h;
}

describe('src/edgeBundleHash fnv1a64UrlHash', () => {
	test('matches BigInt FNV-1a 64-bit reference across empty, ASCII, emoji, and lone surrogate', () => {
		for (const sample of [
			'',
			'https://example.com/a?b=1',
			'https://example.com/\u00e9/\u{1F30D}',
			'lone\ud800surrogate',
		]) {
			assert.equal(fnv1a64UrlHash(sample), refFnv1a64(sample));
		}
	});
});

describe('src/siteFacts siteFacts and readSiteFacts', () => {
	test('round-trips www.example.co.uk spans and rejects out-of-bounds spans', () => {
		const domains = new Map([
			['www.example.co.uk', 'example.co.uk'],
			['example.co.uk', 'example.co.uk'],
			['co.uk', null],
			['uk', null],
		]);
		const suffixes = new Map([
			['www.example.co.uk', 'co.uk'],
			['example.co.uk', 'co.uk'],
			['co.uk', 'co.uk'],
			['uk', 'uk'],
		]);
		const lookups = {
			getDomain: (h) => domains.get(h) ?? null,
			getPublicSuffix: (h) => suffixes.get(h) ?? null,
		};

		const facts = siteFacts('www.example.co.uk', lookups);
		assert.ok(facts);
		const read = readSiteFacts(facts);
		assert.deepEqual(read, [
			['www.example.co.uk', ['example.co.uk', 'co.uk']],
			['example.co.uk', ['example.co.uk', 'co.uk']],
			['co.uk', [null, 'co.uk']],
			['uk', [null, 'uk']],
		]);

		const bad = facts.slice();
		bad[2] = 999;
		assert.equal(readSiteFacts(bad), null);
		assert.equal(siteFacts('', lookups), null);
	});
});
