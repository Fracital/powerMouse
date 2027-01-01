import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle(entryPoint) {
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

test('suspendHeap and resumeHeap base64 fast path round-trips Uint8Array and ArrayBuffer across padding lengths', async () => {
	const { suspendHeap, resumeHeap } = await loadBundle(
		'src/vdom/HeapSuspend.ts',
	);
	const { VirtualDocument } = await loadBundle('src/vdom/VirtualDOM.ts');

	const sizes = [0, 1, 2, 3, 4, 5, 32, 1024, 16384];
	const sourceGlobals = { Object };
	for (const size of sizes) {
		const view = new Uint8Array(size);
		for (let i = 0; i < size; i++) view[i] = (i * 37 + 13) & 255;
		sourceGlobals[`u8_${size}`] = view;
		sourceGlobals[`ab_${size}`] = view.slice().buffer;
	}

	const snapshot = suspendHeap({
		globalObject: sourceGlobals,
		document: new VirtualDocument(),
		baselineGlobalKeys: new Set(['Object']),
		now: 1000,
	});

	for (const size of sizes) {
		const expected = Buffer.from(sourceGlobals[`u8_${size}`]).toString(
			'base64',
		);
		const taRec = snapshot.objects.find(
			(o) => o.k === 'ta' && o.b64 === expected,
		);
		const abRec = snapshot.objects.find(
			(o) => o.k === 'buf' && o.b64 === expected,
		);
		assert.ok(taRec, `missing matching ta base64 for size ${size}`);
		assert.ok(abRec, `missing matching ab base64 for size ${size}`);
	}

	const targetGlobals = { Object };
	resumeHeap({
		heap: snapshot,
		globalObject: targetGlobals,
		document: new VirtualDocument(),
	});

	for (const size of sizes) {
		assert.deepEqual(
			new Uint8Array(targetGlobals[`u8_${size}`]),
			sourceGlobals[`u8_${size}`],
		);
		assert.deepEqual(
			new Uint8Array(targetGlobals[`ab_${size}`]),
			new Uint8Array(sourceGlobals[`ab_${size}`]),
		);
	}
});
