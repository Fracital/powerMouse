#!/usr/bin/env node
// Differential test harness comparing real Node.js against the pure-Rust js2wasm CLI and REPL.
// Run directly with: node npm/js2wasm/test/diff_harness.mjs [path/to/js2wasm]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

const defaultBins = [
	path.join(repoRoot, 'rust/js2wasm_cli/target/release/js2wasm'),
	path.join(repoRoot, 'rust/js2wasm_cli/target/debug/js2wasm'),
];

const js2wasmBin =
	process.argv[2] ||
	process.env.JS2WASM_BINARY ||
	defaultBins.find((p) => fs.existsSync(p));

if (!js2wasmBin || !fs.existsSync(js2wasmBin)) {
	process.stderr.write(
		`js2wasm binary not found. Checked: ${defaultBins.join(', ')}\n`,
	);
	process.exit(2);
}

const nodeBin = process.execPath;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'js2wasm-diff-'));

const shebangScript = path.join(tmpDir, 'shebang.js');
fs.writeFileSync(
	shebangScript,
	"#!/usr/bin/env node\nconsole.log('shebang ok');\n",
);

const checkOkScript = path.join(tmpDir, 'check_ok.js');
fs.writeFileSync(checkOkScript, "console.log('should not run');\n");

const checkBadScript = path.join(tmpDir, 'check_bad.js');
fs.writeFileSync(checkBadScript, 'const x = ;\n');

const preloadScript = path.join(tmpDir, 'preload.js');
fs.writeFileSync(preloadScript, "console.log('preloaded');\n");

const argvScript = path.join(tmpDir, 'argv_env.js');
fs.writeFileSync(
	argvScript,
	'console.log(process.argv.slice(2).join(","), process.env.JS2WASM_TEST_VAR);\n',
);

function runBin(bin, args, opts = {}) {
	const res = spawnSync(bin, args, {
		cwd: repoRoot,
		input: opts.input ?? undefined,
		encoding: 'utf8',
		timeout: opts.timeout ?? 15000,
		env: {
			...process.env,
			NODE_REPL_HISTORY: '',
			JS2WASM_TEST_VAR: 'hello_env',
			...(opts.env ?? {}),
		},
	});
	return {
		code: res.status ?? -1,
		stdout: (res.stdout ?? '').replace(/\r\n/g, '\n'),
		stderr: (res.stderr ?? '').replace(/\r\n/g, '\n'),
	};
}

function normalizeReplTranscript(text) {
	return text
		.replace(/^Welcome to .*?\n/m, '')
		.replace(/^Type "\.help" for more information\.\n/m, '')
		.replace(/\r/g, '')
		.trim();
}

function summarize(res) {
	const parts = [];
	if (res.stdout.trim()) parts.push(res.stdout.trim());
	if (res.stderr.trim()) {
		const firstLine = res.stderr
			.trim()
			.split('\n')
			.find(
				(l) =>
					l.includes('Error:') ||
					l.includes('bad option') ||
					l.trim().length > 0,
			);
		parts.push(`[stderr] ${firstLine ?? res.stderr.trim()}`);
	}
	if (parts.length === 0) parts.push('(empty)');
	return `exit=${res.code}: ${parts.join(' | ').replace(/\n/g, '\\n')}`;
}

