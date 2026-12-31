import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { webRequestApi } from './src/extensions/runtime/api.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();
mod.useNatives({
	JSON: globalThis.JSON,
	Reflect: globalThis.Reflect,
	Error: globalThis.Error,
	TypeError: globalThis.TypeError,
	Promise: globalThis.Promise,
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	console: globalThis.console,
});

function makeCtx() {
	const handlers = new Map();
	const events = new Map();
	const posted = [];
	const errors = [];
	return {
		id: 'bg-1',
		ext: { id: 'a'.repeat(32) },
		events,
		handlers,
		posted,
		errors,
		method: (fn) => fn,
		on(type, fn) {
			if (!handlers.has(type)) handlers.set(type, []);
			handlers.get(type).push(fn);
		},
		post(packet) {
			posted.push(packet);
			return true;
		},
		hub: async (name, client) => {
			if (name === 'tabs.ofClient' && client === 'client-7') {
				return { tabId: 7, frameId: 2 };
			}
			return null;
		},
		worker: async () => undefined,
		listenerError(err) {
			errors.push(err);
		},
		event(name) {
			const listeners = [];
			const ev = {
				listeners,
				api: {
					addListener(fn, ...options) {
						listeners.push({ fn, options });
					},
					removeListener(fn) {
						const i = listeners.findIndex((l) => l.fn === fn);
						if (i >= 0) listeners.splice(i, 1);
					},
				},
			};
			events.set(name, ev);
			return ev;
		},
	};
}

test('webRequestApi wr handler resolves client tab, filters listeners, catches throws, and merges blocking verdicts', async () => {
	const ctx = makeCtx();
	const wr = mod.webRequestApi(ctx);
	const seen = [];

	wr.onBeforeRequest.addListener(
		(details) => {
			seen.push(['match-redirect-1', details.tabId, details.frameId]);
			details.mutated = true;
			return { redirectUrl: 'https://first.test/', cancel: false };
		},
		{ urls: ['https://target.test/*'], tabId: 7 },
		['blocking'],
	);
	wr.onBeforeRequest.addListener(
		(details) => {
			seen.push(['match-cancel-headers', details.mutated ?? false]);
			return {
				cancel: true,
				redirectUrl: 'https://second.test/',
				requestHeaders: [{ name: 'X-Test', value: '1' }],
				responseHeaders: [{ name: 'X-Resp', value: '2' }],
			};
		},
		{ urls: ['https://target.test/*'] },
		['blocking'],
	);
	wr.onBeforeRequest.addListener(
		() => {
			throw new Error('listener boom');
		},
		{ urls: ['https://target.test/*'] },
		['blocking'],
	);
	wr.onBeforeRequest.addListener(
		() => {
			seen.push(['wrong-tab']);
			return { redirectUrl: 'https://wrong-tab.test/' };
		},
		{ urls: ['https://target.test/*'], tabId: 99 },
		['blocking'],
	);
	wr.onBeforeRequest.addListener(
		() => {
			seen.push(['wrong-url']);
		},
		{ urls: ['https://other.test/*'] },
		['blocking'],
	);

	const wrHandler = ctx.handlers.get('wr')[0];

	// Ignored when context id does not match
	await wrHandler({
		context: 'other-ctx',
		id: 'r0',
		event: 'onBeforeRequest',
		blocking: true,
		details: { url: 'https://target.test/a', tabId: 7 },
	});
	assert.equal(ctx.posted.length, 0);

	// Non-blocking does not post wr-reply
	await wrHandler({
		context: 'bg-1',
		id: 'r1',
		client: 'client-7',
		event: 'onBeforeRequest',
		blocking: false,
		details: { url: 'https://target.test/a', tabId: -1, frameId: -1 },
	});
	assert.equal(ctx.posted.length, 0);
	assert.equal(ctx.errors.length, 1);
	assert.equal(ctx.errors[0].message, 'listener boom');
	assert.deepEqual(seen, [
		['match-redirect-1', 7, 2],
		['match-cancel-headers', false],
	]);

	// Blocking posts merged verdict (cancel=true, first redirectUrl wins, headers cloned)
	await wrHandler({
		context: 'bg-1',
		id: 'r2',
		client: 'client-7',
		event: 'onBeforeRequest',
		blocking: true,
		details: { url: 'https://target.test/b', tabId: -1, frameId: -1 },
	});
	assert.deepEqual(ctx.posted, [
		{
			t: 'wr-reply',
			id: 'r2',
			verdict: {
				cancel: true,
				redirectUrl: 'https://first.test/',
				requestHeaders: [{ name: 'X-Test', value: '1' }],
				responseHeaders: [{ name: 'X-Resp', value: '2' }],
			},
		},
	]);
});
