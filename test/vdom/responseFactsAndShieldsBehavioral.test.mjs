import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

test('responseFacts: parses protocols, connection timings, and marker round-trips', async () => {
	const mod = await bundleAndImport('src/transport/responseFacts.ts');
	assert.equal(mod.chromeProtocol('2'), 'h2');
	assert.equal(mod.chromeProtocol('HTTP/2.0'), 'h2');
	assert.equal(mod.chromeProtocol('1.1'), 'http/1.1');
	assert.equal(mod.chromeProtocol(' HTTP/1.0 '), 'http/1.0');
	assert.equal(mod.chromeProtocol('0.9'), 'http/0.9');
	assert.equal(mod.chromeProtocol('3'), 'h3');
	assert.equal(mod.chromeProtocol('h3'), 'h3');
	assert.equal(mod.chromeProtocol('spdy'), null);
	assert.equal(mod.chromeProtocol(2), null);

	const times = mod.connectionTimes({
		reused: false,
		dnsStart: 1.24,
		dnsEnd: 5.56,
		connectStart: -1,
		secureStart: NaN,
		connectEnd: 12.1,
		requestStart: 15.0,
	});
	assert.deepEqual(times, {
		reused: false,
		dnsStart: 1.24,
		dnsEnd: 5.56,
		connectEnd: 12.1,
		requestStart: 15,
	});
	assert.equal(mod.connectionTimes(null), null);
	assert.equal(mod.connectionTimes({ reused: 'yes' }), null);

	assert.deepEqual(mod.laterConnection(times, 10), {
		reused: false,
		dnsStart: 11.24,
		dnsEnd: 5.56 + 10,
		connectEnd: 22.1,
		requestStart: 25,
	});

	const mark = mod.connectionMark(times);
	assert.equal(mark, '1.2_5.6_x_x_12.1_15');
	assert.deepEqual(mod.readConnectionMark(mark), {
		reused: false,
		dnsStart: 1.2,
		dnsEnd: 5.6,
		connectEnd: 12.1,
		requestStart: 15,
	});
	assert.equal(
		mod.connectionMark({ reused: true, requestStart: 3.46 }),
		'r_3.5',
	);
	assert.deepEqual(mod.readConnectionMark('r_3.5'), {
		reused: true,
		requestStart: 3.5,
	});
	assert.deepEqual(mod.readConnectionMark('r_x'), { reused: true });
	assert.equal(mod.readConnectionMark('r_1_2'), null);
	assert.equal(mod.readConnectionMark('1_2_3'), null);
});

test('responseFacts: preserves non-enumerable encodedBytes and wraps transports with notingFacts', async () => {
	const mod = await bundleAndImport('src/transport/responseFacts.ts');
	const countFn = () => 1234;
	const headers = [['content-type', 'text/plain']];
	const raw = { status: 200, headers, httpVersion: '2' };
	Object.defineProperty(raw, 'encodedBytes', {
		value: countFn,
		enumerable: false,
	});

	assert.equal(mod.encodedBytesOf(raw), countFn);
	const [stripped, extracted] = mod.withoutEncodedBytes(raw);
	assert.equal(extracted, countFn);
	assert.equal('encodedBytes' in stripped, false);

	const changed = mod.changedResponse(raw, { status: 201 });
	assert.equal(changed.status, 201);
	assert.equal(mod.encodedBytesOf(changed), countFn);
	assert.equal(
		Object.getOwnPropertyDescriptor(changed, 'encodedBytes')?.enumerable,
		false,
	);

	class FakeTransport {
		#label = 'ok';
		helper() {
			return this.#label;
		}
		async request() {
			return raw;
		}
	}
	const wrapped = mod.notingFacts(new FakeTransport());
	assert.equal(wrapped.helper(), 'ok');
	const res = await wrapped.request();
	assert.equal(res, raw);
	const facts = mod.factsOf(headers);
	assert.equal(facts.protocol, 'h2');
	assert.equal(facts.connection, null);
	assert.equal(facts.encodedBytes, countFn);
});

test('controller/shields: manages normalized per-host state, push, onChange, and replace', async () => {
	const mod = await bundleAndImport('src/controller/shields.ts');
	assert.equal(mod.DEFAULT_SHIELDS.enabled, true);
	assert.equal(mod.DEFAULT_SHIELDS.blockScripts, false);

	const pushes = [];
	const changes = [];
	const shields = mod.createShields(
		(list) => pushes.push(list),
		(host, state) => changes.push([host, state]),
	);

	assert.equal(shields.has('Example.COM'), false);
	assert.deepEqual(shields.get('Example.COM'), {
		...mod.DEFAULT_SHIELDS,
		host: 'example.com',
	});

	const updated = shields.set('Example.COM', { blockScripts: true });
	assert.equal(updated.host, 'example.com');
	assert.equal(updated.blockScripts, true);
	assert.equal(updated.enabled, true);
	assert.equal(shields.has('example.com'), true);
	assert.equal(pushes.length, 1);
	assert.equal(changes.length, 1);
	assert.equal(changes[0][0], 'example.com');

	shields.replace([
		null,
		{ host: '' },
		{ host: 'Site.TEST', mode: 'aggressive' },
	]);
	assert.equal(shields.has('example.com'), false);
	assert.equal(shields.has('site.test'), true);
	assert.equal(shields.all().length, 1);
	assert.equal(shields.get('site.test').mode, 'aggressive');
	assert.equal(shields.get('site.test').cookies, 'third-party');
	assert.equal(pushes.length, 2);
});
