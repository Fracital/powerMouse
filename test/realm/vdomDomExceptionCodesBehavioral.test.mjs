import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `export { VirtualDOMException } from './src/vdom/mdnDomCore.ts';`,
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

const { VirtualDOMException } = mod;

describe('src/vdom/mdnDomCore.ts VirtualDOMException behavioral', () => {
	test('maps standard DOMException names to legacy numeric codes and guards prototype keys', () => {
		const def = new VirtualDOMException();
		assert.equal(def.name, 'Error');
		assert.equal(def.message, '');
		assert.equal(def.code, 0);
		assert.equal(def instanceof Error, true);
		assert.equal(def instanceof VirtualDOMException, true);

		assert.equal(
			new VirtualDOMException('bad idx', 'IndexSizeError').code,
			VirtualDOMException.INDEX_SIZE_ERR,
		);
		assert.equal(
			new VirtualDOMException('bad state', 'InvalidStateError').code,
			VirtualDOMException.INVALID_STATE_ERR,
		);
		assert.equal(
			new VirtualDOMException('denied', 'SecurityError').code,
			VirtualDOMException.SECURITY_ERR,
		);
		assert.equal(
			new VirtualDOMException('aborted', 'AbortError').code,
			VirtualDOMException.ABORT_ERR,
		);
		assert.equal(
			new VirtualDOMException('timed out', 'TimeoutError').code,
			VirtualDOMException.TIMEOUT_ERR,
		);
		assert.equal(
			new VirtualDOMException('uncloneable', 'DataCloneError').code,
			VirtualDOMException.DATA_CLONE_ERR,
		);

		assert.equal(new VirtualDOMException('proto', 'toString').code, 0);
		assert.equal(new VirtualDOMException('proto', 'constructor').code, 0);
		assert.equal(
			new VirtualDOMException('x', 'CustomError').DATA_CLONE_ERR,
			25,
		);
	});
});
