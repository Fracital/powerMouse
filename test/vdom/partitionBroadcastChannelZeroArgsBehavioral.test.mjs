import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadPartitionModule() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-partition-bc-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const proxyStub = join(dir, 'proxy.mjs');
		const fetchStub = join(dir, 'fetch.mjs');
		const cachePartsStub = join(dir, 'cacheParts.mjs');
		writeFileSync(proxyStub, `export default class ProxyModule {}\n`);
		writeFileSync(
			fetchStub,
			`export function adoptTypeMark() {}\nexport function cacheableResponse() { return true; }\n`,
		);
		writeFileSync(cachePartsStub, `export function cacheCallParts() {}\n`);
		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`export { default as PartitionModule } from ${JSON.stringify(join(rootDir, 'src/inject/modules/Partition.ts'))};\n`,
		);
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
			plugins: [
				{
					name: 'stubs',
					setup(build) {
						build.onResolve({ filter: /\.\/Proxy$/ }, () => ({
							path: proxyStub,
						}));
						build.onResolve({ filter: /\.\/Fetch$/ }, () => ({
							path: fetchStub,
						}));
						build.onResolve({ filter: /cacheCallParts$/ }, () => ({
							path: cachePartsStub,
						}));
					},
				},
			],
		});
		return (await import(pathToFileURL(out).href)).PartitionModule;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('PartitionModule BroadcastChannel throws TypeError on 0 args and scopes/unscopes named channels', async () => {
	const PartitionModule = await loadPartitionModule();

	class FakeBroadcastChannel {
		#name;
		constructor(name) {
			if (arguments.length === 0) {
				throw new TypeError('The "name" argument must be specified');
			}
			this.#name = String(name);
		}
		get name() {
			return this.#name;
		}
		get rawName() {
			return this.#name;
		}
	}

	const proxyModule = {
		wrapFunction(target, wrapper, construct) {
			const wrapped = construct
				? function (...args) {
						return wrapper(target, this, args, new.target);
					}
				: function (...args) {
						return wrapper(target, this, args);
					};
			Object.setPrototypeOf(wrapped, target);
			wrapped.prototype = target.prototype;
			return wrapped;
		},
	};
	const fakeGlobal = { Object, BroadcastChannel: FakeBroadcastChannel };
	const client = {
		global: fakeGlobal,
		nativeKey: 'site-key',
		firstPartyNativeKey: 'fp-key',
		getModule: () => proxyModule,
	};

	new PartitionModule(client).apply();

	// 0 args throws native TypeError instead of succeeding with name === "undefined"
	assert.throws(
		() => new fakeGlobal.BroadcastChannel(),
		(err) => err instanceof TypeError && /name/.test(err.message),
	);

	// 1 arg scopes underlying name and unscopes getter
	const ch = new fakeGlobal.BroadcastChannel('chat');
	assert.equal(ch.rawName, 'chat@site-key');
	assert.equal(ch.name, 'chat');
});
