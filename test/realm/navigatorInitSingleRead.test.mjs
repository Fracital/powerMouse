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

test('VirtualNavigator reads options.languages getter only once', async () => {
	const { VirtualNavigator } = await loadWebPlatform();
	let reads = 0;
	const nav = new VirtualNavigator({
		get languages() {
			reads++;
			return ['fr-FR', 'fr'];
		},
	});
	assert.equal(reads, 1);
	assert.deepEqual([...nav.languages], ['fr-FR', 'fr']);
});
