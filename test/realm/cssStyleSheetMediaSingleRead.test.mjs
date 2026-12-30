import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdomModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualCSSStyleSheet reads options.media getter once for string and VirtualMediaList', async () => {
	const mod = await loadVdomModule('src/vdom/mdnCssomObservers.ts');
	const counts = Object.create(null);
	const track = (key, value) => ({
		enumerable: true,
		get() {
			counts[key] = (counts[key] ?? 0) + 1;
			return value;
		},
	});

	const stringSheet = new mod.VirtualCSSStyleSheet(
		Object.defineProperties({}, { media: track('stringMedia', 'screen') }),
	);
	assert.equal(stringSheet.media.mediaText, 'screen');

	const mediaList = new mod.VirtualMediaList('print');
	const listSheet = new mod.VirtualCSSStyleSheet(
		Object.defineProperties({}, { media: track('listMedia', mediaList) }),
	);
	assert.equal(listSheet.media, mediaList);
	assert.equal(listSheet.media.mediaText, 'print');

	for (const [key, count] of Object.entries(counts)) {
		assert.equal(count, 1, `expected single read for ${key}`);
	}
});
