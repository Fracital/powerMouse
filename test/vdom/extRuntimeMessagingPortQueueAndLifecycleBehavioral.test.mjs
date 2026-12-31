import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { ChromeEvent } from './src/extensions/runtime/context.ts';
				export {
					connect,
					receiveMessages,
				} from './src/extensions/runtime/messaging.ts';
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

test('connect queues postMessage until connected, ignores stranger pm, and closes on pd', async () => {
	const handlers = new Map();
	const events = new Map();
	const posted = [];
	const ctx = {
		id: 'opener-1',
		placed: Promise.resolve(),
		peers: new Map([['bg-1', { ctx: 'bg-1', kind: 'background', c: true }]]),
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
		sender: () => ({ id: 'a'.repeat(32) }),
		hub: async () => false,
		listenerError: () => {},
	};
	mod.receiveMessages(ctx);

	const port = mod.connect(ctx, { kind: 'ext' }, 'ch');
	const messages = [];
	let disconnected = false;
	port.onMessage.addListener((m) => messages.push(m));
	port.onDisconnect.addListener(() => {
		disconnected = true;
	});

	// Queued before receiver answers.
	port.postMessage({ queued: 1 });
	await new Promise((r) => setTimeout(r, 0));
	const connectPacket = posted.find((p) => p.t === 'connect');
	assert.ok(connectPacket);
	assert.equal(posted.filter((p) => p.t === 'pm').length, 0);

	// Receiver answers -> queued message flushes.
	handlers.get('connected')({
		t: 'connected',
		port: connectPacket.port,
		to: ctx.id,
		end: 'bg-1',
	});
	const flushed = posted.filter((p) => p.t === 'pm');
	assert.equal(flushed.length, 1);
	assert.deepEqual(JSON.parse(flushed[0].json), { queued: 1 });

	// Stranger pm ignored; known peer pm delivered.
	handlers.get('pm')({
		t: 'pm',
		port: connectPacket.port,
		from: 'stranger',
		json: JSON.stringify({ bad: true }),
	});
	handlers.get('pm')({
		t: 'pm',
		port: connectPacket.port,
		from: 'bg-1',
		json: JSON.stringify({ reply: 2 }),
	});
	assert.deepEqual(messages, [{ reply: 2 }]);

	// Peer disconnect closes port.
	handlers.get('pd')({
		t: 'pd',
		port: connectPacket.port,
		from: 'bg-1',
	});
	assert.equal(disconnected, true);
	assert.throws(() => port.postMessage({ after: true }), /disconnected port/i);
});
