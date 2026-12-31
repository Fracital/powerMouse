import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleFile(relPath) {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, relPath)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('ancestorOriginsList caches per origin sequence, defines non-writable own indices, and hooks prototype once', async () => {
	const { ancestorOriginsList } = await bundleFile(
		'src/inject/dom/ancestorOriginsList.ts',
	);

	let current = ['https://parent.test', 'https://top.test'];
	const nativeCalls = [];
	const proto = {};
	Object.defineProperty(proto, 'length', {
		configurable: true,
		get() {
			nativeCalls.push({ op: 'length', that: this });
			return 99;
		},
	});
	Object.defineProperty(proto, 'item', {
		configurable: true,
		value(index) {
			nativeCalls.push({ op: 'item', that: this, index });
			return 'native-item';
		},
	});
	Object.defineProperty(proto, 'contains', {
		configurable: true,
		value(val) {
			nativeCalls.push({ op: 'contains', that: this, val });
			return false;
		},
	});

	const ownList = { tag: 'own-list' };
	let wrapCount = 0;
	const getList = ancestorOriginsList({
		origins: () => current,
		listPrototype: () => proto,
		ownList: () => ownList,
		wrapFunction(native, hook) {
			wrapCount++;
			return Object.defineProperty(
				function (...args) {
					return hook(native, this, args);
				},
				'length',
				{ value: native.length },
			);
		},
	});

	const list1 = getList();
	assert.equal(getList(), list1);
	assert.equal(wrapCount, 3);

	// Own numeric indices are non-writable, enumerable, configurable
	const desc0 = Object.getOwnPropertyDescriptor(list1, 0);
	assert.equal(desc0.value, 'https://parent.test');
	assert.equal(desc0.writable, false);
	assert.equal(desc0.enumerable, true);
	assert.equal(desc0.configurable, true);

	assert.equal(list1.length, 2);
	assert.equal(list1.item(0), 'https://parent.test');
	assert.equal(list1.item(1), 'https://top.test');
	assert.equal(list1.item(5), null);
	assert.equal(list1.contains('https://top.test'), true);
	assert.equal(list1.contains('https://other.test'), false);

	// Missing required arg delegates to native with ownList as receiver
	assert.equal(list1.item(), 'native-item');
	assert.deepEqual(nativeCalls[0], {
		op: 'item',
		that: ownList,
		index: undefined,
	});

	// Foreign receiver delegates straight to native with that receiver
	const foreign = Object.create(proto);
	assert.equal(foreign.length, 99);
	assert.equal(nativeCalls[1].that, foreign);

	// Changing ancestor list returns a fresh instance without re-hooking prototype
	current = ['https://new-top.test'];
	const list2 = getList();
	assert.notEqual(list2, list1);
	assert.equal(wrapCount, 3);
	assert.equal(list2.length, 1);
	assert.equal(list2[0], 'https://new-top.test');
});

test('xhrMessage formats all XMLHttpRequest misuse error strings', async () => {
	const { xhrMessage } = await bundleFile('src/inject/dom/xhrMessages.ts');

	assert.match(xhrMessage('timeout'), /'timeout'.*synchronous/);
	assert.match(xhrMessage('withCredentials'), /UNSENT or OPENED/);
	assert.match(
		xhrMessage('responseText', 'json'),
		/'responseText'.*'text'.*\(was 'json'\)/,
	);
	assert.match(
		xhrMessage('responseXML', 'blob'),
		/'responseXML'.*'document'.*\(was 'blob'\)/,
	);
	assert.match(xhrMessage('responseTypeLate'), /LOADING or DONE/);
	assert.match(xhrMessage('responseTypeSync'), /synchronous/);
	assert.match(xhrMessage('responseTypeValue', 'bogus'), /'bogus'.*enum value/);
	assert.match(xhrMessage('overrideMimeType'), /LOADING or DONE/);
	assert.equal(
		xhrMessage('url'),
		"Failed to execute 'open' on 'XMLHttpRequest': Invalid URL",
	);
	assert.match(xhrMessage('open'), /Synchronous requests from a document/);
});
