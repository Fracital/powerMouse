import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualSourceBufferList,
				VirtualEventSource,
				registerMediaSourceObjectUrl,
				resolveMediaSourceByUrl,
			} from './src/vdom/WorkerGraphicsMediaApis.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/WorkerGraphicsMediaApis.ts SourceBufferList and EventSource behavioral', () => {
	test('VirtualSourceBufferList tracks indexed items, iterates, fires add/remove events, and registers MSE URLs', async () => {
		const {
			VirtualSourceBufferList,
			registerMediaSourceObjectUrl,
			resolveMediaSourceByUrl,
		} = await loadModules();

		const list = new VirtualSourceBufferList();
		const events = [];
		list.onaddsourcebuffer = (ev) => events.push(ev.type);
		list.onremovesourcebuffer = (ev) => events.push(ev.type);

		const a = { id: 'a' };
		const b = { id: 'b' };
		list._add(a);
		list._add(b);
		assert.equal(list.length, 2);
		assert.equal(list[0], a);
		assert.equal(list[1], b);
		assert.deepEqual([...list], [a, b]);

		assert.equal(list._remove(a), true);
		assert.equal(list._remove(a), false);
		assert.equal(list.length, 1);
		assert.equal(list[0], b);
		assert.equal(list[1], undefined);
		assert.deepEqual(events, [
			'addsourcebuffer',
			'addsourcebuffer',
			'removesourcebuffer',
		]);

		const ms = { readyState: 'closed' };
		const mseUrl = 'blob:https://app.example/mse-1';
		registerMediaSourceObjectUrl(ms, mseUrl);
		assert.equal(resolveMediaSourceByUrl(mseUrl), ms);
		assert.equal(resolveMediaSourceByUrl('blob:missing'), undefined);
	});

	test('VirtualEventSource resolves URL, parses SSE frames, and stops cleanly on close', async () => {
		const { VirtualEventSource } = await loadModules();
		const encoder = new TextEncoder();
		let closeNotified = 0;

		const fakeFetch = async () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(
							encoder.encode('id: 7\ndata: hello\ndata: world\n\n'),
						);
						controller.enqueue(encoder.encode('event: ping\ndata: ok\n\n'));
						controller.close();
					},
				}),
				{
					status: 200,
					headers: { 'content-type': 'text/event-stream' },
				},
			);

		const es = new VirtualEventSource(
			'/events',
			{ withCredentials: true },
			'https://app.example/app/',
			'https://app.example',
			fakeFetch,
			() => {
				closeNotified++;
			},
		);
		assert.equal(es.url, 'https://app.example/events');
		assert.equal(es.withCredentials, true);

		const got = [];
		await new Promise((resolve) => {
			es.addEventListener('message', (ev) => {
				got.push({ type: 'message', data: ev.data, id: ev.lastEventId });
			});
			es.addEventListener('ping', (ev) => {
				got.push({ type: 'ping', data: ev.data });
				es.close();
				es.close(); // idempotent
				resolve();
			});
		});

		assert.deepEqual(got, [
			{ type: 'message', data: 'hello\nworld', id: '7' },
			{ type: 'ping', data: 'ok' },
		]);
		assert.equal(es.readyState, 2);
		assert.equal(closeNotified, 1);
	});
});
