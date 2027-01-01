import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { encodeWireFrame, decodeWireFrame } from './src/vdom/WireProtocol.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('WireProtocol interns repeated keys/strings in object-wrapped and 1-level-nested arrays while roundtripping exact values', async () => {
	const { encodeWireFrame, decodeWireFrame } = await loadModule();

	const items = Array.from({ length: 40 }, (_, i) => ({
		tagName: 'DIV',
		className: 'shared-card-class',
		attributeName: 'data-item-index',
		value: `item-${i}`,
	}));

	const directWrapped = { frameId: 1, version: 2, items };
	const nestedWrapped = { frameId: 1, body: { version: 2, nodes: items } };
	const flatObj = { a: 1, b: 'hello', c: true, d: 'world' };

	const directBuf = encodeWireFrame(1, directWrapped, 1);
	const nestedBuf = encodeWireFrame(2, nestedWrapped, 1);
	const flatBuf = encodeWireFrame(3, flatObj, 1);

	// Interning shrinks repeated-key object arrays well under raw JSON size.
	const rawDirectLen = Buffer.byteLength(JSON.stringify(directWrapped), 'utf8');
	assert.ok(
		directBuf.byteLength < rawDirectLen * 0.65,
		`expected interned direct frame (${directBuf.byteLength}) < 65% of raw (${rawDirectLen})`,
	);
	assert.ok(
		nestedBuf.byteLength < rawDirectLen * 0.65,
		`expected interned nested frame (${nestedBuf.byteLength}) < 65% of raw (${rawDirectLen})`,
	);

	assert.deepEqual(decodeWireFrame(directBuf).payload, directWrapped);
	assert.deepEqual(decodeWireFrame(nestedBuf).payload, nestedWrapped);
	assert.deepEqual(decodeWireFrame(flatBuf).payload, flatObj);
});
