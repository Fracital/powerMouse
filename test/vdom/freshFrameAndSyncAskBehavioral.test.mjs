import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-fresh-frame-sync-ask-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const freshOut = join(outDir, 'freshFrame.mjs');
	const syncOut = join(outDir, 'syncAsk.mjs');
	const messagesOut = join(outDir, 'messages.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/freshFrame.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: freshOut,
		}),
		esbuild.build({
			entryPoints: ['src/syncAsk.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: syncOut,
		}),
		esbuild.build({
			entryPoints: ['src/transport/messages.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: messagesOut,
		}),
	]);
	const [freshFrame, syncAsk, messages] = await Promise.all([
		import(pathToFileURL(freshOut).href),
		import(pathToFileURL(syncOut).href),
		import(pathToFileURL(messagesOut).href),
	]);
	return {
		freshFrame,
		syncAsk,
		messages,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function extractInlineScript(html) {
	const match = html.match(/^<!doctype html><script>([\s\S]*)<\/script>$/);
	assert.ok(match, `expected doctype and single script tag, got: ${html}`);
	return match[1];
}

test('freshFrameDocument escapes < to prevent </script> breakout and executes cleanly in frame states (E1126)', async () => {
	const { freshFrame, cleanup } = await loadModules();
	try {
		const { FRESH_FRAME_EVENT, freshFrameDocument } = freshFrame;
		assert.equal(FRESH_FRAME_EVENT, '$stomp$freshframe');

		const hostileTarget =
			'https://example.com/path?a="1"&b=\\2</script><SCRIPT>alert(1)</SCRIPT>';
		const html = freshFrameDocument(hostileTarget);
		const script = extractInlineScript(html);

		assert.equal(script.includes('</script'), false);
		assert.equal(script.includes('</SCRIPT'), false);
		assert.equal(script.includes('\\u003c/script'), true);
		assert.equal(script.includes('\\u003c/SCRIPT'), true);

		const run = (frameElementGetter) => {
			const replaced = [];
			class FakeCustomEvent {
				constructor(type, init) {
					this.type = type;
					this.detail = init?.detail;
					this.cancelable = Boolean(init?.cancelable);
					this.defaultPrevented = false;
				}
				preventDefault() {
					if (this.cancelable) this.defaultPrevented = true;
				}
			}
			const sandbox = {
				CustomEvent: FakeCustomEvent,
				location: { replace: (url) => replaced.push(url) },
			};
			Object.defineProperty(sandbox, 'frameElement', {
				get: frameElementGetter,
			});
			vm.runInNewContext(script, sandbox);
			return { replaced };
		};

		// Case 1: parent cancels the event (taken = true) -> no location.replace
		{
			const dispatched = [];
			const { replaced } = run(() => ({
				dispatchEvent: (ev) => {
					dispatched.push(ev);
					ev.preventDefault();
					return !ev.defaultPrevented;
				},
			}));
			assert.equal(dispatched.length, 1);
			assert.equal(dispatched[0].type, FRESH_FRAME_EVENT);
			assert.equal(dispatched[0].detail, hostileTarget);
			assert.equal(dispatched[0].cancelable, true);
			assert.deepEqual(replaced, []);
		}

		// Case 2: parent does not cancel the event -> falls back to location.replace
		{
			const dispatched = [];
			const { replaced } = run(() => ({
				dispatchEvent: (ev) => {
					dispatched.push(ev);
					return true;
				},
			}));
			assert.equal(dispatched.length, 1);
			assert.deepEqual(replaced, [hostileTarget]);
		}

		// Case 3: frameElement is null -> falls back to location.replace
		{
			const { replaced } = run(() => null);
			assert.deepEqual(replaced, [hostileTarget]);
		}

		// Case 4: reading frameElement throws -> swallows error and calls location.replace
		{
			const { replaced } = run(() => {
				throw new Error('blocked');
			});
			assert.deepEqual(replaced, [hostileTarget]);
		}
	} finally {
		cleanup();
	}
});

test('syncAsk exports expected headers and SYNC_ASK_MS below SYNC_KICK_MS (E1126)', async () => {
	const { syncAsk, messages, cleanup } = await loadModules();
	try {
		assert.equal(syncAsk.SYNC_ANSWER_HEADER, 'x-stomp-sync-answer');
		assert.equal(syncAsk.SYNC_PROBE_HEADER, 'x-stomp-sync-probe');
		assert.notEqual(syncAsk.SYNC_ANSWER_HEADER, syncAsk.SYNC_PROBE_HEADER);
		assert.equal(
			syncAsk.SYNC_ANSWER_HEADER,
			syncAsk.SYNC_ANSWER_HEADER.toLowerCase(),
		);
		assert.equal(
			syncAsk.SYNC_PROBE_HEADER,
			syncAsk.SYNC_PROBE_HEADER.toLowerCase(),
		);
		assert.equal(syncAsk.SYNC_ASK_MS, 250);
		assert.equal(Number.isFinite(syncAsk.SYNC_ASK_MS), true);
		assert.equal(syncAsk.SYNC_ASK_MS > 0, true);
		assert.equal(typeof messages.SYNC_KICK_MS, 'number');
		assert.equal(
			syncAsk.SYNC_ASK_MS < messages.SYNC_KICK_MS,
			true,
			`expected SYNC_ASK_MS (${syncAsk.SYNC_ASK_MS}) < SYNC_KICK_MS (${messages.SYNC_KICK_MS})`,
		);
	} finally {
		cleanup();
	}
});
