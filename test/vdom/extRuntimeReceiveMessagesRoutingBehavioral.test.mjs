import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { ChromeEvent } from './src/extensions/runtime/context.ts';
				export { receiveMessages } from './src/extensions/runtime/messaging.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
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
mod.useNatives({ JSON, Promise, Error, TypeError, setTimeout, Reflect });

function makeCtx(id, kind) {
	const handlers = new Map();
	const events = new Map();
	const posted = [];
	const errors = [];
	const ctx = {
		id,
		kind,
		ext: { id: 'a'.repeat(32) },
		place: { tabId: 1, frameId: 0 },
		events,
		event(name) {
			let ev = events.get(name);
			if (!ev) events.set(name, (ev = new mod.ChromeEvent(this, name)));
			return ev;
		},
		on(type, fn) {
			handlers.set(type, fn);
		},
		post(packet) {
			posted.push(packet);
			return true;
		},
		listenerError(e) {
			errors.push(e);
		},
	};
	mod.receiveMessages(ctx);
	return { ctx, handlers, posted, errors };
}

test('receiveMessages routes onMessage, ignores self, and handles sync sendResponse and rejected promise', async () => {
	const { ctx, handlers, posted, errors } = makeCtx('bg-1', 'background');

	ctx
		.event('runtime.onMessage')
		.api.addListener((msg, _sender, sendResponse) => {
			if (msg.mode === 'sync') {
				sendResponse({ echo: msg.val });
				return false;
			}
			return Promise.reject(new Error('async-fail'));
		});

	// Self message is ignored.
	handlers.get('msg')({
		t: 'msg',
		id: 'm0',
		from: 'bg-1',
		to: { kind: 'ext' },
		json: JSON.stringify({ mode: 'sync', val: 1 }),
		sender: { id: ctx.ext.id },
	});
	assert.equal(posted.length, 0);

	// Sync response posts res + ack(keep: false).
	handlers.get('msg')({
		t: 'msg',
		id: 'm1',
		from: 'tab-1',
		to: { kind: 'ext' },
		json: JSON.stringify({ mode: 'sync', val: 42 }),
		sender: { id: ctx.ext.id },
	});
	assert.equal(posted[0].t, 'res');
	assert.equal(posted[0].has, true);
	assert.deepEqual(JSON.parse(posted[0].json), { echo: 42 });
	assert.equal(posted[1].t, 'ack');
	assert.equal(posted[1].keep, false);

	// Rejected promise posts ack(keep: true), calls listenerError, then posts res(has: false).
	posted.length = 0;
	handlers.get('msg')({
		t: 'msg',
		id: 'm2',
		from: 'tab-1',
		to: { kind: 'ext' },
		json: JSON.stringify({ mode: 'fail' }),
		sender: { id: ctx.ext.id },
	});
	assert.equal(posted[0].t, 'ack');
	assert.equal(posted[0].keep, true);
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(errors.length, 1);
	assert.equal(errors[0].message, 'async-fail');
	assert.equal(posted[1].t, 'res');
	assert.equal(posted[1].has, false);
});

test('receiveMessages dispatches external sender to onMessageExternal and userScript to onUserScriptMessage', () => {
	const { ctx, handlers, posted } = makeCtx('bg-2', 'background');
	const seen = [];
	ctx.event('runtime.onMessageExternal').api.addListener((m, _s, send) => {
		seen.push(`ext:${m}`);
		send('ok-ext');
	});
	ctx.event('runtime.onUserScriptMessage').api.addListener((m, _s, send) => {
		seen.push(`us:${m}`);
		send('ok-us');
	});

	handlers.get('msg')({
		t: 'msg',
		id: 'e1',
		from: 'other',
		to: { kind: 'ext' },
		json: JSON.stringify('hi'),
		sender: { id: 'b'.repeat(32) },
	});
	handlers.get('msg')({
		t: 'msg',
		id: 'u1',
		from: 'us-ctx',
		us: true,
		to: { kind: 'ext' },
		json: JSON.stringify('yo'),
		sender: { id: ctx.ext.id },
	});
	assert.deepEqual(seen, ['ext:hi', 'us:yo']);
	assert.equal(posted.filter((p) => p.t === 'res').length, 2);
});
