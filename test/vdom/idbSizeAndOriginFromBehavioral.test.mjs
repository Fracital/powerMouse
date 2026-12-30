import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('idbSize snappySize compresses repetitive bytes and recordSize measures primitives, cycles, and large values', async () => {
	const { snappySize, recordSize } = await load('src/inject/idbSize.ts');
	const tagOf = Object.prototype.toString;

	const short = new Uint8Array([1, 2, 3, 4, 5]);
	assert.equal(snappySize({ length: short.length, at: (i) => short[i] }), 7);

	const zeros = new Uint8Array(65536);
	const zeroPacked = snappySize({ length: zeros.length, at: (i) => zeros[i] });
	assert.ok(zeroPacked < 4000, `expected high compression, got ${zeroPacked}`);

	let seed = 0x12345678;
	const rand = new Uint8Array(8192);
	for (let i = 0; i < rand.length; i++) {
		seed = Math.imul(seed, 1664525) + 1013904223;
		rand[i] = (seed >>> 24) & 255;
	}
	const randPacked = snappySize({ length: rand.length, at: (i) => rand[i] });
	assert.ok(randPacked >= rand.length * 0.9);

	const smallRec = recordSize('k', { a: 1, b: 'hi', c: true, d: null }, tagOf);
	const bigZeros = 'a'.repeat(80 * 1024);
	const bigRec = recordSize('k', bigZeros, tagOf);
	assert.ok(smallRec > 200);
	assert.ok(bigRec < 10000, `expected compressed record, got ${bigRec}`);

	const cyclic = { x: 1 };
	cyclic.self = cyclic;
	assert.ok(recordSize('c', cyclic, tagOf) > smallRec - 50);

	const mapRec = recordSize(
		'm',
		new Map([['a', new Set([1, 2, new Uint8Array(10)])]]),
		tagOf,
	);
	assert.ok(mapRec > 200);
});

test('originFrom handles self global, opaque caching, and fallback to native Origin.from', async () => {
	const { originFrom } = await load('src/inject/originFrom.ts');
	function FakeOrigin(v) {
		this.value = v;
	}
	FakeOrigin.from = (v) => {
		if (v === null) throw new TypeError('cannot extract origin');
		return { origin: String(v) };
	};
	const globalObj = {};
	const client = {
		global: globalObj,
		origin: 'https://site.test',
		url: { url: new URL('https://site.test/page') },
		names: { client: '$P$s' },
	};
	globalObj.$P$s = client;

	const hook = originFrom(client, FakeOrigin.from, FakeOrigin);
	assert.deepEqual(hook(FakeOrigin.from, FakeOrigin, [globalObj]), {
		origin: 'https://site.test',
	});
	assert.deepEqual(hook(FakeOrigin.from, FakeOrigin, ['https://other.test']), {
		origin: 'https://other.test',
	});

	const opaqueClient = { ...client, origin: 'null', global: {} };
	const opaqueHook = originFrom(opaqueClient, FakeOrigin.from, FakeOrigin);
	const o1 = opaqueHook(FakeOrigin.from, FakeOrigin, [opaqueClient.global]);
	const o2 = opaqueHook(FakeOrigin.from, FakeOrigin, [opaqueClient.global]);
	assert.ok(o1 instanceof FakeOrigin);
	assert.equal(o1, o2);
});
