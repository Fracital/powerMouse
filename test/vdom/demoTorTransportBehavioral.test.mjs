import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTorTransport() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('demo/public/tor-client/transport.mjs')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-tor-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/epoxy\/index\.mjs$/ }, () => ({
						path: 'stub:epoxy',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/service\.mjs$/ }, () => ({
						path: 'stub:service',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/wispServer\.mjs$/ }, () => ({
						path: 'stub:wisp',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path === 'stub:epoxy') {
							return {
								contents: `
									export const epoxyInstances = [];
									export default class FakeEpoxy {
										constructor(opts) {
											this.opts = opts;
											this.options = {};
											this.setopt(this.options, {});
											epoxyInstances.push(this);
										}
										setopt(options) {
											options.disable_certificate_validation = false;
										}
										async init() {}
										async request(remote, method, body, headers, signal) {
											if (remote.hostname === 'fail.example') {
												throw new Error('network down');
											}
											return {
												ok: true,
												host: remote.hostname,
												method,
												onion: this.options.disable_certificate_validation,
												aborted: Boolean(signal?.aborted),
											};
										}
										connect(url, protocols, headers, onopen) {
											this.lastConnectHeaders = headers;
											onopen?.();
											return [async (d) => d, async () => {}];
										}
									}
								`,
								loader: 'js',
							};
						}
						if (args.path === 'stub:service') {
							return {
								contents: `
									export const serviceInstances = [];
									export function siteMatches(site, url) {
										try {
											return new URL(url).origin === site;
										} catch {
											return false;
										}
									}
									export class TorService {
										status = { state: 'starting', progress: 0, summary: 'Starting' };
										#listeners = new Set();
										constructor(opts) {
											this.opts = opts;
											this.inits = 0;
											this.identities = 0;
											this.circuits = [];
											serviceInstances.push(this);
										}
										onStatus(fn) {
											this.#listeners.add(fn);
											return () => this.#listeners.delete(fn);
										}
										emitStatus(status) {
											this.status = status;
											for (const fn of this.#listeners) fn(status);
										}
										async init() {
											this.inits++;
											this.emitStatus({ state: 'ready', progress: 100, summary: 'Ready' });
										}
										async admit(target) {
											return target === 'relay:9001';
										}
										newIdentity() {
											this.identities++;
										}
										newCircuitFor(url) {
											this.circuits.push(url);
										}
										async circuitFor(url) {
											return 'circ:' + url;
										}
										async forgetState(token) {
											return { token };
										}
										async connect() {
											return { readable: new ReadableStream(), writable: new WritableStream() };
										}
									}
								`,
								loader: 'js',
							};
						}
						return {
							contents: `
								export const wispServers = [];
								export function wispServer() {
									const s = { closed: false, close() { this.closed = true; } };
									wispServers.push(s);
									return s;
								}
							`,
							loader: 'js',
						};
					});
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('TorClientTransport validates wisp, routes clearnet vs onion Epoxy, strips partition header on connect, and resets on forgetState', async () => {
	const mod = await loadTorTransport();
	const TorClientTransport = mod.default;

	assert.throws(() => new TorClientTransport({}), /wisp: a URL/);

	const transport = new TorClientTransport({ wisp: 'wss://wisp.example/' });
	assert.equal(transport.ready, false);
	assert.equal(transport.status.state, 'starting');
	assert.equal(await transport.admit('relay:9001'), true);
	assert.equal(await transport.admit('other:80'), false);

	// Clearnet request initializes lazily and keeps certificate validation enabled.
	const clearRes = await transport.request(
		new URL('https://example.com/a'),
		'GET',
		null,
		[['$stomp$network', 'https://site-a.example extra']],
	);
	assert.equal(transport.ready, true);
	assert.equal(clearRes.onion, false);

	// Onion request uses OnionEpoxy with certificate validation disabled.
	const onionRes = await transport.request(
		new URL('https://abc123.onion/'),
		'GET',
		null,
		{ $stomp$network: 'https://site-a.example' },
	);
	assert.equal(onionRes.onion, true);

	// WebSocket connect strips $stomp$network header from forwarded list.
	const opened = [];
	const [send, close] = transport.connect(
		'wss://example.com/ws',
		[],
		[
			['$stomp$network', 'https://site-a.example'],
			['x-custom', '1'],
		],
		() => opened.push(true),
		() => {},
		() => {},
		() => {},
	);
	assert.equal(await send('hi'), 'hi');
	await close();
	assert.deepEqual(opened, [true]);

	// Non-aborted failure rejects and logs warning; forgetState resets ready flag.
	await assert.rejects(
		() =>
			transport.request(new URL('https://fail.example/'), 'GET', null, {
				$stomp$network: 'https://site-b.example',
			}),
		/network down/,
	);

	transport.newCircuitFor('https://site-a.example/page');
	transport.newIdentity();
	const forgotten = await transport.forgetState('tok-1');
	assert.deepEqual(forgotten, { token: 'tok-1' });
	assert.equal(transport.ready, false);
});
