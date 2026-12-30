import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-stun-reflexive-entry.mjs`;
const bundle = `${outDir}rtc-stun-reflexive.mjs`;

writeFileSync(
	entry,
	`export {
	BINDING_SUCCESS,
	BINDING_ERROR,
	BINDING_REQUEST,
	ATTR_MAPPED_ADDRESS,
	ATTR_XOR_MAPPED_ADDRESS,
	ATTR_ERROR_CODE,
	transactionId,
	stunMessage,
	parseStun,
	attributeOf,
	errorOf,
	encodeAddress,
	reflexiveOf,
} from ${JSON.stringify(`${root}src/rtc/stun.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const {
	BINDING_SUCCESS,
	BINDING_ERROR,
	BINDING_REQUEST,
	ATTR_MAPPED_ADDRESS,
	ATTR_XOR_MAPPED_ADDRESS,
	ATTR_ERROR_CODE,
	transactionId,
	stunMessage,
	parseStun,
	attributeOf,
	errorOf,
	encodeAddress,
	reflexiveOf,
} = await import(pathToFileURL(bundle).href);

test('reflexiveOf decodes XOR_MAPPED_ADDRESS, MAPPED_ADDRESS, and Binding errors', () => {
	const id = transactionId();
	const xorAddr = encodeAddress('198.51.100.42', 45678, id);
	assert.ok(xorAddr);
	const success = stunMessage(BINDING_SUCCESS, id, [
		[ATTR_XOR_MAPPED_ADDRESS, xorAddr],
	]);
	assert.deepEqual(reflexiveOf(success), {
		address: '198.51.100.42',
		port: 45678,
	});

	// Plain MAPPED_ADDRESS (family 0x01, port 1234, 192.0.2.5)
	const plain = new Uint8Array([0, 1, 0x04, 0xd2, 192, 0, 2, 5]);
	const plainSuccess = stunMessage(BINDING_SUCCESS, id, [
		[ATTR_MAPPED_ADDRESS, plain],
	]);
	assert.deepEqual(reflexiveOf(plainSuccess), {
		address: '192.0.2.5',
		port: 1234,
	});

	// Binding error 401
	const errVal = new Uint8Array([0, 0, 4, 1]);
	const errMsg = stunMessage(BINDING_ERROR, id, [[ATTR_ERROR_CODE, errVal]]);
	assert.deepEqual(reflexiveOf(errMsg), { error: 401 });
});

test('errorOf, attributeOf, and reflexiveOf safely reject malformed and non-answer packets', () => {
	const id = transactionId();
	assert.equal(reflexiveOf(new Uint8Array(0)), null);
	assert.equal(reflexiveOf(stunMessage(BINDING_REQUEST, id)), null);
	assert.equal(reflexiveOf(stunMessage(BINDING_SUCCESS, id)), null);

	// Truncated ERROR-CODE (< 4 bytes) returns null.
	const shortErr = parseStun(
		stunMessage(BINDING_ERROR, id, [[ATTR_ERROR_CODE, new Uint8Array(2)]]),
	);
	assert.ok(shortErr);
	assert.equal(errorOf(shortErr), null);
	assert.equal(attributeOf(shortErr, ATTR_XOR_MAPPED_ADDRESS), null);
});
