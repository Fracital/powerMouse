import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadViolationDispatch() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/violationDispatch.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}#${Math.random()}`);
}

test('dispatchAsTrusted exposes trusted view, unwraps Event.prototype receivers, and hooks global once', async () => {
	const { dispatchAsTrusted } = await loadViolationDispatch();

	class FakeEvent {
		constructor(type) {
			this.type = type;
			this.isTrusted = false;
			this.blockedURI = 'https://evil.example/x.js';
			this.prevented = false;
		}
		preventDefault() {
			if (!(this instanceof FakeEvent)) {
				throw new TypeError('Illegal invocation');
			}
			this.prevented = true;
			return 'ok';
		}
	}

	let currentEvent = undefined;
	const fakeGlobal = { Event: FakeEvent };
	Object.defineProperty(fakeGlobal, 'event', {
		configurable: true,
		enumerable: true,
		get() {
			return currentEvent;
		},
	});

	let wrapCalls = 0;
	const proxyModule = {
		wrapFunction(fn, handler) {
			wrapCalls++;
			return function (...args) {
				return handler(fn, this, args);
			};
		},
	};

	const views = new WeakMap();
	const target = {};
	const ev1 = new FakeEvent('securitypolicyviolation');
	let seenView = null;
	let seenGlobalEvent = null;
	let methodResult = null;

	const handler = (event) => {
		seenView = event;
		seenGlobalEvent = fakeGlobal.event;
		methodResult = event.preventDefault();
		event.customFlag = 42;
	};
	target.onsecuritypolicyviolation = handler;

	const dispatch = (event) => {
		currentEvent = event;
		try {
			target.onsecuritypolicyviolation(event);
		} finally {
			currentEvent = undefined;
		}
	};

	dispatchAsTrusted(
		fakeGlobal,
		proxyModule,
		views,
		dispatch,
		target,
		[target],
		ev1,
	);

	assert.ok(seenView);
	assert.equal(seenView.isTrusted, true);
	assert.equal(ev1.isTrusted, false);
	assert.equal(seenView.blockedURI, 'https://evil.example/x.js');
	assert.equal(seenGlobalEvent, seenView);
	assert.equal(methodResult, 'ok');
	assert.equal(ev1.prevented, true);
	assert.equal(ev1.customFlag, 42);
	assert.equal(target.onsecuritypolicyviolation, handler);

	const wrapCallsAfterFirst = wrapCalls;
	assert.ok(wrapCallsAfterFirst >= 2);

	// Non-violation event passes through global.event getter untouched.
	const other = new FakeEvent('click');
	currentEvent = other;
	assert.equal(fakeGlobal.event, other);
	currentEvent = undefined;

	// Second dispatch on same global does not re-wrap Event.prototype or global.event.
	const ev2 = new FakeEvent('securitypolicyviolation');
	dispatchAsTrusted(
		fakeGlobal,
		proxyModule,
		views,
		dispatch,
		target,
		[target],
		ev2,
	);
	assert.equal(wrapCalls, wrapCallsAfterFirst);
	assert.equal(target.onsecuritypolicyviolation, handler);
});

test('dispatchAsTrusted restores onsecuritypolicyviolation on throw and preserves replacement', async () => {
	const { dispatchAsTrusted } = await loadViolationDispatch();

	class FakeEvent {
		constructor() {
			this.isTrusted = false;
		}
	}
	const fakeGlobal = { Event: FakeEvent };
	const proxyModule = {
		wrapFunction(fn, handler) {
			return function (...args) {
				return handler(fn, this, args);
			};
		},
	};
	const views = new WeakMap();

	// Throwing dispatch still restores original handler in finally.
	const nodeA = {};
	const origA = () => {};
	nodeA.onsecuritypolicyviolation = origA;
	assert.throws(() => {
		dispatchAsTrusted(
			fakeGlobal,
			proxyModule,
			views,
			() => {
				throw new Error('boom');
			},
			nodeA,
			[nodeA],
			new FakeEvent(),
		);
	}, /boom/);
	assert.equal(nodeA.onsecuritypolicyviolation, origA);

	// Handler that installs a new listener keeps the new listener after dispatch.
	const nodeB = {};
	const replacement = () => {};
	const origB = () => {
		nodeB.onsecuritypolicyviolation = replacement;
	};
	nodeB.onsecuritypolicyviolation = origB;
	dispatchAsTrusted(
		fakeGlobal,
		proxyModule,
		views,
		(ev) => {
			nodeB.onsecuritypolicyviolation(ev);
		},
		nodeB,
		[nodeB],
		new FakeEvent(),
	);
	assert.equal(nodeB.onsecuritypolicyviolation, replacement);

	// Non-function handler entries on path are skipped cleanly.
	const nodeC = { onsecuritypolicyviolation: null };
	let received = null;
	dispatchAsTrusted(
		fakeGlobal,
		proxyModule,
		views,
		(ev) => {
			received = views.get(ev);
		},
		nodeC,
		[nodeC],
		new FakeEvent(),
	);
	assert.equal(received.isTrusted, true);
	assert.equal(nodeC.onsecuritypolicyviolation, null);
});
