import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadCreateFallbackCrypto() {
	const target = resolve('src/vdom/WorkerDomBridge.ts');
	const built = await esbuild.build({
		entryPoints: [target],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		plugins: [
			{
				name: 'export-fallback-crypto',
				setup(build) {
					build.onLoad({ filter: /src\/vdom\/WorkerDomBridge\.ts$/ }, (a) => {
						const contents =
							readFileSync(a.path, 'utf8') +
							'\nexport { createFallbackCrypto };\n';
						return { contents, loader: 'ts' };
					});
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return (await import(url)).createFallbackCrypto;
}

function refFormatUuid(bytes) {
	const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
	return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

test('WorkerDomBridge createFallbackCrypto randomUUID matches RFC 4122 v4 format and reference hex output', async () => {
	const src = readFileSync('src/vdom/WorkerDomBridge.ts', 'utf8');
	assert.ok(src.includes('const UUID_HEX_LUT'));
	assert.ok(
		!src.includes("Array.from(bytes, (b) => b.toString(16).padStart(2, '0'))"),
	);

	const createFallbackCrypto = await loadCreateFallbackCrypto();
	const desc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
	const deterministicBytes = Uint8Array.from(
		{ length: 16 },
		(_, i) => (i * 17 + 0x5a) & 0xff,
	);
	const expectedBytes = new Uint8Array(deterministicBytes);
	expectedBytes[6] = (expectedBytes[6] & 0x0f) | 0x40;
	expectedBytes[8] = (expectedBytes[8] & 0x3f) | 0x80;

	Object.defineProperty(globalThis, 'crypto', {
		value: {
			getRandomValues(arr) {
				const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
				view.set(deterministicBytes.subarray(0, view.length));
				return arr;
			},
		},
		configurable: true,
	});
	try {
		const fallback = createFallbackCrypto();
		const uuid = fallback.randomUUID();
		assert.equal(uuid, refFormatUuid(expectedBytes));
		assert.match(
			uuid,
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
	} finally {
		if (desc) Object.defineProperty(globalThis, 'crypto', desc);
	}
});
