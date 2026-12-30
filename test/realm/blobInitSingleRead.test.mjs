import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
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

test('VirtualBlob reads options.endings and options.type getters only once', async () => {
	const { VirtualBlob } = await loadWebPlatform();
	let endingsReads = 0;
	let typeReads = 0;
	const options = {
		get endings() {
			endingsReads++;
			return 'transparent';
		},
		get type() {
			typeReads++;
			return 'text/plain';
		},
	};
	const blob = new VirtualBlob(['hello'], options);
	assert.equal(endingsReads, 1);
	assert.equal(typeReads, 1);
	assert.equal(blob.type, 'text/plain');
	assert.equal(await blob.text(), 'hello');
});
