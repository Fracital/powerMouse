import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const storeSource = fs.readFileSync(path.resolve('src/storeDB.ts'), 'utf8');
const encStart = storeSource.indexOf('function encodeByteView(');
const encEnd = storeSource.indexOf('\nfunction readKeyPath(');
assert.ok(encStart >= 0 && encEnd > encStart, 'encodeKey block not found');
const storeBuilt = esbuild.transformSync(
	`${storeSource.slice(encStart, encEnd)}\nexport { encodeKey };`,
	{ loader: 'ts', target: 'es2022' },
);
const { encodeKey } = await import(
	`data:text/javascript;base64,${Buffer.from(storeBuilt.code).toString('base64')}`
);

const authSource = fs.readFileSync(
	path.resolve('src/passkeys/authenticator.ts'),
	'utf8',
);
const authStart = authSource.indexOf('const B64_URL_RE =');
const authEnd = authSource.indexOf(
	'\n/** the buffer of exactly these bytes */',
);
assert.ok(authStart >= 0 && authEnd > authStart, 'base64url block not found');
const authBuilt = esbuild.buildSync({
	stdin: {
		contents: `
			import { decodeBase64, encodeBase64 } from './src/base64.ts';
			const bytes = (value: ArrayBuffer | Uint8Array): Uint8Array =>
				value instanceof Uint8Array ? value : new Uint8Array(value);
			${authSource.slice(authStart, authEnd)}
			export { fromBase64URL };
		`,
		resolveDir: path.resolve('.'),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { toBase64URL, fromBase64URL } = await import(
	`data:text/javascript;base64,${Buffer.from(authBuilt.outputFiles[0].text).toString('base64')}`
);

test('storeDB encodeKey formats ArrayBuffer, typed array views, and empty buffers exactly', () => {
	assert.equal(encodeKey(new ArrayBuffer(0)), 'b:');
	assert.equal(encodeKey(new Uint8Array(0)), 'b:');
	assert.equal(encodeKey(new Uint8Array([7]).buffer), 'b:7');
	const backing = new Uint8Array([1, 2, 3, 4, 5]);
	assert.equal(encodeKey(backing.subarray(1, 4)), 'b:2,3,4');
	const large = new Uint8Array(256);
	for (let i = 0; i < large.length; i++) large[i] = (i * 19) & 255;
	assert.equal(encodeKey(large), `b:${Array.from(large).join(',')}`);
	assert.equal(
		encodeKey([new Uint8Array([1, 2]), 'x', 3]),
		'a:[b:1,2,s:x,n:3]',
	);
});

test('passkeys authenticator toBase64URL and fromBase64URL round-trip across sizes', () => {
	for (const len of [0, 1, 2, 3, 16, 48, 64, 512, 4096]) {
		const sample = new Uint8Array(len);
		for (let i = 0; i < len; i++) sample[i] = (i * 37 + 19) & 255;
		const encoded = toBase64URL(sample);
		assert.equal(encoded, Buffer.from(sample).toString('base64url'));
		assert.equal(toBase64URL(sample.buffer), encoded);
		assert.deepEqual(new Uint8Array(fromBase64URL(encoded)), sample);
	}
	// Clean standard base64 input without - or _ also decodes cleanly.
	assert.deepEqual(
		new Uint8Array(fromBase64URL('YWJjZA')),
		new Uint8Array([97, 98, 99, 100]),
	);
});
