import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualIntersectionObserver,
					VirtualResizeObserver,
					VirtualFontFace,
					VirtualFontFaceSet,
				} from './src/vdom/mdnCssomObservers.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('VirtualIntersectionObserver and VirtualResizeObserver manage observed targets and options', async () => {
	const { VirtualIntersectionObserver, VirtualResizeObserver } =
		await loadModule();

	const ioEntries = [];
	const io = new VirtualIntersectionObserver(
		(entries) => ioEntries.push(...entries),
		{ rootMargin: '10px 20px', threshold: [0, 0.5, 1] },
	);
	assert.equal(io.root, null);
	assert.equal(io.rootMargin, '10px 20px 10px 20px');
	assert.deepEqual(io.thresholds, [0, 0.5, 1]);

	const target = {
		nodeType: 1,
		getBoundingClientRect: () => ({
			x: 0,
			y: 0,
			top: 0,
			left: 0,
			right: 100,
			bottom: 50,
			width: 100,
			height: 50,
		}),
	};
	io.observe(target);
	assert.equal(Array.isArray(io.takeRecords()), true);
	io.unobserve(target);
	io.disconnect();

	const roEntries = [];
	const ro = new VirtualResizeObserver((entries) => roEntries.push(...entries));
	ro.observe(target);
	ro.unobserve(target);
	ro.disconnect();
	assert.equal(roEntries.length, 0);
});

test('VirtualFontFace and VirtualFontFaceSet support add, has, check, load, delete, and clear', async () => {
	const { VirtualFontFace, VirtualFontFaceSet } = await loadModule();

	const face = new VirtualFontFace('Inter', 'url(/fonts/inter.woff2)', {
		weight: '400',
		style: 'normal',
	});
	assert.equal(face.family, 'Inter');
	assert.equal(face.weight, '400');
	assert.equal(face.style, 'normal');
	assert.equal(face.status, 'unloaded');

	const loaded = await face.load();
	assert.equal(loaded, face);
	assert.equal(face.status, 'loaded');

	const set = new VirtualFontFaceSet();
	assert.equal(set.size, 0);
	set.add(face);
	assert.equal(set.size, 1);
	assert.equal(set.has(face), true);
	assert.equal(set.check('16px Inter'), true);

	const loadedList = await set.load('16px Inter');
	assert.equal(Array.isArray(loadedList), true);
	assert.ok(loadedList.includes(face));
	await set.ready;

	assert.equal(set.delete(face), true);
	assert.equal(set.size, 0);
	set.add(face);
	set.clear();
	assert.equal(set.size, 0);
});
