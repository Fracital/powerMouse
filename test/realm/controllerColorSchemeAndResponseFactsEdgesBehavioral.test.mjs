import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { frameColorScheme, schemeOf } from './src/controller/colorScheme.ts';
				export {
					chromeProtocol,
					connectionTimes,
					laterConnection,
					withoutEncodedBytes,
					changedResponse,
					noteFacts,
					factsOf,
					notingFacts,
					connectionMark,
					readConnectionMark,
				} from './src/transport/responseFacts.ts';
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

test('colorScheme: frameColorScheme checks inner matchMedia, computed colorScheme, and schemeOf', async () => {
	const { frameColorScheme, schemeOf } = await loadModules();
	assert.equal(schemeOf('dark'), 'dark');
	assert.equal(schemeOf('light'), 'light');
	assert.equal(schemeOf('auto'), undefined);

	const makeEl = (styleScheme, parentDark, innerThrows = true) => {
		const el = {
			ownerDocument: {
				defaultView: {
					getComputedStyle: () => ({ colorScheme: styleScheme }),
					matchMedia: () => ({ matches: parentDark }),
				},
			},
		};
		Object.defineProperty(el, 'contentWindow', {
			get() {
				if (innerThrows) throw new Error('cross-origin');
				return {};
			},
		});
		return el;
	};

	assert.equal(frameColorScheme(makeEl('dark', false)), 'dark');
	assert.equal(frameColorScheme(makeEl('light', true)), 'light');
	assert.equal(frameColorScheme(makeEl('light dark', true)), 'dark');
	assert.equal(frameColorScheme(makeEl('normal', false)), 'light');
	assert.equal(frameColorScheme(makeEl('DARK only', false)), 'dark');
});

test('responseFacts: chromeProtocol, connectionMark round-trip, changedResponse, and notingFacts', async () => {
	const {
		chromeProtocol,
		connectionTimes,
		laterConnection,
		withoutEncodedBytes,
		changedResponse,
		factsOf,
		notingFacts,
		connectionMark,
		readConnectionMark,
	} = await loadModules();

	assert.equal(chromeProtocol('2'), 'h2');
	assert.equal(chromeProtocol('HTTP/1.0'), 'http/1.0');
	assert.equal(chromeProtocol('h3'), 'h3');
	assert.equal(chromeProtocol('ftp'), null);

	const times = connectionTimes({
		reused: false,
		dnsStart: 1.24,
		dnsEnd: 2.5,
		connectEnd: 10,
		requestStart: 12.1,
		bad: -1,
	});
	assert.deepEqual(laterConnection(times, 5), {
		reused: false,
		dnsStart: 6.24,
		dnsEnd: 7.5,
		connectEnd: 15,
		requestStart: 17.1,
	});
	assert.equal(connectionMark({ reused: true, requestStart: 4.56 }), 'r_4.6');
	assert.deepEqual(readConnectionMark('r_4.6'), {
		reused: true,
		requestStart: 4.6,
	});
	assert.deepEqual(readConnectionMark('1.2_2.5_x_x_10_12.1'), {
		reused: false,
		dnsStart: 1.2,
		dnsEnd: 2.5,
		connectEnd: 10,
		requestStart: 12.1,
	});
	assert.equal(readConnectionMark('r_1_2'), null);

	const headers = [['x-a', '1']];
	const fn = () => 123;
	const res = { status: 200, headers, httpVersion: '2', connection: times };
	Object.defineProperty(res, 'encodedBytes', { value: fn, enumerable: false });

	const copied = changedResponse(res, { status: 206 });
	assert.equal(copied.status, 206);
	assert.equal(copied.encodedBytes, fn);
	const [stripped, extracted] = withoutEncodedBytes(copied);
	assert.equal(extracted, fn);
	assert.equal('encodedBytes' in stripped, false);

	const wrapped = notingFacts({
		ready: true,
		request: async () => res,
	});
	await wrapped.request(
		new URL('https://a.example/'),
		'GET',
		null,
		[],
		undefined,
	);
	const facts = factsOf(headers);
	assert.equal(facts?.protocol, 'h2');
	assert.equal(facts?.encodedBytes, fn);
});
