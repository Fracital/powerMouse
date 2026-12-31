import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadAncestorOriginsList() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/dom/ancestorOriginsList.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('ancestorOriginsList caches per origins array, hooks DOMStringList prototype once, and delegates foreign/short calls', async () => {
	const { ancestorOriginsList } = await loadAncestorOriginsList();

	const nativeCalls = [];
	const listProto = {
		get length() {
			nativeCalls.push(['length', this]);
			return this.__nativeLength;
		},
		item(index) {
			nativeCalls.push(['item', this, index]);
			return this.__nativeItems?.[index] ?? null;
		},
		contains(value) {
			nativeCalls.push(['contains', this, value]);
			return Boolean(this.__nativeItems?.includes(value));
		},
	};
	const ownList = Object.assign(Object.create(listProto), {
		__nativeLength: 9,
		__nativeItems: ['https://native.example'],
	});

	let currentOrigins = ['https://parent.example', 'https://top.example'];
	let wrapCount = 0;
	const getList = ancestorOriginsList({
		origins: () => currentOrigins,
		listPrototype: () => listProto,
		ownList: () => ownList,
		wrapFunction: (native, hook) => {
			wrapCount++;
			return function (...args) {
				return hook(native, this, args);
			};
		},
	});

	const first = getList();
	const second = getList();
	assert.equal(first, second);
	assert.equal(wrapCount, 3);
	assert.equal(Object.getPrototypeOf(first), listProto);
	assert.equal(first[0], 'https://parent.example');
	assert.equal(first[1], 'https://top.example');
	assert.equal(first.length, 2);
	assert.equal(first.item(0), 'https://parent.example');
	assert.equal(first.item(5), null);
	assert.equal(first.contains('https://top.example'), true);
	assert.equal(first.contains('https://missing.example'), false);

	// Descriptor matches platform object indexed property: enumerable, configurable, non-writable.
	const desc = Reflect.getOwnPropertyDescriptor(first, '0');
	assert.equal(desc.enumerable, true);
	assert.equal(desc.configurable, true);
	assert.equal(desc.writable, false);

	// Too-few-arguments call delegates to native with ownList().
	assert.equal(first.item(), null);
	assert.equal(nativeCalls[0][0], 'item');
	assert.equal(nativeCalls[0][1], ownList);

	// Unregistered native receiver delegates directly to native.
	assert.equal(ownList.length, 9);
	assert.equal(ownList.contains('https://native.example'), true);

	// Changing origins yields a new list without re-hooking the prototype.
	currentOrigins = ['https://other.example'];
	const third = getList();
	assert.notEqual(third, first);
	assert.equal(wrapCount, 3);
	assert.equal(third.length, 1);
	assert.equal(third[0], 'https://other.example');
});
