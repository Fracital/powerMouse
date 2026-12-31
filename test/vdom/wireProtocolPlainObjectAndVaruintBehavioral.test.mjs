import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWireProtocol() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/WireProtocol.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('WireProtocol round-trips empty, plain, null-prototype, and >128-key objects', async () => {
	const { encodeWireFrame, decodeWireFrame, isWireFrame } =
		await loadWireProtocol();

	const emptyFrame = encodeWireFrame('empty', {});
	assert.equal(isWireFrame(emptyFrame), true);
	assert.equal(isWireFrame(new Uint8Array([1, 2, 3])), false);
	assert.deepEqual(decodeWireFrame(emptyFrame).payload, {});

	const nullObj = Object.create(null);
	nullObj.alpha = 1;
	nullObj.beta = 'two';
	const nullDec = decodeWireFrame(encodeWireFrame('null', nullObj));
	assert.equal(nullDec.payload.alpha, 1);
	assert.equal(nullDec.payload.beta, 'two');

	// >128 keys exercises the varuint count expansion via copyWithin.
	const bigObj = {};
	for (let i = 0; i < 160; i++) {
		bigObj[`key_${i}`] = i % 2 === 0 ? i : `v${i}`;
	}
	const bigDec = decodeWireFrame(encodeWireFrame('big', bigObj));
	assert.equal(Object.keys(bigDec.payload).length, 160);
	assert.equal(bigDec.payload.key_0, 0);
	assert.equal(bigDec.payload.key_127, 'v127');
	assert.equal(bigDec.payload.key_128, 128);
	assert.equal(bigDec.payload.key_159, 'v159');
});

test('WireProtocol preserves Date, RegExp, Error, Map, and Set values', async () => {
	const { encodeWireFrame, decodeWireFrame } = await loadWireProtocol();
	const ts = 1700000000000;
	const input = {
		d: new Date(ts),
		r: /hello\d+/gi,
		e: new Error('boom'),
		m: new Map([
			['a', 1],
			['b', 2],
		]),
		s: new Set(['x', 'y']),
	};
	const dec = decodeWireFrame(encodeWireFrame('rich', input)).payload;
	assert.ok(dec.d instanceof Date);
	assert.equal(dec.d.getTime(), ts);
	assert.ok(dec.r instanceof RegExp);
	assert.equal(dec.r.source, 'hello\\d+');
	assert.equal(dec.r.flags, 'gi');
	assert.ok(dec.e instanceof Error);
	assert.equal(dec.e.message, 'boom');
	assert.ok(dec.m instanceof Map);
	assert.equal(dec.m.get('b'), 2);
	assert.ok(dec.s instanceof Set);
	assert.equal(dec.s.has('x'), true);
	assert.equal(dec.s.has('y'), true);
});
