import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-ancestor-origins-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const entry = join(outDir, 'entry.ts');
	const outFile = join(outDir, 'bundle.mjs');
	writeFileSync(
		entry,
		[
			`export { ancestorOriginsList } from ${JSON.stringify(join(process.cwd(), 'src/inject/dom/ancestorOriginsList.ts'))};`,
		].join('\n'),
	);
	await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('ancestorOriginsList mimics DOMStringList, caches stable lists, and delegates invalid receivers (E1099)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const { ancestorOriginsList } = mod;

		let current = ['https://parent.example', 'https://top.example'];
		const proto = Object.defineProperties(
			{},
			{
				length: {
					get() {
						return this._nativeLen ?? -1;
					},
					configurable: true,
				},
				item: {
					value(index) {
						return `native:${index}`;
					},
					configurable: true,
					writable: true,
				},
				contains: {
					value(value) {
						return value === 'native-only';
					},
					configurable: true,
					writable: true,
				},
			},
		);
		const ownList = Object.create(proto);
		ownList._nativeLen = 99;

		const getList = ancestorOriginsList({
			origins: () => current,
			listPrototype: () => proto,
			ownList: () => ownList,
			wrapFunction: (native, hook) =>
				function (...args) {
					return hook(native, this, args);
				},
		});

		const list1 = getList();
		assert.equal(Object.getPrototypeOf(list1), proto);
		assert.equal(list1.length, 2);
		assert.equal(list1[0], 'https://parent.example');
		assert.equal(list1[1], 'https://top.example');
		assert.equal(list1.item(0), 'https://parent.example');
		assert.equal(list1.item(1), 'https://top.example');
		assert.equal(list1.item(5), null);
		assert.equal(list1.contains('https://top.example'), true);
		assert.equal(list1.contains('https://other.example'), false);

		// Same origins array content returns the exact same cached list object
		current = ['https://parent.example', 'https://top.example'];
		assert.equal(getList(), list1);

		// Calling prototype methods with a native receiver delegates to native behavior
		assert.equal(proto.contains.call(ownList, 'native-only'), true);
		assert.equal(Reflect.get(ownList, 'length', ownList), 99);

		// Changed origins returns a new list
		current = ['https://new-parent.example'];
		const list2 = getList();
		assert.notEqual(list2, list1);
		assert.equal(list2.length, 1);
		assert.equal(list2[0], 'https://new-parent.example');
	} finally {
		cleanup();
	}
});
