import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('defaultRewriteWorkers caps Firefox and low-spec devices and clamps cores', async () => {
	const { defaultRewriteWorkers } = await loadModule(
		'src/controller/rewriteWorkers.ts',
	);
	const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
	const setNav = (value) => {
		Object.defineProperty(globalThis, 'navigator', {
			value,
			configurable: true,
		});
	};
	try {
		setNav(undefined);
		assert.equal(defaultRewriteWorkers(), 1);

		setNav({
			userAgent: 'Mozilla/5.0 Firefox/130.0',
			hardwareConcurrency: 16,
			deviceMemory: 16,
		});
		assert.equal(defaultRewriteWorkers(), 1);

		setNav({
			userAgent: 'Chrome/130',
			hardwareConcurrency: 2,
			deviceMemory: 8,
		});
		assert.equal(defaultRewriteWorkers(), 1);

		setNav({
			userAgent: 'Chrome/130',
			hardwareConcurrency: 8,
			deviceMemory: 2,
		});
		assert.equal(defaultRewriteWorkers(), 1);

		setNav({
			userAgent: 'Chrome/130',
			hardwareConcurrency: 4,
			deviceMemory: 8,
		});
		assert.equal(defaultRewriteWorkers(), 2);

		setNav({
			userAgent: 'Chrome/130',
			hardwareConcurrency: 6,
			deviceMemory: 8,
		});
		assert.equal(defaultRewriteWorkers(), 3);

		setNav({
			userAgent: 'Chrome/130',
			hardwareConcurrency: 16,
			deviceMemory: 16,
		});
		assert.equal(defaultRewriteWorkers(), 6);
	} finally {
		if (origNav) {
			Object.defineProperty(globalThis, 'navigator', origNav);
		}
	}
});

test('HandoffTransport replays idempotent GET without body after controller replacement', async () => {
	const { default: HandoffTransport } = await loadModule(
		'src/transport/HandoffTransport.ts',
	);
	let calls = 0;
	const first = {
		async request() {
			calls++;
			throw new Error('Controller replaced');
		},
		connect() {
			throw new Error('unused');
		},
		meta: { base: 'https://first.test' },
	};
	const second = {
		ready: true,
		async request(url, method) {
			calls++;
			return {
				status: 200,
				rawHeaders: [['x-method', method]],
				body: new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(url.href));
						controller.close();
					},
				}),
			};
		},
		connect() {
			throw new Error('unused');
		},
		meta: { base: 'https://second.test' },
	};
	const transport = new HandoffTransport(first, async () => second);
	const res = await transport.request(
		new URL('https://example.test/data'),
		'GET',
		null,
		[],
		undefined,
	);
	assert.equal(calls, 2);
	assert.equal(res.status, 200);

	calls = 0;
	await assert.rejects(
		() =>
			transport.request(
				new URL('https://example.test/data'),
				'POST',
				null,
				[],
				undefined,
			),
		/Controller replaced/,
	);
	assert.equal(calls, 1);
});
