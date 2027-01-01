import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadWire() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { encodeWireFrame, decodeWireFrame } from './src/vdom/WireProtocol.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('WireProtocol: top-level plain object skips interning and round-trips identically to array/nested payloads', async () => {
	const { encodeWireFrame, decodeWireFrame } = await loadWire();

	const evt = {
		type: 'click',
		nodeId: 42,
		x: 120.5,
		y: 88,
		target: 'button',
		label: 'Submit',
	};
	const encEvt = encodeWireFrame(1, evt, { seq: 7 });
	const decEvt = decodeWireFrame(encEvt);
	assert.equal(decEvt.opcode, 1);
	assert.equal(decEvt.seq, 7);
	assert.deepEqual(decEvt.payload, evt);

	// null-prototype plain object
	const nullProto = Object.assign(Object.create(null), {
		a: 'alpha',
		b: 'beta',
		c: 'alpha',
	});
	const decNull = decodeWireFrame(encodeWireFrame(2, nullProto, { seq: 8 }));
	assert.deepEqual(
		{ ...decNull.payload },
		{ a: 'alpha', b: 'beta', c: 'alpha' },
	);

	// array batch still uses string interning and round-trips cleanly
	const batch = [];
	for (let i = 0; i < 16; i++) {
		batch.push({ type: 'setAttr', name: 'class', value: 'card-item', id: i });
	}
	const decBatch = decodeWireFrame(encodeWireFrame(3, batch, { seq: 9 }));
	assert.deepEqual(decBatch.payload, batch);
});
