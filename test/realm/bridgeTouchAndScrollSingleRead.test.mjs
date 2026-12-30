import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { ScopedStyleEngine } from './src/vdom/ScopedCSS.ts';
				export { installWorkerDomGlobals } from './src/vdom/WorkerDomBridge.ts';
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

test('WorkerDomBridge TouchEvent, scrollTo, and scrollBy read option getters once', async () => {
	const mod = await loadVdom();
	const doc = new mod.VirtualDocument({ url: 'https://example.com/' });
	const styleEngine = new mod.ScopedStyleEngine('bridge-single-read');
	const target = {};
	const handle = mod.installWorkerDomGlobals(target, {
		doc,
		styleEngine,
		url: 'https://example.com/',
		origin: 'https://example.com',
	});
	try {
		const counts = Object.create(null);
		const track = (key, value) => ({
			enumerable: true,
			get() {
				counts[key] = (counts[key] ?? 0) + 1;
				return value;
			},
		});

		const ev = new target.TouchEvent(
			'touchstart',
			Object.defineProperties(
				{},
				{
					touches: track('touches', [{ identifier: 1 }]),
					targetTouches: track('targetTouches', [{ identifier: 2 }]),
					changedTouches: track('changedTouches', [{ identifier: 3 }]),
				},
			),
		);
		assert.equal(ev.touches.length, 1);
		assert.equal(ev.targetTouches.length, 1);
		assert.equal(ev.changedTouches.length, 1);

		target.scrollTo(
			Object.defineProperties(
				{},
				{
					left: track('toLeft', 40),
					top: track('toTop', 80),
					behavior: track('toBehavior', 'instant'),
				},
			),
		);
		assert.equal(target.scrollX, 40);
		assert.equal(target.scrollY, 80);

		target.scrollBy(
			Object.defineProperties(
				{},
				{
					left: track('byLeft', 10),
					top: track('byTop', 20),
					behavior: track('byBehavior', 'smooth'),
				},
			),
		);
		assert.equal(target.scrollX, 50);
		assert.equal(target.scrollY, 100);

		for (const [key, count] of Object.entries(counts)) {
			assert.equal(count, 1, `expected single read for ${key}`);
		}
	} finally {
		handle.dispose();
	}
});
