import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadViolationViews() {
	const outDir = join(
		tmpdir(),
		`stomp-violation-views-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'violationViews.mjs');
	await esbuild.build({
		entryPoints: ['src/inject/violationViews.ts'],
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

test('trustTaggedViolations wraps function and handleEvent listeners, preserves removal, and ignores other events', async () => {
	const { mod, cleanup } = await loadViolationViews();
	try {
		assert.equal(mod.NativeProxy, Proxy);

		const added = [];
		const removed = [];
		class FakeEventTarget {
			addEventListener(type, fn, opts) {
				added.push({ type, fn, opts });
			}
			removeEventListener(type, fn, opts) {
				removed.push({ type, fn, opts });
			}
		}
		const fakeGlobal = { EventTarget: FakeEventTarget };
		const proxyModule = {
			wrapFunction: (target, handler) =>
				function (...args) {
					return handler(target, this, args);
				},
		};
		const views = new WeakMap();
		mod.trustTaggedViolations(fakeGlobal, proxyModule, views);

		const et = new FakeEventTarget();
		const realEvent = { kind: 'real' };
		const taggedEvent = { kind: 'tagged' };
		const viewEvent = { kind: 'view' };
		views.set(taggedEvent, viewEvent);

		// Non-CSP events pass through unwrapped.
		const clickFn = () => {};
		et.addEventListener('click', clickFn, true);
		assert.equal(added[0].fn, clickFn);
		assert.equal(added[0].opts, true);

		// Function listener receives view for tagged event, real event otherwise, and preserves `this`.
		const fnSeen = [];
		const cspFn = function (ev) {
			fnSeen.push({ self: this, ev });
		};
		et.addEventListener('securitypolicyviolation', cspFn, { once: true });
		et.addEventListener('securitypolicyviolation', cspFn);
		assert.equal(added[1].fn, added[2].fn);
		added[1].fn.call(et, taggedEvent);
		added[1].fn.call(et, realEvent);
		assert.deepEqual(fnSeen, [
			{ self: et, ev: viewEvent },
			{ self: et, ev: realEvent },
		]);

		// removeEventListener resolves the same cached wrapper.
		et.removeEventListener('securitypolicyviolation', cspFn);
		assert.equal(removed[0].fn, added[1].fn);

		// Object listener looks up handleEvent dynamically on each dispatch.
		const objSeen = [];
		const listenerObj = {
			handleEvent(ev) {
				objSeen.push({ v: 1, ev });
			},
		};
		et.addEventListener('securitypolicyviolation', listenerObj);
		added[3].fn(taggedEvent);
		listenerObj.handleEvent = (ev) => {
			objSeen.push({ v: 2, ev });
		};
		added[3].fn(realEvent);
		assert.deepEqual(objSeen, [
			{ v: 1, ev: viewEvent },
			{ v: 2, ev: realEvent },
		]);
		et.removeEventListener('securitypolicyviolation', listenerObj);
		assert.equal(removed[1].fn, added[3].fn);

		// Null/unregistered listeners pass through safely.
		et.removeEventListener('securitypolicyviolation', null);
		assert.equal(removed[2].fn, null);
		const unknownFn = () => {};
		et.removeEventListener('securitypolicyviolation', unknownFn);
		assert.equal(removed[3].fn, unknownFn);
	} finally {
		cleanup();
	}
});
