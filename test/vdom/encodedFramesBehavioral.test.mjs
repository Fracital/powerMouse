import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEncodedFrames() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/encodedFrames.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

function makeFakePort() {
	const listeners = [];
	const sent = [];
	return {
		_listeners: listeners,
		sent,
		peer: null,
		start() {},
		close() {
			this.closed = true;
		},
		postMessage(message, transfer) {
			sent.push({ message, transfer });
			if (this.peer) {
				this.peer.emit(message);
			}
		},
		emit(data) {
			const event = { isTrusted: true, _data: data, data, ports: [] };
			for (const fn of listeners) fn(event);
		},
	};
}

function makeEnvironment(timeOrigin = 1000) {
	class FakeAudioFrame {
		constructor() {}
		get data() {
			return null;
		}
		set data(_v) {}
		get timestamp() {
			return 0;
		}
		get type() {
			return undefined;
		}
		getMetadata() {
			return {};
		}
		toString() {
			return 'native-audio';
		}
	}
	class FakeVideoFrame {
		constructor() {}
		get data() {
			return null;
		}
		set data(_v) {}
		get timestamp() {
			return 0;
		}
		get type() {
			return undefined;
		}
		getMetadata() {
			return {};
		}
		toString() {
			return 'native-video';
		}
	}
	class FakeMessagePort {
		postMessage(message, transfer) {
			if (this.sent) this.sent.push({ message, transfer });
			if (this.peer) this.peer.emit(message);
		}
		start() {}
		close() {
			this.closed = true;
		}
	}
	class FakeMessageChannel {
		constructor() {
			const p1 = makeFakePort();
			const p2 = makeFakePort();
			p1.peer = p2;
			p2.peer = p1;
			this._p1 = p1;
			this._p2 = p2;
		}
		get port1() {
			return this._p1;
		}
		get port2() {
			return this._p2;
		}
	}
	class FakeMessageEvent {
		get data() {
			return this._data;
		}
		get ports() {
			return this._ports ?? [];
		}
	}
	class FakeEventTarget {
		addEventListener(type, fn) {
			if (type === 'message' && this._listeners) {
				this._listeners.push(fn);
			}
		}
	}
	class FakePerformance {
		get timeOrigin() {
			return timeOrigin;
		}
	}
	const performance = new FakePerformance();
	const natives = {
		RTCEncodedAudioFrame: FakeAudioFrame,
		RTCEncodedVideoFrame: FakeVideoFrame,
		ReadableStream,
		WritableStream,
		ReadableStreamDefaultController,
		ReadableStreamDefaultReader,
		WritableStreamDefaultWriter,
		MessageChannel: FakeMessageChannel,
		MessagePort: FakeMessagePort,
		MessageEvent: FakeMessageEvent,
		EventTarget: FakeEventTarget,
		Object,
		ArrayBuffer,
		Array,
		Map,
		Set,
		TypeError,
		DOMException,
		Promise,
		performance,
		Performance: FakePerformance,
	};
	const globalObj = {
		RTCEncodedAudioFrame: FakeAudioFrame,
		RTCEncodedVideoFrame: FakeVideoFrame,
		structuredClone: (value) => structuredClone(value),
	};
	const wrapFunction = (fn, wrap, construct) => {
		if (construct) {
			const wrapper = function (...args) {
				return wrap(fn, this, args, new.target);
			};
			wrapper.prototype = fn.prototype;
			return wrapper;
		}
		return function (...args) {
			return wrap(fn, this, args);
		};
	};
	return { globalObj, natives, wrapFunction };
}

test('frameRealm returns null without RTCEncodedAudioFrame', async () => {
	const { frameRealm } = await loadEncodedFrames();
	assert.equal(
		frameRealm({}, {}, (fn) => fn),
		null,
	);
});

