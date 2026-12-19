import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'w22-twitch-parent-'));
	const entry = path.join(dir, 'entry.ts');
	const out = path.join(dir, 'bundle.mjs');
	await writeFile(
		entry,
		`export { encodeWireFrame, decodeWireFrame, WIRE_OP } from ${JSON.stringify(path.resolve('src/vdom/WireProtocol.ts'))};
		export { createRestrictedWindowProxy, createSecurityError } from ${JSON.stringify(path.resolve('src/vdom/WindowProxy.ts'))};
		export { VdomWorkerRuntime } from ${JSON.stringify(path.resolve('src/vdom/vdomWorker.ts'))};`,
		'utf8',
	);
	await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
	});
	const mod = await import(pathToFileURL(out).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('WIRE_OP.INIT round-trips isChildFrame, parentOrigin, and ancestorOrigins for k.twitchcdn.net', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const buf = mod.encodeWireFrame(mod.WIRE_OP.INIT, {
			tabId: 'jswcs-shadow-1:child:1047',
			url: 'https://k.twitchcdn.net/149e9513/fp?x-kpsdk-v=j-1.2.1124',
			origin: 'https://k.twitchcdn.net',
			isChildFrame: true,
			parentOrigin: 'https://www.twitch.tv',
			childFrameNodeId: 1047,
			windowName: '',
			referrer: 'https://www.twitch.tv/',
			ancestorOrigins: ['https://www.twitch.tv'],
			siblingFrames: [],
		});
		const decoded = mod.decodeWireFrame(buf);
		assert.equal(decoded.opcode, mod.WIRE_OP.INIT);
		assert.equal(decoded.payload.isChildFrame, true);
		assert.equal(decoded.payload.parentOrigin, 'https://www.twitch.tv');
		assert.deepEqual(decoded.payload.ancestorOrigins, [
			'https://www.twitch.tv',
		]);
	} finally {
		await cleanup();
	}
});

test('VdomWorkerRuntime preserves parentOrigin from WIRE_OP.INIT and exposes cross-origin SecurityError on window.parent', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const outbound = [];
		const rt = new mod.VdomWorkerRuntime((msg) => {
			outbound.push(msg);
		});
		const initBuf = mod.encodeWireFrame(mod.WIRE_OP.INIT, {
			tabId: 'jswcs-shadow-1:child:1047',
			url: 'https://k.twitchcdn.net/149e9513/fp?x-kpsdk-v=j-1.2.1124',
			origin: 'https://k.twitchcdn.net',
			isChildFrame: true,
			parentOrigin: 'https://www.twitch.tv',
			childFrameNodeId: 1047,
			windowName: '',
			referrer: 'https://www.twitch.tv/',
			ancestorOrigins: ['https://www.twitch.tv'],
			siblingFrames: [],
		});
		rt.handleMessage(initBuf);

		const evalBuf = mod.encodeWireFrame(mod.WIRE_OP.EVAL, {
			id: 1,
			code: `(() => {
				try {
					void window.parent.TextEncoder;
					return JSON.stringify({ ok: true });
				} catch (err) {
					return JSON.stringify({
						ok: false,
						isDomException: err instanceof DOMException,
						name: err?.name,
						code: err?.code,
						message: err?.message,
					});
				}
			})()`,
		});
		rt.handleMessage(evalBuf);

		const evalResult = outbound
			.map((m) => {
				try {
					return mod.decodeWireFrame(m);
				} catch {
					return null;
				}
			})
			.find((f) => f && f.opcode === mod.WIRE_OP.EVAL_RESULT);

		assert.ok(evalResult, 'expected EVAL_RESULT frame');
		assert.equal(
			evalResult.payload.ok,
			true,
			`EVAL failed: ${evalResult.payload.error}`,
		);
		const result = JSON.parse(evalResult.payload.value);
		assert.equal(result.ok, false);
		assert.equal(result.isDomException, true);
		assert.equal(result.name, 'SecurityError');
		assert.equal(result.code, 18);
		assert.equal(
			result.message,
			'Blocked a frame with origin "https://k.twitchcdn.net" from accessing a cross-origin frame.',
		);
		rt.dispose();
	} finally {
		await cleanup();
	}
});

test('RestrictedWindowProxy cross-origin TextEncoder access throws SecurityError DOMException', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const proxy = mod.createRestrictedWindowProxy({
			getCallerOrigin: () => 'https://k.twitchcdn.net',
			getTargetOrigin: () => 'https://www.twitch.tv',
			isSameOrigin: () => false,
			navigateFn: () => {},
		});
		let caught;
		try {
			void proxy.TextEncoder;
		} catch (err) {
			caught = err;
		}
		assert.ok(caught);
		assert.equal(caught instanceof DOMException, true);
		assert.equal(caught.name, 'SecurityError');
		assert.equal(caught.code, 18);
		assert.equal(
			caught.message,
			'Blocked a frame with origin "https://k.twitchcdn.net" from accessing a cross-origin frame.',
		);
	} finally {
		await cleanup();
	}
});
