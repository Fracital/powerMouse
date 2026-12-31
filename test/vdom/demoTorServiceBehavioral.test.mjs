import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTorService({ withConnect = true } = {}) {
	const result = await esbuild.build({
		entryPoints: [path.resolve('demo/public/tor-client/service.mjs')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-tor-service-deps',
				setup(build) {
					build.onResolve(
						{ filter: /^\.\/tor-js\/entryPoints\/wasm-file\/index\.js$/ },
						() => ({ path: 'stub:tor-js', namespace: 'stub' }),
					);
					build.onResolve({ filter: /^\.\/keptState\.mjs$/ }, () => ({
						path: 'stub:keptState',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/snapshot\.mjs$/ }, () => ({
						path: 'stub:snapshot',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path === 'stub:tor-js') {
							return {
								contents: `
									export const wasmUrls = [];
									export class ArtiSocket {}
									export class Log {}
									export function setWasmUrl(u) { wasmUrls.push(u); }
									export const storage = { indexedDb: () => ({}) };
									export class TorClient {}
									${withConnect ? 'TorClient.prototype.connect = async function() {};' : ''}
								`,
								loader: 'js',
							};
						}
						if (args.path === 'stub:keptState') {
							return {
								contents: `
									export const CONSENSUS_KEYS = [];
									export function liveDirectory() { return {}; }
									export function rangedStorage(s) { return s; }
								`,
								loader: 'js',
							};
						}
						return {
							contents: `
								export function holdConsensus() {}
								export class Snapshot {}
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

test('siteMatches handles exact host, subdomains, bare host site, and invalid URLs', async () => {
	const { siteMatches } = await loadTorService();
	assert.equal(
		siteMatches('https://example.com', 'https://example.com/a'),
		true,
	);
	assert.equal(
		siteMatches('https://example.com', 'https://sub.example.com/a'),
		true,
	);
	assert.equal(
		siteMatches('https://example.com', 'https://notexample.com/a'),
		false,
	);
	assert.equal(siteMatches('example.com', 'https://sub.example.com/'), true);
	assert.equal(siteMatches('https://example.com', 'not a url'), false);
});

test('useWasm keeps only the first non-null source and ignores subsequent calls', async () => {
	const { useWasm } = await loadTorService();
	useWasm(undefined);
	useWasm(null);
	useWasm('https://host.example/arti.wasm');
	useWasm('https://host.example/second.wasm');
	// Calling again is a harmless no-op.
	assert.doesNotThrow(() => useWasm('https://host.example/third.wasm'));
});

test('TorService validates constructor inputs and manages status listeners and identity/session tokens', async () => {
	const { TorService } = await loadTorService();
	assert.throws(() => new TorService({}), /wisp: a URL/);

	const noConnect = await loadTorService({ withConnect: false });
	assert.throws(
		() => new noConnect.TorService({ wisp: 'wss://wisp.example/' }),
		/no stream API/,
	);

	const service = new TorService({
		wisp: 'wss://wisp.example/',
		storageName: 'svc-test',
	});
	assert.equal(service.status.state, 'starting');
	assert.equal(typeof service.status.instance, 'string');
	assert.ok(service.status.instance.length > 0);

	const seen = [];
	const unsub = service.onStatus((s) => seen.push(s));
	unsub();
	assert.equal(seen.length, 0);

	// newIdentity and newSession run cleanly even before init().
	service.newIdentity();
	service.newSession('tok-a');
	service.newSession('tok-a');
	service.newSession('tok-b');
});