const cases = [
	{
		name: 'arithmetic',
		args: ['-e', 'console.log(1 + 2 * 3 - 4 / 2, 17 % 5, (1 << 4) | 3);'],
	},
	{
		name: 'floats_console_log',
		args: [
			'-e',
			'console.log(1/3); console.log(3.141592653589793); console.log(0.1+0.2); console.log(1e-7); console.log(1e21);',
		],
	},
	{
		name: 'floats_String_conversion',
		args: ['-e', 'console.log(String(0.1 + 0.2));'],
	},
	{
		name: 'strings_and_templates',
		args: [
			'-e',
			'const who = "world"; console.log(`hello ${who}!`.toUpperCase(), "abcd".slice(1, 3));',
		],
	},
	{
		name: 'objects_and_arrays',
		args: [
			'-e',
			'const o = { a: 1, b: [2, 3] }; console.log(o.a, o.b.length, [1, 2, 3].map((x) => x * 2));',
		],
	},
	{
		name: 'json_roundtrip',
		args: [
			'-e',
			'const s = JSON.stringify({ k: "v", n: 42, arr: [1, 2] }); const p = JSON.parse(s); console.log(s, p.k, p.n);',
		],
	},
	{
		name: 'class_syntax',
		args: [
			'-e',
			'class Animal { constructor(name) { this.name = name; } speak() { return this.name + "!"; } } class Dog extends Animal { speak() { return super.speak() + " woof"; } } console.log(new Dog("Rex").speak());',
		],
	},
	{
		name: 'closures',
		args: [
			'-e',
			'function makeCounter(start) { let n = start; return () => ++n; } const c = makeCounter(10); console.log(c(), c(), c());',
		],
	},
	{
		name: 'throw_and_catch',
		args: [
			'-e',
			'try { throw new Error("boom"); } catch (e) { console.log("caught", e.message); }',
		],
	},
	{
		name: 'try_catch_finally',
		args: [
			'-e',
			'let log = []; try { log.push("try"); throw "err"; } catch (e) { log.push("catch:" + e); } finally { log.push("finally"); } console.log(log.join(","));',
		],
	},
	{
		name: 'new_Error_outside_throw',
		args: [
			'-e',
			'const e = new Error("boom"); console.log(e.name, e.message);',
		],
	},
	{
		name: 'new_TypeError_outside_throw',
		args: [
			'-e',
			'const e = new TypeError("x"); console.log(e.name, e.message);',
		],
	},
	{
		name: 'undefined_callee',
		args: ['-e', 'notAFunction();'],
		compare: (n, j) =>
			n.code !== 0 &&
			j.code !== 0 &&
			n.stderr.includes('ReferenceError') &&
			j.stderr.includes('ReferenceError'),
	},
	{
		name: 'async_await',
		args: [
			'-e',
			'async function f() { return await 42; } f().then((v) => console.log(v));',
		],
	},
	{
		name: 'promise_all',
		args: [
			'-e',
			'Promise.all([Promise.resolve(1), Promise.resolve(2)]).then((v) => console.log(v));',
		],
	},
	{
		name: 'generators',
		args: [
			'-e',
			'function* gen() { yield 1; yield 2; } const g = gen(); console.log(g.next().value, g.next().value);',
		],
	},
	{
		name: 'process_argv_and_env',
		args: [argvScript, 'alpha', 'beta'],
	},
	{
		name: 'process_stdout_write_and_exit',
		args: ['-e', 'process.stdout.write("raw-ok\\n"); process.exit(3);'],
	},
	{
		name: 'console_formatting',
		args: [
			'-e',
			'console.log("plain"); console.log({ a: 1, b: "x" }); console.log([1, 2, 3]); console.log(undefined);',
		],
	},
	{
		name: 'cli_print_flag',
		args: ['-p', '1 + 1'],
	},
	{
		name: 'cli_print_and_eval_combined',
		args: ['-p', '-e', "'abcd'.length"],
	},
	{
		name: 'cli_print_string_unquoted',
		args: ['-p', '"hello"'],
	},
	{
		name: 'cli_print_json_stringify',
		args: ['-p', 'JSON.stringify({ a: 1 })'],
	},
	{
		name: 'cli_check_valid_file',
		args: ['-c', checkOkScript],
	},
	{
		name: 'cli_check_syntax_error',
		args: ['-c', checkBadScript],
		compare: (n, j) =>
			n.code === 1 &&
			j.code === 1 &&
			n.stderr.includes('SyntaxError:') &&
			j.stderr.includes('SyntaxError:'),
	},
	{
		name: 'cli_shebang_file',
		args: [shebangScript],
	},
	{
		name: 'cli_stdin_pipe',
		args: [],
		input: "console.log('stdin ok');\n",
	},
	{
		name: 'cli_require_preload',
		args: ['-r', preloadScript, '-e', "console.log('main');"],
	},
	{
		name: 'cli_compat_flags_and_node_options',
		args: ['--no-warnings', '--experimental-test-coverage', '-p', '6 * 7'],
		env: { NODE_OPTIONS: '--no-warnings --trace-warnings' },
	},
	{
		name: 'cli_unknown_flag_rejected',
		args: ['--not-a-real-flag-xyz'],
		compare: (n, j) =>
			n.code === 9 &&
			j.code === 9 &&
			n.stderr.includes('bad option: --not-a-real-flag-xyz') &&
			j.stderr.includes('bad option: --not-a-real-flag-xyz'),
	},
	{
		name: 'syntax_error_eval',
		args: ['-e', 'const x = ;'],
		compare: (n, j) =>
			n.code === 1 &&
			j.code === 1 &&
			n.stderr.includes('SyntaxError:') &&
			j.stderr.includes('SyntaxError:'),
	},
	{
		name: 'repl_prompt_and_exit',
		args: ['-i'],
		input: '1 + 2\n.exit\n',
		compare: (n, j) =>
			n.code === 0 &&
			j.code === 0 &&
			normalizeReplTranscript(n.stdout).includes('3') &&
			normalizeReplTranscript(j.stdout).includes('3') &&
			n.stdout.includes('> ') &&
			j.stdout.includes('> '),
	},
	{
		name: 'repl_clear_command',
		args: ['-i'],
		input: 'const x = 99;\n.clear\n.exit\n',
		compare: (n, j) =>
			n.code === 0 &&
			j.code === 0 &&
			normalizeReplTranscript(n.stdout) === normalizeReplTranscript(j.stdout),
	},
	{
		name: 'repl_top_level_await',
		args: ['-i'],
		input: 'await Promise.resolve(42)\n.exit\n',
		compare: (n, j) =>
			n.code === 0 &&
			j.code === 0 &&
			normalizeReplTranscript(n.stdout).includes('42') &&
			normalizeReplTranscript(j.stdout).includes('42'),
	},
	{
		name: 'parity_number_to_string',
		args: [
			'-e',
			'console.log((5).toFixed(2), (255).toString(16), (123.456).toPrecision(4), (0.000001).toString());',
		],
	},
	{
		name: 'parity_math_traps',
		args: [
			'-e',
			'console.log(Math.max(), Math.min(), Math.max("5"), Object.is(Math.round(-0.5), -0), Math.round(0.5), Math.round(-5.5), Math.pow(NaN, 0), Math.pow(1, Infinity), Math.pow(-0, -3), Math.clz32(NaN), Math.imul(3, 4), Math.imul(-5, 12), Math.hypot(1e200, 1e200), Math.fround(1.1));',
		],
	},
	{
		name: 'parity_object_traps',
		args: [
			'-e',
			'const o = { b: 1, a: 2 }; Object.defineProperty(o, "a", { value: 9 }); console.log(Object.is(NaN, NaN), Object.is(+0, -0), Object.entries(o).length, Object.getOwnPropertyNames([1, 2]).join(","), o.a);',
		],
	},
	{
		name: 'parity_array_traps',
		args: [
			'-e',
			'const a = [3, undefined, 1, 2]; a.sort(); console.log(a.length, [1].reduce((x, y) => x + y), [1, [2, [3]]].flat().length, [1, 2, 3, 4].copyWithin(1, 0, 2).join(","), [10, 20, 30].at(-1), [NaN].indexOf(NaN), [NaN].includes(NaN));',
		],
	},
	{
		name: 'parity_string_traps',
		args: [
			'-e',
			'const chars = []; for (const c of "a\\u{1F600}b") chars.push(c); console.log(chars.length, "abc".replace(/b/, (m) => m.toUpperCase()), "a1b2c".split(/\\d/).join("-"), "hello".at(-1));',
		],
	},
	{
		name: 'parity_date_traps',
		args: [
			'-e',
			'let threw = false; try { new Date(NaN).toISOString(); } catch (e) { threw = e.name === "RangeError"; } console.log(new Date("2020-01-01").toISOString(), Date.UTC(99, 0, 1), isNaN(Date.UTC(300000, 0, 1)), threw);',
		],
	},
	{
		name: 'parity_json_traps',
		args: [
			'-e',
			'let bad = 0; for (const s of ["[1,]", "01", "1 2"]) { try { JSON.parse(s); } catch { bad++; } } const rev = JSON.parse(\'{"a":1}\', (k, v) => k === "a" ? v * 2 : v); console.log(bad, rev.a, JSON.stringify({ toJSON() { return 7; } }), JSON.stringify({ a: 1 }, null, 20).length);',
		],
	},
	{
		name: 'parity_regexp_traps',
		args: [
			'-e',
			'const rg = /a/g; const r1 = rg.test("aba"); const idx1 = rg.lastIndex; const rn = /a/; rn.test("aba"); const ex = /b/.exec("abc"); console.log(r1, idx1, rn.lastIndex, ex.index, ex.input);',
		],
	},
	{
		name: 'parity_promise_microtask_order',
		args: [
			'-e',
			'const order = []; Promise.resolve(10).then((v) => { order.push("t1:" + v); return v + 1; }).finally(() => order.push("fin")).then((v) => order.push("after-fin:" + v)); Promise.resolve(10).then((v) => order.push("t2:" + v)); Promise.resolve().then(() => Promise.resolve().then(() => Promise.resolve().then(() => console.log("order=" + order.join(",")))));',
		],
	},
	{
		name: 'parity_map_set_traps',
		args: [
			'-e',
			'const m = new Map(); m.set(NaN, "nan"); m.set(-0, "zero"); const ks = []; for (const [k, v] of m) ks.push(String(k) + "=" + v); const s = new Set([NaN, NaN, -0, +0]); console.log(m.get(NaN), m.get(+0), ks.join(","), s.size);',
		],
	},
	{
		name: 'parity_typed_array_traps',
		args: [
			'-e',
			'const u8c = new Uint8ClampedArray([0.5, 1.5, 2.5, 3.5, 2.6, NaN, -1, 300]); const f32 = new Float32Array([1.1]); console.log(u8c[0], u8c[1], u8c[2], u8c[3], u8c[4], u8c[5], u8c[6], u8c[7], f32[0]);',
		],
	},
	{
		name: 'cli_queueMicrotask_vs_promise_order',
		args: [
			'-e',
			'const order = []; queueMicrotask(() => order.push("q1")); Promise.resolve().then(() => order.push("p1")); queueMicrotask(() => order.push("q2")); Promise.resolve().then(() => Promise.resolve().then(() => console.log(order.join(","))));',
		],
	},
	{
		name: 'cli_require_inside_function',
		args: [
			'-e',
			'function f() { const p = require("node:path"); return p.join("/a", "b") + ":" + require("path").basename("/x/y.js"); } console.log(f());',
		],
	},
	{
		name: 'parity_abstract_eq_null_undefined',
		args: [
			'-e',
			'console.log(null == undefined, null != undefined, 0 == false, "" == 0);',
		],
	},
	{
		name: 'parity_try_finally_abrupt',
		args: [
			'-e',
			'let m = 0; function f() { try { return 1; } finally { m += 1; } } const r = f(); for (let i = 0; i < 2; i++) { try { if (i === 0) continue; break; } finally { m += 10; } } console.log(r, m);',
		],
	},
	{
		name: 'parity_instanceof_builtin_proto',
		args: [
			'-e',
			'console.log([] instanceof Array, new Uint8Array(1) instanceof Uint8Array);',
		],
	},
	{
		name: 'parity_string_to_number_coercion',
		args: ['-e', 'console.log(Number("42"), +"42", "10" - "2");'],
	},
	{
		name: 'parity_array_from',
		args: [
			'-e',
			'const m = new Map([["a", 1]]); const s = new Set([10, 20]); console.log(Array.from([1, 2]).join(","), Array.from(m.keys()).join(","), Array.from(s).join(","));',
		],
	},
	{
		name: 'parity_date_mutators',
		args: [
			'-e',
			'const d = new Date(0); const iso0 = d.toISOString(); d.setFullYear(2025); let threw = false; try { new Date(NaN).toISOString(); } catch (e) { threw = e.name === "RangeError"; } console.log(iso0, d.getUTCFullYear(), threw);',
		],
	},
	{
		name: 'parity_regexp_invalid_throws',
		args: [
			'-e',
			'let threw = "none"; try { new RegExp("["); } catch (e) { threw = e.name; } console.log(threw);',
		],
	},
	{
		name: 'parity_symbol_roundtrip',
		args: [
			'-e',
			'const a = Symbol("x"); const b = Symbol("x"); console.log(typeof a, a === b);',
		],
	},
	{
		name: 'parity_uri_and_number_constants',
		args: [
			'-e',
			'console.log(encodeURIComponent("a b&c=1"), decodeURIComponent("a%20b%26c%3D1"), encodeURI("https://a.com/x y"), Number.isNaN(Number.NaN), Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, (123).toExponential(2), "a".concat("b", "c"));',
		],
	},
	{
		name: 'parity_missing_throws',
		args: [
			'-e',
			'function errName(fn) { try { fn(); return "none"; } catch (e) { return e.name; } } console.log(errName(() => JSON.parse("{bad}")), errName(() => Object.keys(null)), errName(() => [1].map(null)), errName(() => [].reduce((a, b) => a + b)), errName(() => "a".repeat(-1)), errName(() => (1).toString(37)), errName(() => (1).toFixed(-1)), errName(() => (1).toPrecision(0)));',
		],
	},
];

