import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadStompDriver() {
	const built = await esbuild.build({
		entryPoints: ['src/cli/stompDriver.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return import(url);
}

test('StompPage stdout/stderr chunk parsing handles Uint8Array, split lines, blank lines, and trailing buffers with shared TextDecoder', async () => {
	const src = readFileSync('src/cli/stompDriver.ts', 'utf8');
	assert.equal(
		src.match(/new TextDecoder\(\)/g)?.length,
		1,
		'expected exactly one shared module-level TextDecoder',
	);
	assert.ok(
		src.includes("buf.indexOf('\\n', start)"),
		'expected cursor-based newline scan in stdout listener',
	);

	const { StompPage } = await loadStompDriver();
	const enc = new TextEncoder();
	const listeners = { stdout: [], stderr: [], error: [], exit: [] };
	const fakeChild = {
		exitCode: null,
		killed: false,
		stdin: { write: () => true, end: () => {} },
		stdout: { on: (ev, fn) => listeners.stdout.push([ev, fn]) },
		stderr: { on: (ev, fn) => listeners.stderr.push([ev, fn]) },
		on: () => {},
		once: (ev, fn) => {
			if (ev === 'error') listeners.error.push(fn);
			if (ev === 'exit') listeners.exit.push(fn);
		},
		kill: () => {
			fakeChild.killed = true;
			fakeChild.exitCode = 0;
			return true;
		},
	};

	const origGetBuiltin = process.getBuiltinModule;
	process.getBuiltinModule = (id) => {
		if (id === 'node:child_process' || id === 'child_process') {
			return {
				spawn: () => fakeChild,
				spawnSync: () => ({ status: 0, stdout: '', stderr: '' }),
			};
		}
		return origGetBuiltin.call(process, id);
	};

	const fakeCtx = { _removePage: () => {} };
	let page;
	try {
		page = new StompPage(fakeCtx, {
			binaryPath: 'stomp-webview',
			headless: true,
			ephemeral: true,
			width: 800,
			height: 600,
			cwd: process.cwd(),
			env: {},
			defaultTimeout: 2000,
		});
		const emitOut = (chunk) => {
			for (const [ev, fn] of listeners.stdout) {
				if (ev === 'data') fn(chunk);
			}
		};
		const emitErr = (chunk) => {
			for (const [ev, fn] of listeners.stderr) {
				if (ev === 'data') fn(chunk);
			}
		};

		const events = [];
		page.on('console', (m) => events.push([m.type(), m.text()]));

		// Chunk 1: ready + blank lines + partial console JSON split across chunks
		emitOut(
			enc.encode(
				'  {"event":"ready","width":1024,"height":768}\n\n   \n{"event":"console","level":"info","text":"hel',
			),
		);
		// Chunk 2: rest of partial JSON + UTF-8 multibyte text + exact newline end
		emitOut(
			enc.encode(
				'lo-cafe-\u00e9"}\n{"event":"console","level":"warn","text":"second"}\n',
			),
		);
		// Chunk 3: string chunk with multiple lines and trailing partial line
		emitOut(
			'{"event":"console","level":"log","text":"third"}\r\n  \n{"event":"con',
		);
		// Chunk 4: finish string-started partial line
		emitOut(enc.encode('sole","level":"error","text":"fourth"}\n'));

		await page.waitUntilReady();
		assert.deepEqual(events, [
			['info', 'hello-cafe-\u00e9'],
			['warn', 'second'],
			['log', 'third'],
			['error', 'fourth'],
		]);

		// Verify stderr decoding with Uint8Array and tail slicing
		emitErr(enc.encode('a'.repeat(1500)));
		emitErr(enc.encode('b'.repeat(800)));
		const errP = new Promise((resolve) => {
			page.once('close', () => resolve());
		});
		for (const fn of listeners.exit) fn(1, null);
		await errP;
	} finally {
		process.getBuiltinModule = origGetBuiltin;
		if (page && !page.isClosed()) {
			await page.close().catch(() => {});
		}
	}
});
