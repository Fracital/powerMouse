import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { RafLoopDetector } from './src/vdom/smartOffload.ts';
				export {
					getRemoteSessionId,
					RemoteWorkerClient,
				} from './src/vdom/remoteWorkerClient.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('RafLoopDetector triggers once after threshold and duration, resets on gap, and supports reset/clear', async () => {
	const { RafLoopDetector } = await loadModules();
	const detector = new RafLoopDetector(1500, 5, 200, 100);

	// 4 frames across 200ms: below threshold
	for (let i = 0; i < 4; i++) {
		const r = detector.recordRaf('tab1', 1000 + i * 50);
		assert.equal(r.triggered, false);
	}
	// 5th frame at 1150ms (duration 150ms < 200ms): not triggered yet
	assert.equal(detector.recordRaf('tab1', 1150).triggered, false);
	// 6th frame at 1200ms (duration 200ms >= 200ms, frameCount 6 >= 5): triggers
	const hit = detector.recordRaf('tab1', 1200);
	assert.equal(hit.triggered, true);
	assert.equal(hit.frameCount, 6);
	assert.equal(hit.durationMs, 200);
	// Subsequent frame does not re-trigger
	assert.equal(detector.recordRaf('tab1', 1250).triggered, false);

	// Gap > maxGapMs resets streak on a new tab
	assert.equal(detector.recordRaf('tab2', 1000).triggered, false);
	const afterGap = detector.recordRaf('tab2', 1500);
	assert.equal(afterGap.triggered, false);
	assert.equal(afterGap.frameCount, 1);
	assert.equal(afterGap.durationMs, 0);

	// reset() allows tab1 to trigger again
	detector.reset('tab1');
	for (let i = 0; i < 4; i++) {
		assert.equal(detector.recordRaf('tab1', 2000 + i * 60).triggered, false);
	}
	assert.equal(detector.recordRaf('tab1', 2240).triggered, true);

	// clear() clears all tabs
	detector.clear();
	assert.equal(detector.recordRaf('tab1', 3000).frameCount, 1);
});

test('RemoteWorkerClient builds ws URL, buffers until open, skips offscreen, forwards messages, and reports close', async () => {
	const { getRemoteSessionId, RemoteWorkerClient } = await loadModules();

	const sid = getRemoteSessionId();
	assert.match(sid, /^[a-zA-Z0-9._-]{4,128}$/);
	assert.equal(getRemoteSessionId(), sid);

	const sockets = [];
	class FakeWebSocket extends EventTarget {
		static OPEN = 1;
		constructor(url) {
			super();
			this.url = url;
			this.readyState = 0;
			this.binaryType = '';
			this.sent = [];
			sockets.push(this);
		}
		send(data) {
			this.sent.push(data);
		}
		close() {
			this.readyState = 3;
		}
	}

	const client = new RemoteWorkerClient('https://edge.test/_rw', {
		sessionId: 'sess-1234',
		WebSocketImpl: FakeWebSocket,
	});
	const lastWs = sockets[0];
	assert.equal(client.url, 'wss://edge.test/_rw?session=sess-1234');
	assert.equal(client.isAlive, true);

	// Messages posted while connecting are buffered; offscreen transfers are skipped
	const buf = new ArrayBuffer(4);
	client.postMessage(buf);
	client.postMessage({ offscreen: {} });
	client.postMessage({ type: 'PING' });
	assert.equal(lastWs.sent.length, 0);

	// Opening flushes buffered messages in order
	lastWs.readyState = 1;
	lastWs.dispatchEvent(new Event('open'));
	assert.equal(lastWs.sent.length, 2);
	assert.equal(lastWs.sent[0], buf);
	assert.equal(JSON.parse(lastWs.sent[1]).type, 'PING');

	// Incoming messages are wrapped with siteKey/data/message/ports
	const got = [];
	client.onmessage = (ev) => got.push(ev);
	const msgEv = new Event('message');
	msgEv.data = 'hello';
	lastWs.dispatchEvent(msgEv);
	assert.equal(got.length, 1);
	assert.equal(got[0].siteKey, '');
	assert.equal(got[0].data, 'hello');
	assert.equal(got[0].message, 'hello');
	assert.deepEqual(got[0].ports, []);

	// Close transitions isAlive to false and emits an error event
	const errors = [];
	client.onerror = (ev) => errors.push(ev);
	const closeEv = new Event('close');
	closeEv.code = 1006;
	closeEv.reason = 'drop';
	lastWs.dispatchEvent(closeEv);
	assert.equal(client.isAlive, false);
	assert.equal(errors.length, 1);
	assert.match(errors[0].message, /1006/);
	assert.match(errors[0].message, /drop/);
});
