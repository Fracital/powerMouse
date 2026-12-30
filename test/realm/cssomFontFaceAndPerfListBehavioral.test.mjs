import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualFontFace,
					VirtualFontFaceSet,
					createVirtualPerformanceEntry,
					VirtualPerformanceObserverEntryList,
				} from './src/vdom/mdnCssomObservers.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualFontFace, VirtualFontFaceSet, and VirtualPerformanceObserverEntryList work accurately', async () => {
	const {
		VirtualFontFace,
		VirtualFontFaceSet,
		createVirtualPerformanceEntry,
		VirtualPerformanceObserverEntryList,
	} = await loadModules();

	const face = new VirtualFontFace('Inter', 'url(inter.woff2)', {
		weight: '600',
		style: 'italic',
	});
	assert.equal(face.family, 'Inter');
	assert.equal(face.weight, '600');
	assert.equal(face.status, 'unloaded');

	const set = new VirtualFontFaceSet();
	set.add(face);
	assert.equal(set.has(face), true);
	assert.equal(set.size, 1);
	set.delete(face);
	assert.equal(set.size, 0);

	const e1 = createVirtualPerformanceEntry('a', 'mark', 10, 0);
	const e2 = createVirtualPerformanceEntry('b', 'measure', 20, 5);
	const list = new VirtualPerformanceObserverEntryList([e1, e2]);
	assert.equal(list.getEntries().length, 2);
	assert.equal(list.getEntriesByType('mark').length, 1);
	assert.equal(list.getEntriesByName('b', 'measure').length, 1);
});
