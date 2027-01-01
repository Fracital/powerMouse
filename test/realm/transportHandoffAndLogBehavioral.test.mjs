import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('HandoffTransport replays safe bodyless requests on handover and tracks settled/requeue', async () => {
	const {
		default: HandoffTransport,
		CONTROLLER_REPLACED,
		CONTROLLER_RETIRED,
	} = loadTs('src/transport/HandoffTransport.ts');

	const url = new URL('https://example.com/resource');
	const okResp = {
		status: 200,
		statusText: 'OK',
		headers: [],
		body: null,
	};

	const requeueCalls = [];
	const remote = {
		ready: true,
		init: async () => {},
		close: () => {},
		requeue: (id, op) => requeueCalls.push(['remote', id, op]),
		request: async () => {
			throw new Error(CONTROLLER_REPLACED);
		},
		connect: () => [() => {}, () => {}],
	};

	const successorRequests = [];
	const successor = {
		ready: false,
		init: async () => {
			successor.ready = true;
		},
		requeue: (id, op) => requeueCalls.push(['successor', id, op]),
		request: async (_u, method, body) => {
			successorRequests.push([method, body]);
			return okResp;
		},
	};

	const ht = new HandoffTransport(remote, async () => successor);
	assert.equal(await ht.request(url, 'get', null, [], undefined), okResp);
	assert.equal(await ht.request(url, 'HEAD', null, [], undefined), okResp);
	assert.equal(
		await ht.request(url, 'options', undefined, [], undefined),
		okResp,
	);
	assert.deepEqual(successorRequests, [
		['get', null],
		['HEAD', null],
		['options', undefined],
	]);

	ht.requeue('req-1', 'raise');
	assert.deepEqual(requeueCalls, [
		['remote', 'req-1', 'raise'],
		['successor', 'req-1', 'raise'],
	]);

	await assert.rejects(
		() => ht.request(url, 'POST', null, [], undefined),
		new RegExp(CONTROLLER_REPLACED),
	);
	await assert.rejects(
		() => ht.request(url, 'GET', 'body', [], undefined),
		new RegExp(CONTROLLER_REPLACED),
	);

	const controller = new AbortController();
	controller.abort();
	await assert.rejects(
		() => ht.request(url, 'GET', null, [], controller.signal),
		new RegExp(CONTROLLER_REPLACED),
	);

	const retired = {
		...remote,
		request: async () => {
			throw new Error(CONTROLLER_RETIRED);
		},
	};
	const htNoSuccessor = new HandoffTransport(retired, async () => undefined);
	await assert.rejects(
		() => htNoSuccessor.request(url, 'GET', null, [], undefined),
		new RegExp(CONTROLLER_RETIRED),
	);

	const otherErr = {
		...remote,
		request: async () => {
			throw new Error('network reset');
		},
	};
	const htOther = new HandoffTransport(otherErr, async () => successor);
	await assert.rejects(
		() => htOther.request(url, 'GET', null, [], undefined),
		/network reset/,
	);

	let openCb;
	const wsRemote = {
		...remote,
		connect: (_u, _p, _h, onopen) => {
			openCb = onopen;
			return [() => {}, () => {}];
		},
	};
	const htWs = new HandoffTransport(wsRemote, async () => undefined);
	htWs.connect(
		url,
		[],
		[],
		() => {},
		() => {},
		() => {},
		() => {},
	);
	let settled = false;
	const wait = htWs.settled().then(() => {
		settled = true;
	});
	await Promise.resolve();
	assert.equal(settled, false);
	openCb('', '');
	await wait;
	assert.equal(settled, true);
});

test('transportLog formats notes, rides, and connection lines', () => {
	const {
		connectionLine,
		logTransport,
		relayNote,
		rideOf,
		watchTransportNotes,
		wispNote,
	} = loadTs('src/transport/transportLog.ts');

	const notes = [];
	const unwatch = watchTransportNotes((n) => notes.push(n));
	const unwatchBad = watchTransportNotes(() => {
		throw new Error('listener boom');
	});

	wispNote('info', 'connected');
	logTransport('opening');
	logTransport('[wt] ready');
	relayNote({ level: 'warn', text: '[wisp] dropped', verbose: true });
	relayNote(null);

	unwatchBad();
	unwatch();
	wispNote('info', 'ignored after unwatch');

	assert.deepEqual(notes, [
		{ level: 'info', text: '[wisp] connected' },
		{ level: 'info', text: '[net] opening', verbose: true },
		{ level: 'info', text: '[wt] ready', verbose: true },
		{ level: 'warn', text: '[wisp] dropped', verbose: true },
	]);

	const wtTransport = { base: { base: { carrier: 'webtransport' } } };
	const wsTransport = { base: { carrier: 'websocket' } };
	const otherTransport = { base: {} };

	assert.equal(rideOf(wtTransport, true), 'on WebTransport (QUIC datagrams)');
	assert.equal(
		rideOf(wtTransport, false),
		"on WebTransport (the session's QUIC stream)",
	);
	assert.equal(rideOf(wsTransport, false), 'on the WebSocket (TCP)');
	assert.equal(
		rideOf(otherTransport, false),
		"on the transport's own connection to its relay",
	);

	assert.equal(
		connectionLine(wtTransport, '3', 'https://a.test', 'p1', 'anonymous', 2),
		'HTTP/3 to https://a.test, connection 2: QUIC over a Wisp UDP stream, on WebTransport (QUIC datagrams); partition p1, without credentials',
	);
	assert.equal(
		connectionLine(wsTransport, '2', 'https://a.test', '', 'include', 1),
		'HTTP/2 to https://a.test: TLS over a Wisp TCP stream, on the WebSocket (TCP)',
	);
	assert.equal(
		connectionLine(otherTransport, undefined, 'http://a.test', 'p2', 'include'),
		"HTTP (version not reported) to http://a.test: a Wisp TCP stream, on the transport's own connection to its relay; partition p2",
	);
});
