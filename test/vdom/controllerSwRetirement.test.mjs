import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');

test('StompController guards #rpc against undefined dereference during close/mode switch', () => {
	const src = readFileSync(resolve(root, 'src/controller/index.ts'), 'utf8');
	assert.equal(
		src.includes('this.#rpc!.call('),
		false,
		'StompController must not use non-null assertion this.#rpc!.call()',
	);
	assert.equal(
		src.includes('const rpc = this.#rpc!;'),
		false,
		'StompController.#call must not assert this.#rpc! non-null',
	);
	const callStart = src.indexOf('async #call<Method extends keyof SWbound>(');
	assert.ok(callStart > 0, 'expected #call method');
	const callSlice = src.slice(callStart, callStart + 900);
	assert.ok(
		callSlice.includes('if (this.#closed)'),
		'#call must check this.#closed before and after awaiting #ready',
	);
	assert.ok(
		callSlice.includes('if (!rpc)'),
		'#call must guard against undefined #rpc before calling rpc.call()',
	);
});

test('serviceWorker.ts attaches rejection handlers to fire-and-forget RPC calls on Controller retired', () => {
	const src = readFileSync(
		resolve(root, 'src/server/serviceWorker.ts'),
		'utf8',
	);
	// Report request log RPC
	assert.ok(
		src.includes(
			"rpc.call('request', owner ? { ...info, owner } : info).catch(() => {})",
		),
		'report() must attach .catch() to rpc.call("request", ...)',
	);
	// Ready notification RPC
	assert.ok(
		src.includes("rpc.call('ready', { build: BUILD }).catch(() => {})"),
		'ready notification must attach .catch() to rpc.call("ready", ...)',
	);
	// initRemoteTransport RPC
	assert.ok(
		src.includes("'initRemoteTransport'") &&
			src
				.slice(
					src.indexOf("'initRemoteTransport'"),
					src.indexOf("'initRemoteTransport'") + 200,
				)
				.includes('.catch(() => {})'),
		'INIT_REMOTE_TRANSPORT must attach .catch() to ref.rpc.call',
	);
	// pageModules RPC
	assert.ok(
		src.includes("'pageModules'") &&
			src
				.slice(src.indexOf("'pageModules'"), src.indexOf("'pageModules'") + 120)
				.includes('.catch(() => {})'),
		'INIT_PAGE_MODULES must attach .catch() to rpc.call',
	);
});