let matches = 0;
let diffs = 0;

console.log(
	`Node binary:    ${nodeBin} (${spawnSync(nodeBin, ['-v'], { encoding: 'utf8' }).stdout.trim()})`,
);
console.log(
	`js2wasm binary: ${js2wasmBin} (${spawnSync(js2wasmBin, ['-v'], { encoding: 'utf8' }).stdout.trim()})`,
);
console.log('');
console.log('| Case | Node output | js2wasm output | Status |');
console.log('| --- | --- | --- | --- |');

for (const tc of cases) {
	const n = runBin(nodeBin, tc.args, { input: tc.input, env: tc.env });
	const j = runBin(js2wasmBin, tc.args, { input: tc.input, env: tc.env });
	const ok = tc.compare
		? tc.compare(n, j)
		: n.code === j.code && n.stdout === j.stdout && n.stderr === j.stderr;
	if (ok) {
		matches += 1;
	} else {
		diffs += 1;
	}
	const nSum = summarize(n).replace(/\|/g, '\\|');
	const jSum = summarize(j).replace(/\|/g, '\\|');
	console.log(
		`| ${tc.name} | \`${nSum}\` | \`${jSum}\` | ${ok ? 'MATCH' : 'DIFF'} |`,
	);
}

console.log('');
console.log(`Total: ${cases.length} cases, MATCH=${matches}, DIFF=${diffs}`);

fs.rmSync(tmpDir, { recursive: true, force: true });
