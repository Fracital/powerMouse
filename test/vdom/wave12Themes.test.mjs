import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadExtensionsClass() {
	const result = await esbuild.build({
		entryPoints: ['src/controller/extensions.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(url)).Extensions;
}

function makeBackend(commandImpl) {
	return {
		command: commandImpl,
		actionState: async () => null,
		actions: async () => [],
		click: async () => {},
		toolbar: async () => [],
		dispatch: async () => {},
		menus: async () => [],
		expectPopup: async () => null,
		activeTab: () => null,
		contextId: () => null,
	};
}

test('Extensions.themes() returns [] when backend.command returns undefined or null', async () => {
	const Extensions = await loadExtensionsClass();

	for (const badValue of [undefined, null, 'not-an-array', {}]) {
		const ext = new Extensions(makeBackend(async () => badValue));
		const result = await ext.themes();
		assert.deepEqual(result, []);
	}
});

test('Extensions.themes() maps valid theme payloads and preserves existing theme URLs on non-array responses', async () => {
	const Extensions = await loadExtensionsClass();
	const revoked = [];
	const origCreateObjectURL = URL.createObjectURL;
	const origRevokeObjectURL = URL.revokeObjectURL;
	let nextId = 1;
	URL.createObjectURL = () => `blob:test-${nextId++}`;
	URL.revokeObjectURL = (url) => {
		revoked.push(url);
	};

	try {
		const samplePayload = {
			id: 'chrome-theme:joaodcepoceejhgkojhmnjknhaikcgoi',
			extensionId: 'joaodcepoceejhgkojhmnjknhaikcgoi',
			name: 'Default Theme',
			description: 'Test theme',
			version: '1.0',
			source: { kind: 'store', id: 'joaodcepoceejhgkojhmnjknhaikcgoi' },
			enabled: true,
			updatedAt: 1,
			theme: {
				images: {
					theme_frame: { bytes: new Uint8Array([1, 2, 3]), type: 'image/png' },
				},
				colors: {},
				tints: {},
				properties: {},
			},
		};

		let response = [samplePayload];
		const ext = new Extensions(makeBackend(async () => response));

		const first = await ext.themes();
		assert.equal(first.length, 1);
		assert.equal(first[0].extensionId, samplePayload.extensionId);
		assert.equal(first[0].theme.images.theme_frame, 'blob:test-1');
		assert.deepEqual(revoked, []);

		response = undefined;
		const afterUndefined = await ext.themes();
		assert.deepEqual(afterUndefined, []);
		assert.deepEqual(revoked, []);

		response = [];
		const afterEmpty = await ext.themes();
		assert.deepEqual(afterEmpty, []);
		assert.deepEqual(revoked, ['blob:test-1']);
	} finally {
		URL.createObjectURL = origCreateObjectURL;
		URL.revokeObjectURL = origRevokeObjectURL;
	}
});
