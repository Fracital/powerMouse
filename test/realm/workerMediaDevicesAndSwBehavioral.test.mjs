import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualMediaDevices,
				VirtualServiceWorker,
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

const flushMicrotasks = () => new Promise((resolve) => queueMicrotask(resolve));

describe('src/vdom/WorkerGraphicsMediaApis.ts MediaDevices and ServiceWorker behavioral', () => {
	test('VirtualMediaDevices returns empty list, rejects capture calls, and reports supported constraints', async () => {
		const { VirtualMediaDevices } = await loadModules();
		const devices = new VirtualMediaDevices();

		assert.deepEqual(await devices.enumerateDevices(), []);
		await assert.rejects(
			() => devices.getUserMedia({ audio: true }),
			(err) => err.name === 'NotFoundError',
		);
		await assert.rejects(
			() => devices.getDisplayMedia({ video: true }),
			(err) => err.name === 'NotAllowedError',
		);

		const supported = devices.getSupportedConstraints();
		assert.equal(supported.echoCancellation, true);
		assert.equal(supported.width, true);
		assert.equal(supported.height, true);
	});

	test('VirtualServiceWorker transitions state, clones posted messages, forwards ports, and stops when redundant', async () => {
		const { VirtualServiceWorker } = await loadModules();
		const sw = new VirtualServiceWorker('https://app.example/sw.js');

		assert.equal(sw.scriptURL, 'https://app.example/sw.js');
		assert.equal(sw.state, 'parsed');

		const states = [];
		sw.addEventListener('statechange', () => {
			states.push(sw.state);
		});
		sw._setState('parsed'); // no-op
		sw._setState('activating');
		sw._setState('activated');
		assert.deepEqual(states, ['activating', 'activated']);

		const delivered = [];
		sw._deliverMessage = (data, ports) => {
			delivered.push({ data, portCount: ports.length });
		};
		const fakePort = { postMessage() {} };
		const msg = { count: 1 };
		sw.postMessage(msg, { transfer: [fakePort, 'ignore-me'] });
		msg.count = 99;
		await flushMicrotasks();

		assert.deepEqual(delivered, [{ data: { count: 1 }, portCount: 1 }]);

		sw._setState('redundant');
		sw.postMessage({ count: 2 });
		await flushMicrotasks();
		assert.equal(delivered.length, 1);
	});
});
