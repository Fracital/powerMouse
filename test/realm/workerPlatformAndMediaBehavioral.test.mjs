import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualMessageChannel,
					rewriteModuleWorkerSpecifiers,
					discoverModuleWorkerDependencies,
					discoverClassicWorkerImportScripts,
				} from './src/vdom/WorkerPlatformApis.ts';
				export {
					registerMediaSourceObjectUrl,
					resolveMediaSourceByUrl,
					VirtualMediaSource,
					VirtualEventSource,
				} from './src/vdom/WorkerGraphicsMediaApis.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualMessageChannel queues before start, delivers in order, and stops on close', async () => {
	const { VirtualMessageChannel } = await loadModules();
	const ch = new VirtualMessageChannel();
	const received = [];

	ch.port1.postMessage('first');
	ch.port1.postMessage('second');
	ch.port2.onmessage = (ev) => {
		received.push(ev.data);
	};

	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual(received, ['first', 'second']);

	ch.port1.close();
	ch.port2.close();
	ch.port1.postMessage('dropped');
	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual(received, ['first', 'second']);
});

test('worker specifier rewrite and dependency discovery handle static, dynamic, and importScripts calls', async () => {
	const {
		rewriteModuleWorkerSpecifiers,
		discoverModuleWorkerDependencies,
		discoverClassicWorkerImportScripts,
	} = await loadModules();

	const src = `
		import a from './a.js';
		import './b.js';
		const c = await import('./c.js');
	`;
	const deps = discoverModuleWorkerDependencies(
		src,
		'https://example.test/dir/worker.js',
	);
	assert.ok(deps.includes('https://example.test/dir/a.js'));
	assert.ok(deps.includes('https://example.test/dir/b.js'));
	assert.ok(deps.includes('https://example.test/dir/c.js'));

	const rewritten = rewriteModuleWorkerSpecifiers(
		src,
		'https://example.test/dir/worker.js',
		(spec) => (spec === './a.js' ? 'blob:https://example.test/1' : null),
	);
	assert.ok(rewritten.includes('blob:https://example.test/1'));

	const classic = discoverClassicWorkerImportScripts(
		`importScripts('one.js', './two.js');`,
		'https://example.test/w/main.js',
	);
	assert.deepEqual(classic, [
		'https://example.test/w/one.js',
		'https://example.test/w/two.js',
	]);
});

test('MSE object URL registry handles __proto__ safely and VirtualEventSource flushes split UTF-8 SSE chunks', async () => {
	const {
		registerMediaSourceObjectUrl,
		resolveMediaSourceByUrl,
		VirtualMediaSource,
		VirtualEventSource,
	} = await loadModules();

	const ms = new VirtualMediaSource();
	assert.equal(ms.readyState, 'closed');
	assert.equal(VirtualMediaSource.isTypeSupported(''), false);

	registerMediaSourceObjectUrl(ms, '__proto__');
	assert.equal(resolveMediaSourceByUrl('__proto__'), ms);
	assert.equal(resolveMediaSourceByUrl('toString'), undefined);

	const payloadBytes = new TextEncoder().encode('data: hi-\u20ac\n\n');
	const splitAt = payloadBytes.length - 3; // mid-UTF-8 euro sign
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(payloadBytes.subarray(0, splitAt));
			controller.enqueue(payloadBytes.subarray(splitAt));
			controller.close();
		},
	});
	const fakeFetch = async () =>
		new Response(stream, {
			status: 200,
			headers: { 'content-type': 'text/event-stream' },
		});

	const messages = [];
	const es = new VirtualEventSource(
		'https://example.test/events',
		{},
		'https://example.test/',
		'https://example.test',
		fakeFetch,
	);
	await new Promise((resolve) => {
		es.onmessage = (ev) => {
			messages.push(ev.data);
			es.close();
			resolve();
		};
		setTimeout(resolve, 200);
	});
	es.close();
	assert.deepEqual(messages, ['hi-\u20ac']);
});
