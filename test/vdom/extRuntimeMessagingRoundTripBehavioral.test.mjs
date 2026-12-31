import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					receiveMessages,
					sendMessage,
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

function makeSenderCtx(peers, postFn) {
	const handlers = new Map();
	const ctx = {
		id: 'sender-1',
		placed: Promise.resolve(),
		peers,
		on(type, fn) {
			handlers.set(type, fn);
		},
		post: postFn,
		sender: () => ({ id: 'a'.repeat(32) }),
		hub: async () => false,
	};
	mod.receiveMessages(ctx);
	return { ctx, handlers };
}

test('sendMessage resolves on ack keep:false, awaits res on ack keep:true, and exits immediately when post fails', async () => {
	const bgPeer = { ctx: 'bg-1', kind: 'background', m: true };
	const peers = new Map([['bg-1', bgPeer]]);

	const { ctx, handlers } = makeSenderCtx(peers, (packet) => {
		if (packet.t !== 'msg') return true;
		const payload = JSON.parse(packet.json);
		if (payload.mode === 'fail-post') return false;
		if (payload.mode === 'no-reply') {
			setTimeout(() => {
				handlers.get('ack')({
					t: 'ack',
					id: packet.id,
					to: ctx.id,
					ctx: 'bg-1',
					keep: false,
				});
			}, 0);
		} else if (payload.mode === 'async-reply') {
			setTimeout(() => {
				handlers.get('ack')({
					t: 'ack',
					id: packet.id,
					to: ctx.id,
					ctx: 'bg-1',
					keep: true,
				});
				setTimeout(() => {
					handlers.get('res')({
						t: 'res',
						id: packet.id,
						to: ctx.id,
						has: true,
						json: JSON.stringify({ ok: true, n: 7 }),
					});
				}, 5);
			}, 0);
		}
		return true;
	});
	assert.equal(
		await mod.sendMessage(ctx, { kind: 'ext' }, { mode: 'fail-post' }),
		undefined,
	);
	assert.equal(
		await mod.sendMessage(ctx, { kind: 'ext' }, { mode: 'no-reply' }),
		undefined,
	);
	assert.deepEqual(
		await mod.sendMessage(ctx, { kind: 'ext' }, { mode: 'async-reply' }),
		{ ok: true, n: 7 },
	);
});
