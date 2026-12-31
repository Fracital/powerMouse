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

function makeRealm() {
	const states = new WeakMap();
	const resultPrototype = { kind: 'FetchLaterResult' };
	const fetches = [];
	const listeners = new Map();
	const timers = [];

	const realm = {
		client: { baseHref: 'https://example.test/app/page.html' },
		global: {
			TypeError,
			RangeError,
			DOMException,
			ReadableStream,
			Error,
		},
		states,
		resultPrototype,
		fetch: (input, init) => {
			fetches.push({ input, init });
			return Promise.reject(new Error('ignored network error'));
		},
		setTimeout: (fn, delay) => {
			timers.push({ fn, delay });
			return timers.length;
		},
		add: (type, fn) => {
			listeners.set(type, [...(listeners.get(type) ?? []), fn]);
		},
		remove: (type, fn) => {
			const list = listeners.get(type) ?? [];
			listeners.set(
				type,
				list.filter((f) => f !== fn),
			);
		},
		requestURL: function () {
			return this.url;
		},
	};

	return { realm, states, resultPrototype, fetches, listeners, timers };
}

test('fetchLater validates arguments, delegates non-http(s)/bad URLs, and rejects invalid init', async () => {
	const mod = await bundleAndImport('src/inject/dom/fetchLater.ts');
	const { realm } = makeRealm();
	const targetCalls = [];
	const target = function (...args) {
		targetCalls.push(args);
		return 'delegated';
	};

	// Missing input throws TypeError via catchRequiredArguments.
	assert.throws(
		() => mod.fetchLater(realm, target, realm.global, []),
		TypeError,
	);

	// Non-http(s) URL delegates to browser target.
	assert.equal(
		mod.fetchLater(realm, target, realm.global, ['mailto:a@b.test']),
		'delegated',
	);
	assert.equal(targetCalls.length, 1);

	// Negative or NaN activateAfter throws RangeError.
	assert.throws(
		() =>
			mod.fetchLater(realm, target, realm.global, [
				'/beacon',
				{ activateAfter: -1 },
			]),
		RangeError,
	);
	assert.throws(
		() =>
			mod.fetchLater(realm, target, realm.global, [
				'/beacon',
				{ activateAfter: Number.NaN },
			]),
		RangeError,
	);

	// Pre-aborted signal throws AbortError DOMException.
	const ac = new AbortController();
	ac.abort();
	assert.throws(
		() =>
			mod.fetchLater(realm, target, realm.global, [
				'/beacon',
				{ signal: ac.signal },
			]),
		(err) => err.name === 'AbortError',
	);

	// ReadableStream body throws TypeError.
	assert.throws(
		() =>
			mod.fetchLater(realm, target, realm.global, [
				'/beacon',
				{ method: 'POST', body: new ReadableStream() },
			]),
		TypeError,
	);

	// GET or HEAD with body throws TypeError.
	assert.throws(
		() =>
			mod.fetchLater(realm, target, realm.global, [
				'/beacon',
				{ body: 'data' },
			]),
		TypeError,
	);
	assert.throws(
		() =>
			mod.fetchLater(realm, target, realm.global, [
				'/beacon',
				{ method: 'HEAD', body: 'data' },
			]),
		TypeError,
	);
});

test('fetchLater schedules timer and pagehide send once with keepalive and respects abort', async () => {
	const mod = await bundleAndImport('src/inject/dom/fetchLater.ts');
	const { realm, states, resultPrototype, fetches, listeners, timers } =
		makeRealm();
	const target = () => {
		throw new Error('should not delegate');
	};

	// Relative URL resolves against client.baseHref; activateAfter schedules timer.
	const res1 = mod.fetchLater(realm, target, realm.global, [
		'track',
		{ method: 'POST', body: 'ok', activateAfter: 250 },
	]);
	assert.equal(Object.getPrototypeOf(res1), resultPrototype);
	assert.deepEqual(states.get(res1), { activated: false });
	assert.equal(listeners.get('pagehide')?.length, 1);
	assert.equal(timers.length, 1);
	assert.equal(timers[0].delay, 250);

	// Firing timer sends once with keepalive=true and removes pagehide listener.
	timers[0].fn();
	timers[0].fn();
	assert.equal(states.get(res1).activated, true);
	assert.equal(listeners.get('pagehide')?.length, 0);
	assert.equal(fetches.length, 1);
	assert.equal(fetches[0].input, 'https://example.test/app/track');
	assert.equal(fetches[0].init.keepalive, true);
	assert.equal(fetches[0].init.body, 'ok');

	// Aborting signal after scheduling prevents send on pagehide.
	const ac = new AbortController();
	const res2 = mod.fetchLater(realm, target, realm.global, [
		'track2',
		{ signal: ac.signal },
	]);
	assert.equal(listeners.get('pagehide')?.length, 1);
	ac.abort();
	listeners.get('pagehide')[0]();
	assert.equal(states.get(res2).activated, false);
	assert.equal(fetches.length, 1);

	// Wait a tick to ensure swallowed rejection does not surface.
	await new Promise((r) => setImmediate(r));
});
