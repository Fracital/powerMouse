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

test('receiveMessages routes connect to onConnect, onConnectExternal, and onUserScriptConnect', () => {
	const handlers = new Map();
	const events = new Map();
	const posted = [];
	const ctx = {
		id: 'bg-1',
		kind: 'background',
		ext: { id: 'a'.repeat(32) },
		place: { tabId: -1, frameId: -1 },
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
		listenerError: () => {},
	};
	mod.receiveMessages(ctx);

	const seen = [];
	ctx.event('runtime.onConnect').api.addListener((port) => {
		seen.push(`int:${port.name}:${port.sender.id}`);
		port.postMessage({ hello: 'opener' });
		port.disconnect();
	});
	ctx.event('runtime.onConnectExternal').api.addListener((port) => {
		seen.push(`ext:${port.name}:${port.sender.id}`);
	});
	ctx.event('runtime.onUserScriptConnect').api.addListener((port) => {
		seen.push(`us:${port.name}`);
	});

	// Self connect ignored.
	handlers.get('connect')({
		t: 'connect',
		port: 'p0',
		from: 'bg-1',
		to: { kind: 'ext' },
		name: 'self',
		sender: { id: ctx.ext.id },
	});
	assert.equal(posted.length, 0);

	// Internal connect answers, posts pm directly to opener, then pd on disconnect.
	handlers.get('connect')({
		t: 'connect',
		port: 'p1',
		from: 'tab-1',
		to: { kind: 'ext' },
		name: 'main',
		sender: { id: ctx.ext.id },
	});
	assert.deepEqual(
		posted.map((p) => p.t),
		['connected', 'pm', 'pd'],
	);
	assert.equal(posted[1].to, 'tab-1');
	assert.deepEqual(JSON.parse(posted[1].json), { hello: 'opener' });

	handlers.get('connect')({
		t: 'connect',
		port: 'p2',
		from: 'other',
		to: { kind: 'ext' },
		name: 'ext-ch',
		sender: { id: 'b'.repeat(32) },
	});
	handlers.get('connect')({
		t: 'connect',
		port: 'p3',
		from: 'us-1',
		us: true,
		to: { kind: 'ext' },
		name: 'us-ch',
		sender: { id: ctx.ext.id },
	});

	assert.deepEqual(seen, [
		`int:main:${'a'.repeat(32)}`,
		`ext:ext-ch:${'b'.repeat(32)}`,
		'us:us-ch',
	]);
});
