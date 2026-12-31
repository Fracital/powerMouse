import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadNatives() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					call,
					listen,
					masking,
					natives,
					scriptNatives,
					useNatives,
				} from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('scriptNatives snapshots realm JS intrinsics independently of later mutation', async () => {
	const { scriptNatives } = await loadNatives();
	const parse = (s) => ({ parsed: s });
	const stringify = (v) => `s:${String(v)}`;
	const ownKeys = () => ['k'];
	const realm = {
		Promise,
		JSON: { parse, stringify },
		Error,
		TypeError,
		Reflect: {
			apply: Reflect.apply,
			defineProperty: Reflect.defineProperty,
			ownKeys,
		},
		Object: {
			defineProperty: Object.defineProperty,
			setPrototypeOf: Object.setPrototypeOf,
			getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		},
	};
	const snap = scriptNatives(realm);
	// Mutating realm after snapshotting does not alter captured references.
	realm.JSON.parse = () => null;
	realm.Reflect.ownKeys = () => [];

	assert.equal(snap.Promise, Promise);
	assert.equal(snap.Error, Error);
	assert.equal(snap.TypeError, TypeError);
	assert.equal(snap.JSON.parse, parse);
	assert.equal(snap.JSON.stringify, stringify);
	assert.equal(snap.ownKeys, ownKeys);
	assert.equal(snap.defineProperty, Object.defineProperty);
	assert.equal(snap.setPrototypeOf, Object.setPrototypeOf);
	assert.equal(snap.getOwnPropertyDescriptor, Object.getOwnPropertyDescriptor);
});

test('call, masking.native, and listen route through natives and callback wrapper', async () => {
	const { call, listen, masking, natives, useNatives } = await loadNatives();

	// Default masking.native is a safe no-op.
	assert.doesNotThrow(() => masking.native(() => {}, 'fn'));

	const applyCalls = [];
	const callbackWrapped = [];
	const listenCalls = [];
	useNatives({
		Reflect: {
			apply(fn, that, args) {
				applyCalls.push([fn, that, args]);
				return Reflect.apply(fn, that, args);
			},
		},
		callback(fn) {
			const wrapped = (ev) => fn(ev);
			callbackWrapped.push([fn, wrapped]);
			return wrapped;
		},
		addEventListener(type, listener, options) {
			listenCalls.push([this, type, listener, options]);
		},
	});
	assert.equal(typeof natives.addEventListener, 'function');

	// call forwards thisArg and arguments via natives.Reflect.apply.
	const receiver = { base: 10 };
	const sum = function (a, b) {
		return this.base + a + b;
	};
	assert.equal(call(sum, receiver, 2, 3), 15);
	assert.equal(applyCalls.length, 1);

	// listen wraps handler with natives.callback and forwards options.
	const target = { id: 't1' };
	const seen = [];
	const handler = (ev) => seen.push(ev);
	listen(target, 'click', handler, { once: true });
	assert.equal(callbackWrapped.length, 1);
	assert.equal(callbackWrapped[0][0], handler);
	assert.equal(listenCalls.length, 1);
	assert.equal(listenCalls[0][0], target);
	assert.equal(listenCalls[0][1], 'click');
	assert.equal(listenCalls[0][2], callbackWrapped[0][1]);
	assert.deepEqual(listenCalls[0][3], { once: true });
	listenCalls[0][2]('ev-1');
	assert.deepEqual(seen, ['ev-1']);
});
