import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualFontFace,
				VirtualFontFaceSet,
				VirtualPerformanceObserverEntryList,
				createVirtualPerformanceEntry,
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

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const {
	VirtualFontFace,
	VirtualFontFaceSet,
	VirtualPerformanceObserverEntryList,
	createVirtualPerformanceEntry,
} = mod;

describe('src/vdom/mdnCssomObservers.ts VirtualFontFace, VirtualFontFaceSet, and performance entry list behavioral', () => {
	test('VirtualFontFace loads valid sources and rejects empty sources with error status', async () => {
		const ok = new VirtualFontFace('Inter', 'url(/inter.woff2)', {
			weight: '600',
			style: 'italic',
		});
		assert.equal(ok.status, 'unloaded');
		assert.equal(ok.weight, '600');
		assert.equal(ok.style, 'italic');
		assert.equal(ok.display, 'auto');

		const loaded = await ok.load();
		assert.equal(loaded, ok);
		assert.equal(ok.status, 'loaded');

		const badStr = new VirtualFontFace('Empty', '   ');
		await assert.rejects(() => badStr.load(), /NetworkError/);
		assert.equal(badStr.status, 'error');

		const badBuf = new VirtualFontFace('EmptyBuf', new Uint8Array(0));
		await assert.rejects(() => badBuf.load(), /NetworkError/);
		assert.equal(badBuf.status, 'error');
	});

	test('VirtualFontFaceSet manages membership and exposes status and ready', async () => {
		const f1 = new VirtualFontFace('Inter', 'url(/inter.woff2)');
		const f2 = new VirtualFontFace('Mono', new Uint8Array([1, 2, 3]));
		const set = new VirtualFontFaceSet([f1]);
		assert.equal(set.size, 1);
		assert.equal(set.status, 'loaded');
		assert.equal(await set.ready, set);
		assert.equal(set.has(f1), true);
		assert.equal(set.has(f2), false);

		set.add(f2);
		assert.equal(set.size, 2);
		assert.equal(set.delete(f1), true);
		assert.equal(set.size, 1);
		set.clear();
		assert.equal(set.size, 0);
	});

	test('createVirtualPerformanceEntry freezes entry and entry list filters cleanly', () => {
		const e1 = createVirtualPerformanceEntry('boot', 'mark', 10);
		const e2 = createVirtualPerformanceEntry('boot', 'measure', 10, 42);
		const e3 = createVirtualPerformanceEntry('paint', 'mark', 55, 0);

		assert.equal(Object.isFrozen(e1), true);
		assert.deepEqual(e2.toJSON(), {
			name: 'boot',
			entryType: 'measure',
			startTime: 10,
			duration: 42,
		});

		const list = new VirtualPerformanceObserverEntryList([e1, e2, e3]);
		const all = list.getEntries();
		assert.equal(all.length, 3);
		all.pop();
		assert.equal(list.getEntries().length, 3);

		assert.deepEqual(list.getEntriesByType('mark'), [e1, e3]);
		assert.deepEqual(list.getEntriesByName('boot'), [e1, e2]);
		assert.deepEqual(list.getEntriesByName('boot', 'measure'), [e2]);
	});
});
