import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { ChromeEvent } from './src/extensions/runtime/context.ts';
				export { connect } from './src/extensions/runtime/messaging.ts';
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
mod.useNatives({
	JSON,
	Promise,
	Error,
	TypeError,
	setTimeout,
	clearTimeout,
	setInterval,
	clearInterval,
	Reflect,
});

test('connect fires onDisconnect with NO_RECEIVER lastError when no peer matches and blocks postMessage after disconnect', async () => {
	const events = new Map();
	const ctx = {
		id: 'c-port',
		placed: Promise.resolve(),
		peers: new Map(),
		events,
		event(name) {
			let ev = events.get(name);
			if (!ev) events.set(name, (ev = new mod.ChromeEvent(this, name)));
			return ev;
		},
		lastError: undefined,
		post: () => true,
		hub: async () => false,
		sender: () => ({ id: 'a'.repeat(32) }),
		listenerError: () => {},
	};

	const port = mod.connect(ctx, { kind: 'ext' }, 'chan-1');
	assert.equal(port.name, 'chan-1');

	const seenError = await new Promise((resolve) => {
		port.onDisconnect.addListener(() => {
			resolve(ctx.lastError?.message);
		});
	});
	assert.equal(ctx.lastError, undefined);
	assert.match(
		seenError,
		/Receiving end does not exist|Could not establish connection/,
	);
	assert.throws(() => port.postMessage({ a: 1 }), /disconnected port/i);
});
