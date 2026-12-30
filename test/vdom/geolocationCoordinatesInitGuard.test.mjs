import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWave3Platform() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/mdnWave3Platform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualGeolocationCoordinates rejects null/non-object init with TypeError', async () => {
	const mod = await loadWave3Platform();
	assert.throws(
		() => new mod.VirtualGeolocationCoordinates(null),
		(err) =>
			err instanceof TypeError &&
			err.message.includes('GeolocationCoordinatesInit'),
	);
	assert.throws(
		() => new mod.VirtualGeolocationCoordinates(undefined),
		(err) =>
			err instanceof TypeError &&
			err.message.includes('GeolocationCoordinatesInit'),
	);
});
