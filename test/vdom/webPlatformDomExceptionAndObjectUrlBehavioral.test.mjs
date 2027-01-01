import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualDOMException,
					VirtualObjectURLRegistry,
					VirtualBlob,
				} from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('VirtualDOMException exposes legacy DOMException codes including InUseAttributeError (10)', async () => {
	const { VirtualDOMException } = await loadWebPlatform();
	const expected = {
		IndexSizeError: 1,
		HierarchyRequestError: 3,
		WrongDocumentError: 4,
		InvalidCharacterError: 5,
		NoModificationAllowedError: 7,
		NotFoundError: 8,
		NotSupportedError: 9,
		InUseAttributeError: 10,
		InvalidStateError: 11,
		SyntaxError: 12,
		InvalidModificationError: 13,
		NamespaceError: 14,
		InvalidAccessError: 15,
		TypeMismatchError: 17,
		SecurityError: 18,
		NetworkError: 19,
		AbortError: 20,
		URLMismatchError: 21,
		QuotaExceededError: 22,
		TimeoutError: 23,
		InvalidNodeTypeError: 24,
		DataCloneError: 25,
	};
	for (const [name, code] of Object.entries(expected)) {
		const err = new VirtualDOMException(`msg-${name}`, name);
		assert.equal(err.name, name);
		assert.equal(err.code, code, `${name} code`);
	}
	assert.equal(new VirtualDOMException('unknown', 'CustomError').code, 0);
});

test('VirtualObjectURLRegistry creates, resolves, revokes, and rejects non-Blob inputs', async () => {
	const { VirtualObjectURLRegistry, VirtualBlob } = await loadWebPlatform();
	const reg = new VirtualObjectURLRegistry('https://example.test');
	const blob = new VirtualBlob(['data'], { type: 'text/plain' });

	const url = reg.createObjectURL(blob);
	assert.match(url, /^blob:https:\/\/example\.test\//);
	assert.equal(reg.resolve(url), blob);

	reg.revokeObjectURL(url);
	assert.equal(reg.resolve(url), null);

	// Double and foreign revokes are safe no-ops.
	assert.doesNotThrow(() => reg.revokeObjectURL(url));
	assert.doesNotThrow(() =>
		reg.revokeObjectURL(
			'blob:https://other.test/00000000-0000-0000-0000-000000000000',
		),
	);

	assert.throws(() => reg.createObjectURL({}), TypeError);
});
