import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-bytecode-heap-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const bcOut = join(outDir, 'bytecodeEngine.mjs');
	const heapOut = join(outDir, 'heapSuspend.mjs');
	const vdomOut = join(outDir, 'virtualDom.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/realm/BytecodeEngine.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
			outfile: bcOut,
		}),
		esbuild.build({
			entryPoints: ['src/vdom/HeapSuspend.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
			outfile: heapOut,
		}),
		esbuild.build({
			entryPoints: ['src/vdom/VirtualDOM.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
			outfile: vdomOut,
		}),
	]);
	const [bytecodeMod, heapMod, vdomMod] = await Promise.all([
		import(pathToFileURL(bcOut).href),
		import(pathToFileURL(heapOut).href),
		import(pathToFileURL(vdomOut).href),
	]);
	return {
		bytecodeMod,
		heapMod,
		vdomMod,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('BytecodeEngine compiles closure+loop, round-trips ESTG, and rejects bad source hash (E1182)', async () => {
	const { bytecodeMod, cleanup } = await loadModules();
	try {
		const {
			BytecodeEngine,
			ESTG_MAGIC,
			compileToBytecode,
			deserializeEstg,
			serializeEstg,
		} = bytecodeMod;
		const src = `
			function makeAdder(base) {
				return function(n) {
					let acc = base;
					for (let i = 0; i < n; i++) acc = acc + 1;
					return acc;
				};
			}
			const add = makeAdder(15);
			add(5);
		`;
		const compiled = compileToBytecode(src, 'test.js');
		assert.ok(compiled);
		const bytes = serializeEstg(compiled);
		assert.equal(bytes[0], ESTG_MAGIC[0]);
		assert.equal(bytes[1], ESTG_MAGIC[1]);
		assert.equal(bytes[2], ESTG_MAGIC[2]);
		assert.equal(bytes[3], ESTG_MAGIC[3]);

		assert.equal(deserializeEstg(bytes, 'different source'), null);
		assert.equal(deserializeEstg(new Uint8Array(4), src), null);

		const restored = deserializeEstg(bytes, src);
		assert.ok(restored);
		const engine = new BytecodeEngine(restored);
		assert.equal(engine.execute({}), 20);
	} finally {
		cleanup();
	}
});

test('HeapSuspend round-trips cyclic refs, special primitives, and built-in objects with VirtualDocument (E1182)', async () => {
	const { heapMod, vdomMod, cleanup } = await loadModules();
	try {
		const { resumeHeap, suspendHeap } = heapMod;
		const { VirtualDocument } = vdomMod;

		const doc1 = new VirtualDocument();
		const cyclic = { name: 'root' };
		cyclic.self = cyclic;

		const global1 = {
			negZero: -0,
			nanVal: Number.NaN,
			infVal: Number.POSITIVE_INFINITY,
			big: 12345678901234567890n,
			when: new Date('2026-01-02T03:04:05.000Z'),
			re: /ab+c/gi,
			url: new URL('https://example.com/a?b=1#c'),
			map: new Map([['k', 42]]),
			set: new Set(['x', 9]),
			u16: new Uint16Array([1, 512, 65535]),
			cyclic,
		};

		const snapshot = suspendHeap({
			globalObject: global1,
			document: doc1,
			baselineGlobalKeys: new Set(),
		});
		assert.ok(snapshot);

		const doc2 = new VirtualDocument();
		const global2 = {};
		const result = resumeHeap({
			globalObject: global2,
			document: doc2,
			evalInRealm: (code) => (0, eval)(code),
			heap: snapshot,
		});
		assert.ok(result.resurrectedGlobals > 0);
		assert.equal(Object.is(global2.negZero, -0), true);
		assert.equal(Number.isNaN(global2.nanVal), true);
		assert.equal(global2.infVal, Number.POSITIVE_INFINITY);
		assert.equal(global2.big, 12345678901234567890n);
		assert.equal(global2.when.toISOString(), '2026-01-02T03:04:05.000Z');
		assert.equal(global2.re.source, 'ab+c');
		assert.equal(global2.re.flags, 'gi');
		assert.equal(global2.url.href, 'https://example.com/a?b=1#c');
		assert.equal(global2.map.get('k'), 42);
		assert.equal(global2.set.has('x'), true);
		assert.equal(global2.set.has(9), true);
		assert.deepEqual([...global2.u16], [1, 512, 65535]);
		assert.equal(global2.cyclic.name, 'root');
		assert.equal(global2.cyclic.self, global2.cyclic);
	} finally {
		cleanup();
	}
});
