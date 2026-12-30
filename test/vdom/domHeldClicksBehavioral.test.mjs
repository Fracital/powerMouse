import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, relEntry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

function makeFakeClient() {
	class FakeEvent {
		constructor(cancelable = true) {
			this.cancelable = cancelable;
			this._nativeDefaultPrevented = false;
			this.preventCalls = 0;
		}
		preventDefault() {
			this.preventCalls += 1;
			if (this.cancelable) this._nativeDefaultPrevented = true;
		}
		get defaultPrevented() {
			return this._nativeDefaultPrevented;
		}
		get returnValue() {
			return !this._nativeDefaultPrevented;
		}
		set returnValue(val) {
			if (!val && this.cancelable) this._nativeDefaultPrevented = true;
		}
	}

	const timers = [];
	const proxyModule = {
		wrapFunction(fn, wrapper) {
			return function (...args) {
				return wrapper(fn, this, args);
			};
		},
	};

	const client = {
		global: {
			Event: FakeEvent,
			setTimeout(fn) {
				timers.push(fn);
				return timers.length;
			},
		},
		getModule: () => proxyModule,
	};

	return { client, FakeEvent, timers };
}

test('heldClicks cancels native default while keeping page view accurate and runs callback only if uncancelled', async () => {
	const mod = await bundleAndImport('src/inject/dom/heldClicks.ts');
	const { client, FakeEvent, timers } = makeFakeClient();

	const hc1 = mod.heldClicks(client);
	const hc2 = mod.heldClicks(client);
	assert.equal(hc1, hc2);

	// Uncancelled held event: native preventDefault called, page still sees defaultPrevented=false / returnValue=true.
	const ev1 = new FakeEvent(true);
	let ran1 = 0;
	hc1.hold(ev1, () => {
		ran1 += 1;
	});
	assert.equal(hc1.held(ev1), true);
	assert.equal(ev1.preventCalls, 1);
	assert.equal(ev1._nativeDefaultPrevented, true);
	assert.equal(ev1.defaultPrevented, false);
	assert.equal(ev1.returnValue, true);

	// Page cancels via preventDefault().
	const ev2 = new FakeEvent(true);
	let ran2 = 0;
	hc1.hold(ev2, () => {
		ran2 += 1;
	});
	ev2.preventDefault();
	assert.equal(ev2.defaultPrevented, true);
	assert.equal(ev2.returnValue, false);

	// Page cancels via returnValue = false.
	const ev3 = new FakeEvent(true);
	let ran3 = 0;
	hc1.hold(ev3, () => {
		ran3 += 1;
	});
	ev3.returnValue = false;
	assert.equal(ev3.defaultPrevented, true);
	assert.equal(ev3.returnValue, false);

	// Non-cancelable held event ignores page preventDefault().
	const ev4 = new FakeEvent(false);
	let ran4 = 0;
	hc1.hold(ev4, () => {
		ran4 += 1;
	});
	ev4.preventDefault();
	assert.equal(ev4.defaultPrevented, false);

	// Non-held event passes through to native getters.
	const plain = new FakeEvent(true);
	assert.equal(hc1.held(plain), false);
	assert.equal(plain.defaultPrevented, false);
	plain.preventDefault();
	assert.equal(plain.defaultPrevented, true);
	assert.equal(plain.returnValue, false);

	// Flush scheduled callbacks.
	for (const fn of timers) fn();
	assert.equal(ran1, 1);
	assert.equal(ran2, 0);
	assert.equal(ran3, 0);
	assert.equal(ran4, 1);
});
