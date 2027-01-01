import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					settledSends,
					acknowledgedSends,
				} from './src/transport/socketSends.ts';
				export {
					Saturation,
					errorText,
				} from './src/transport/shards.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('socketSends: acknowledgedSends fires in order for sync, async, and failing sends', async () => {
	const { acknowledgedSends } = await loadModules();
	const acks = [];
	let resolveFirst;
	let call = 0;

	const wrapped = acknowledgedSends(
		() => {
			call++;
			if (call === 1) {
				return new Promise((r) => {
					resolveFirst = r;
				});
			}
			if (call === 2) return Promise.reject(new Error('send failed'));
			if (call === 3) throw new Error('sync throw');
			return undefined;
		},
		() => acks.push(acks.length + 1),
	);

	wrapped('a');
	wrapped('b');
	wrapped('c');
	assert.deepEqual(acks, []);

	resolveFirst();
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(acks, [1, 2, 3]);

	// Once idle, a synchronous non-thenable send acknowledges immediately
	wrapped('d');
	assert.deepEqual(acks, [1, 2, 3, 4]);
});

test('socketSends: settledSends serializes sends on epoxy-like client and passes others through', async () => {
	const { settledSends } = await loadModules();

	class PlainTransport {
		connect() {
			return [() => 'plain', () => {}];
		}
	}
	const WrappedPlain = settledSends(PlainTransport);
	const [plainSend] = new WrappedPlain().connect();
	assert.equal(plainSend('x'), 'plain');

	const events = [];
	let releaseFirst;
	class EpoxyLike {
		client = {
			connect_websocket: () =>
				Promise.resolve({
					send: (data) => {
						events.push(`start:${data}`);
						if (data === '1') {
							return new Promise((r) => {
								releaseFirst = () => {
									events.push('end:1');
									r();
								};
							});
						}
						events.push(`end:${data}`);
						return Promise.resolve();
					},
					close: async (code, reason) => {
						events.push(`close:${code}:${reason}`);
					},
				}),
		};
		connect() {
			void this.client.connect_websocket();
			return [() => {}, () => {}];
		}
	}
	const WrappedEpoxy = settledSends(EpoxyLike);
	const [send, close] = new WrappedEpoxy().connect();
	const p1 = send('1');
	const p2 = send('2');
	close(1000, 'bye');
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(events, ['start:1']);
	releaseFirst();
	await Promise.all([p1, p2]);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(events, [
		'start:1',
		'end:1',
		'start:2',
		'end:2',
		'close:1000:bye',
	]);
});

test('shards: Saturation initializes cleanly and errorText handles non-Error values', async () => {
	const { Saturation, errorText } = await loadModules();
	const sat = new Saturation(() => {});
	assert.equal(sat.saturated, false);
	assert.equal(sat.lag, 0);
	assert.equal(errorText({ message: 'msg' }), 'msg');
	assert.equal(errorText(404), '404');
});