test('frameRealm handles streams, frame members, original draining, and window wrapping', async () => {
	const { frameRealm, FRAME_MARK } = await loadEncodedFrames();
	const { globalObj, natives, wrapFunction } = makeEnvironment(1000);
	const realm = frameRealm(globalObj, natives, wrapFunction);
	assert.ok(realm);

	const port = makeFakePort();
	const { readable, writable } = realm.streams(port);
	const reader = readable.getReader();
	const writer = writable.getWriter();

	const payload = new Uint8Array([1, 2, 3, 4]).buffer;
	port.emit({
		kind: 'audio',
		data: payload,
		meta: {
			captureTime: 1250,
			contributingSources: [7, 9],
			mimeType: 'audio/opus',
			payloadType: 111,
			rtpTimestamp: 480,
			synchronizationSource: 42,
			audioLevel: 0.5,
			sequenceNumber: 1,
		},
		back: 'tok-a',
	});

	const { value: audio } = await reader.read();
	assert.equal(audio.timestamp, 480);
	assert.equal(audio.data.byteLength, 4);
	assert.equal(
		audio.toString(),
		'RTCEncodedAudioFrame{rtpTimestamp: 480, size: 4}',
	);
	const meta = audio.getMetadata();
	assert.equal(meta.captureTime, 250);
	assert.deepEqual(meta.contributingSources, [7, 9]);
	assert.notEqual(
		meta.contributingSources,
		audio.getMetadata().contributingSources,
	);

	// Setting data to a non-ArrayBuffer throws TypeError.
	assert.throws(() => {
		audio.data = 'bad';
	}, TypeError);

	// A copy keeps its bytes when written; the original is emptied.
	const copy = new globalObj.RTCEncodedAudioFrame(audio, {
		metadata: {
			synchronizationSource: 42,
			contributingSources: [7, 9],
			sequenceNumber: 1,
			rtpTimestamp: -1,
			audioLevel: 0.25,
		},
	});
	assert.equal(copy.timestamp, 4294967295);
	assert.ok(
		copy.getMetadata().audioLevel > 0.2 && copy.getMetadata().audioLevel < 0.3,
	);

	await writer.write(copy);
	assert.equal(copy.data.byteLength, 4);
	await writer.write(audio);
	assert.equal(audio.data.byteLength, 0);
	assert.equal(port.sent.length, 2);

	// Invalid audio copy metadata throws InvalidModificationError.
	assert.throws(
		() =>
			new globalObj.RTCEncodedAudioFrame(copy, {
				metadata: { synchronizationSource: 99 },
			}),
		(err) => err.name === 'InvalidModificationError',
	);

	// window() returns null when no frame is present, 'error' cross-origin, and wrapped same-origin.
	assert.equal(realm.window({ plain: 1 }, [], true), null);
	assert.equal(realm.window(copy, [], false), 'error');
	const wrapped = realm.window({ f: copy }, [], true);
	assert.ok(wrapped);
	assert.equal(wrapped.data[FRAME_MARK], 'message');
	assert.equal(wrapped.data.message.f[FRAME_MARK], 'frame');
	assert.equal(wrapped.transfer.length, 1);

	// Video frame validation rejects missing members and bad dependencies.
	const vPayload = new Uint8Array([9, 8]).buffer;
	port.emit({
		kind: 'video',
		type: 'key',
		data: vPayload,
		meta: {
			contributingSources: [1],
			height: 480,
			payloadType: 96,
			receiveTime: 1500,
			rtpTimestamp: 90000,
			spatialIndex: 0,
			synchronizationSource: 77,
			temporalIndex: 0,
			width: 640,
		},
		back: 'tok-v',
	});
	const { value: video } = await reader.read();
	assert.equal(video.type, 'key');
	assert.equal(
		video.toString(),
		'RTCEncodedVideoFrame{rtpTimestamp: 90000, size: 2 bytes, type: key}',
	);
	assert.throws(
		() =>
			new globalObj.RTCEncodedVideoFrame(video, {
				metadata: { width: 640 },
			}),
		(err) => err.name === 'InvalidModificationError',
	);
	assert.throws(
		() =>
			new globalObj.RTCEncodedVideoFrame(video, {
				metadata: {
					contributingSources: [1],
					height: 480,
					payloadType: 96,
					rtpTimestamp: 90000,
					spatialIndex: 0,
					synchronizationSource: 77,
					temporalIndex: 0,
					width: 640,
					dependencies: [1],
				},
			}),
		(err) => err.name === 'InvalidModificationError',
	);
	const vCopy = new globalObj.RTCEncodedVideoFrame(video, {
		metadata: {
			contributingSources: [1],
			height: 480,
			payloadType: 96,
			rtpTimestamp: 90001,
			spatialIndex: 0,
			synchronizationSource: 77,
			temporalIndex: 0,
			width: 640,
			frameId: 5,
			dependencies: [1, 4],
		},
	});
	assert.equal(vCopy.timestamp, 90001);
	assert.equal(vCopy.getMetadata().receiveTime, undefined);
	assert.deepEqual(vCopy.getMetadata().dependencies, [1, 4]);
});
