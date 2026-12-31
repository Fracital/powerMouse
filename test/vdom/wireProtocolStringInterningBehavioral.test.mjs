import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				WIRE_OP,
				decodeWireFrame,
				encodeWireFrame,
			} from './src/vdom/WireProtocol.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { WIRE_OP, decodeWireFrame, encodeWireFrame } = mod;

describe('src/vdom/WireProtocol.ts string interning behavioral', () => {
	test('round-trips repeated, unique, and >256-char strings with and without LZ4', () => {
		const repeated = 'repeated-class-name-token-value-123456';
		const overLimit = 'x'.repeat(300);
		const payload = [
			{ op: 'setAttr', name: 'class', value: repeated },
			{ op: 'setAttr', name: 'class', value: repeated },
			{ op: 'setAttr', name: 'data-long', value: overLimit },
			{ op: 'setAttr', name: 'data-long', value: overLimit },
			{ op: 'setAttr', name: 'data-utf8', value: 'caf\u00e9-\u{1f600}' },
			{ op: 'setAttr', name: 'data-empty', value: '' },
		];

		for (const compress of [false, true]) {
			const encoded = encodeWireFrame(WIRE_OP.INIT, payload, {
				compress,
			});
			const decoded = decodeWireFrame(encoded);
			assert.equal(decoded.opcode, WIRE_OP.INIT);
			assert.deepEqual(decoded.payload, payload);
		}
	});
});
