import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const {
	watchTransportNotes,
	wispNote,
	relayNote,
	logTransport,
	rideOf,
	connectionLine,
} = await loadModule('src/transport/transportLog.ts');

const { parseAltSvc, AltSvcCache } = await loadModule(
	'src/transport/http3/altSvc.ts',
);

describe('src/transport/transportLog', () => {
	test('delivers notes, isolates throwing listeners, and formats rideOf and connectionLine', () => {
		const notes = [];
		const unwatchBad = watchTransportNotes(() => {
			throw new Error('listener boom');
		});
		const unwatch = watchTransportNotes((note) => notes.push(note));
		try {
			wispNote('warn', 'lost');
			logTransport('opening');
			logTransport('[wt] ready');
			relayNote({ level: 'bad', text: 'relayed', verbose: true });

			assert.deepEqual(notes, [
				{ level: 'warn', text: '[wisp] lost' },
				{ level: 'info', text: '[net] opening', verbose: true },
				{ level: 'info', text: '[wt] ready', verbose: true },
				{ level: 'info', text: 'relayed', verbose: true },
			]);
		} finally {
			unwatchBad();
			unwatch();
		}

		const wt = { base: { carrier: 'webtransport' } };
		const ws = { carrier: 'websocket' };
		assert.equal(rideOf(wt, true), 'on WebTransport (QUIC datagrams)');
		assert.equal(
			rideOf(wt, false),
			"on WebTransport (the session's QUIC stream)",
		);
		assert.equal(rideOf(ws, false), 'on the WebSocket (TCP)');
		assert.equal(
			rideOf({}, false),
			"on the transport's own connection to its relay",
		);

		assert.equal(
			connectionLine(wt, '3', 'https://site.example', 'p1', 'anonymous', 2),
			'HTTP/3 to https://site.example, connection 2: QUIC over a Wisp UDP stream, on WebTransport (QUIC datagrams); partition p1, without credentials',
		);
		assert.equal(
			connectionLine(ws, '2', 'https://site.example', '', 'include'),
			'HTTP/2 to https://site.example: TLS over a Wisp TCP stream, on the WebSocket (TCP)',
		);
	});
});

describe('src/transport/http3/altSvc', () => {
	test('parses Alt-Svc values safely and tracks expiry in AltSvcCache', () => {
		assert.equal(parseAltSvc(' CLEAR ', 'site.example'), 'clear');
		assert.deepEqual(
			parseAltSvc('h3-29=":443", h3=":8443"; ma=120', 'site.example'),
			[{ port: 8443, maxAge: 120 }],
		);
		assert.equal(parseAltSvc('h3="evil.example:443"', 'site.example'), null);
		assert.deepEqual(
			parseAltSvc('h%33="SITE.EXAMPLE:443"; ma=60', 'site.example'),
			[{ port: 443, maxAge: 60 }],
		);

		let now = 1_000;
		const cache = new AltSvcCache(() => now);
		assert.equal(cache.lookup('https://site.example'), null);
		assert.equal(cache.known('https://site.example'), false);

		cache.learn('https://site.example', 'site.example', ['h3=":443"; ma=10']);
		assert.equal(cache.known('https://site.example'), true);
		assert.equal(cache.lookup('https://site.example')?.port, 443);

		now += 10_000;
		assert.equal(cache.lookup('https://site.example'), null);
		assert.equal(cache.known('https://site.example'), false);

		cache.learn('https://site.example', 'site.example', ['h3=":443"; ma=60']);
		cache.learn('https://site.example', 'site.example', ['clear']);
		assert.equal(cache.known('https://site.example'), false);
	});
});
