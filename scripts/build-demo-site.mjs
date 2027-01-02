#!/usr/bin/env node
// The public demo's site, protected (`npm run build:demo-site`): everything
// demo/server.js serves from files, copied into one directory and run
// through estrogen (@sysce/estrogen, the post-build obfuscator), then held
// to the leak gate (scripts/demo-leak-gate.mjs). The server serves it in
// place of the checkout's files when STOMP_DEMO_SITE names it.
//
// Only the demo. dist/ and the published package stay as they are: the
// hosts that embed powerMouse run their own obfuscator on their own output.
// offline.html is such a build too (the demo and STomp in one file, saved
// and run elsewhere), and is not part of this site.
//
// The site's roots, each as the server mounts it:
//   public/    demo/public (the page, its scripts, controllerFrame's host
//              page, Tor mode's client modules)
//   runtime/   dist/, without its source maps and type declarations (the
//              service worker, the inject bundles, the controller), served at
//              every service-worker scope
//   transport/, fallback/  the transports' dist directories
//   tor/       tor-js's package (Tor mode's client and arti's wasm)
//   examples/  the embedding examples
//
// Usage: node scripts/build-demo-site.mjs [--out <dir>] [--skip-gate]
//        [--plant <text>]
// --plant writes <text> into a served file after estrogen ran, to show the
// gate fails the build on a leak.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	brotliCompressSync,
	constants as zlibConstants,
	gunzipSync,
	gzipSync,
} from 'node:zlib';
import { parse as parseScript } from 'acorn';
import { createUserAgents } from '../demo/userAgent.js';
import { keepNativeRealms } from './estrogen-realms.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const option = (name) => {
	const at = args.indexOf(name);
	return at === -1 ? null : args[at + 1];
};
const holywisp = args.includes('--holywisp');
const finalOut = resolve(option('--out') ?? join(root, 'build/demo-site'));
const out = holywisp ? `${finalOut}.staged` : finalOut;
const plant = option('--plant');

const dist = join(root, 'dist');
if (!existsSync(join(dist, 'serviceWorker.js'))) {
	console.error('build-demo-site: no dist/serviceWorker.js; run npm run build');
	process.exit(1);
}
const packageDir = (specifier, up = 1) => {
	let dir = dirname(fileURLToPath(import.meta.resolve(specifier)));
	for (let i = 0; i < up; i++) dir = dirname(dir);
	return dir;
};
const roots = {
	public: join(root, 'demo/public'),
	runtime: dist,
	transport: packageDir('@mercuryworkshop/epoxy-transport', 0),
	fallback: packageDir('@mercuryworkshop/libcurl-transport', 0),
	tor: packageDir('tor-js', 2),
	examples: join(root, 'examples'),
};
/** what of a root the page loads: no source map or type declaration */
const served = (name) => (path) => {
	const inside = relative(roots[name], path);
	if (/\.map$|\.d\.ts$/.test(inside)) return false;
	// (vibeOS's provenance note for the icons it copied, which no page reads)
	if (/(^|\/)stomp-bookmarks\/SOURCE$/.test(inside)) return false;
	return (
		name !== 'runtime' ||
		(!/^types(\/|$)/.test(inside) &&
			inside !== 'stomp-cli.mjs' &&
			inside !== 'stomp-driver.mjs')
	);
};

// (the copy before estrogen stays beside it, as <out>.native: the gate holds
// each script against it, and a rebuild starts from it)
const native = `${out}.native`;
rmSync(out, { recursive: true, force: true });
rmSync(native, { recursive: true, force: true });
mkdirSync(native, { recursive: true });
for (const [name, from] of Object.entries(roots)) {
	if (!existsSync(from)) {
		console.error(`build-demo-site: ${name} is missing (${from})`);
		process.exit(1);
	}
	cpSync(from, join(native, name), {
		recursive: true,
		dereference: true,
		filter: served(name),
	});
}

// Fixed names at the file and server boundary. estrogen renames the runtime's
// own names, but it cannot rename a file's path or a route the server matches.
const fileNames = new Map(
	Object.entries({
		'epoxy-simd.wasm': 'simd.wasm',
		'epoxy.wasm': 'transport.wasm',
		'stomp_h3.js': 'h3.js',
		'stomp_h3_bg.wasm': 'h3_bg.wasm',
		'tor_js.js': 'client.js',
		'tor_js_bg.wasm': 'client_bg.wasm',
		'wispServer.mjs': 'relayServer.mjs',
		'holywisp.mjs': 'relayTransport.mjs',
		'holywisp_tls.simd.wasm': 'tls_simd.wasm',
		'holywisp_tls.wasm': 'tls.wasm',
		'fracital.svg': 'organisation.svg',
		// (vibeOS's copy of the demo's bookmark icons)
		'stomp-bookmarks': 'bookmark-icons',
	}),
);
const pathNames = [
	['epoxy-simd.wasm', 'simd.wasm'],
	['epoxy.wasm', 'transport.wasm'],
	['stomp_h3_bg.wasm', 'h3_bg.wasm'],
	['stomp_h3.js', 'h3.js'],
	['tor_js_bg.wasm', 'client_bg.wasm'],
	['tor_js.js', 'client.js'],
	['wispServer.mjs', 'relayServer.mjs'],
	['holywisp.mjs', 'relayTransport.mjs'],
	['holywisp_tls.simd.wasm', 'tls_simd.wasm'],
	['holywisp_tls.wasm', 'tls.wasm'],
	['fracital.svg', 'organisation.svg'],
	['/stomp-bookmarks/', '/bookmark-icons/'],
	['\\/stomp-bookmarks\\/', '\\/bookmark-icons\\/'],
	['https://github.com/Fracital/vibeOS', 'https://github.com/'],
	['/stomp-tor/', '/runtime-tor/'],
	['/stomp/', '/runtime/'],
	['/epoxy/', '/transport/'],
	['/libcurl/', '/fallback/'],
	['/tor-js/', '/tor/'],
	['STOMP_CONFIG', 'BROWSER_CONFIG'],
	['STOMP_ASSETS', 'BROWSER_ASSETS'],
	['STOMP_OFFLINE', 'BROWSER_OFFLINE'],
	['CFG.wisp ||', 'CFG.relay ||'],
	[
		'CFG.transports?.[name] || `/${name}/`',
		"CFG.transports?.[{ epoxy: 'primary', libcurl: 'secondary' }[name]] || ({ epoxy: '/transport/', libcurl: '/fallback/' }[name])",
	],
];
function neutralPaths(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const oldPath = join(dir, entry.name);
		const path = join(dir, fileNames.get(entry.name) ?? entry.name);
		if (path !== oldPath) renameSync(oldPath, path);
		if (entry.isDirectory()) {
			neutralPaths(path);
			continue;
		}
		if (!/\.(?:js|mjs|html|css|svg|json|webmanifest)$/.test(path)) continue;
		let text = readFileSync(path, 'utf8');
		for (const [from, to] of pathNames) text = text.replaceAll(from, to);
		writeFileSync(path, text);
	}
}
neutralPaths(native);

// The runtime's bundles name each other by the hash of their bytes
// (`injectDocument.js?<hash>`, build.js), and the server keeps a file asked
// for by its own hash for a year. The protected copies would be asked for
// under the plain files' hashes: a browser that had the plain site keeps
// those URLs, and ran the plain inject in the protected page (a call page
// that never loaded, `Outside directory`). Each hash and the build id are
// given a name of this build's instead (estrogen's names differ from one
// build to the next, so no two builds may share one), and kept.json, which
// the server reads and does not serve, says which file each names.
const renamedHashes = new Map();
const buildNonce = randomBytes(16).toString('hex');
const freshName = (old, length) =>
	createHash('sha256')
		.update(`${buildNonce}\0${old}`)
		.digest('hex')
		.slice(0, length);
const runtimeDir = join(native, 'runtime');
const hashedFiles = [];
for (const entry of readdirSync(runtimeDir, { withFileTypes: true })) {
	if (!entry.isFile()) continue;
	// (the hash build.js named it by is of dist's file, before neutralPaths
	// changed its text above)
	const original = join(dist, entry.name);
	const plainHash = createHash('sha256')
		.update(
			readFileSync(
				existsSync(original) ? original : join(runtimeDir, entry.name),
			),
		)
		.digest('hex')
		.slice(0, 16);
	renamedHashes.set(plainHash, freshName(plainHash, 16));
	hashedFiles.push([entry.name, renamedHashes.get(plainHash)]);
}
const buildInfo = JSON.parse(
	readFileSync(join(runtimeDir, 'build.json'), 'utf8'),
);
const plainBuild = String(buildInfo.build ?? '');
const buildId = /\+([0-9a-f]{8,})$/.exec(plainBuild);
if (buildId)
	renamedHashes.set(
		plainBuild,
		`${plainBuild.slice(0, buildId.index)}+${freshName(buildId[1], buildId[1].length)}`,
	);
(function renameHashes(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			renameHashes(path);
			continue;
		}
		if (!/\.(?:js|mjs|html|json)$/.test(entry.name)) continue;
		const text = readFileSync(path, 'utf8');
		let renamed = text;
		for (const [from, to] of renamedHashes)
			renamed = renamed.replaceAll(from, to);
		if (renamed !== text) writeFileSync(path, renamed);
	}
})(native);
// (and none is left: a file of the runtime named by the plain hash would be
// the plain site's copy, wherever a browser kept it)
for (const name of readdirSync(dist)) {
	if (!/\.(?:js|mjs|wasm|json|html|gz)$/.test(name)) continue;
	const plainHash = createHash('sha256')
		.update(readFileSync(join(dist, name)))
		.digest('hex')
		.slice(0, 16);
	(function find(dir) {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) find(path);
			else if (
				/\.(?:js|mjs|html|json)$/.test(entry.name) &&
				readFileSync(path, 'utf8').includes(plainHash)
			) {
				console.error(
					`build-demo-site: ${relative(native, path)} still names dist/${name} by its plain hash ${plainHash}`,
				);
				process.exit(1);
			}
		}
	})(native);
}
// The HTML shell cannot encrypt a link or the manifest's JSON. Keep their
// protected forms neutral; scripts and runtime URLs take estrogen's VM.
const index = join(native, 'public/index.html');
writeFileSync(
	index,
	readFileSync(index, 'utf8')
		.replaceAll('https://github.com/Fracital/powerMouse', 'https://github.com/')
		// estrogen keeps "wisp server" (demo/estrogen.toml), which markup
		// cannot encrypt; pm/main.js gives the link its tooltip back
		.replaceAll("this page's wisp server", "this page's server")
		.replaceAll('powerMouse', 'Browser')
		.replaceAll('Fracital', 'GitHub'),
);
// The page a load that failed shows says so in its HTML too: the UI's own
// strings keep STomp's name (demo/estrogen.toml keep), encrypted, and this
// text is not a script's
for (const page of ['public/error.html', 'examples/error.html']) {
	const file = join(native, page);
	if (!existsSync(file)) continue;
	writeFileSync(
		file,
		readFileSync(file, 'utf8').replaceAll(
			'STomp could not load',
			'This page could not load',
		),
	);
}
const manifestFile = join(native, 'public/manifest.webmanifest');
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
manifest.name = manifest.short_name = 'Browser';
manifest.description = 'A browser in a page';
for (const handler of manifest.protocol_handlers ?? [])
	handler.protocol = 'web+browser';
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, '\t')}\n`);

// Binary assets and certificates have no literal pool. Mask them at rest and
// restore their exact bytes in the code that already reads them, so filter
// rules and test TLS behavior stay unchanged.
const masked = (bytes) => bytes.map((byte) => byte ^ 0xa5);
const snapshot = join(native, 'runtime/adblock-snapshot.dat.gz');
writeFileSync(
	snapshot,
	gzipSync(
		Buffer.concat([
			Buffer.from('masked0\0'),
			masked(gunzipSync(readFileSync(snapshot))),
		]),
	),
);
for (const name of ['turn-ca.pem', 'webtransport-ca.pem']) {
	const file = join(native, 'public/test', name);
	writeFileSync(
		file,
		`masked0\n${masked(readFileSync(file)).toString('base64')}\n`,
	);
}
cpSync(native, out, { recursive: true });

// The rewriter library's file is four statements (build.js: the light
// library's, then the document bundle's deferred ones, src/version.ts), which
// the runtime cuts out of the file's text and evaluates one at a time, and
// hands to a frame as the text of the function it made (src/inject/
// rewriter.ts fileStatements, deferredText). estrogen gives a file one pool of
// its strings, a variable the file declares first: a statement cut out of
// the file, or a function's text, would name a pool it does not have. So
// each statement is protected as a file of its own, assigning its name bare
// (`<name>=function...;`, which estrogen renames as the runtime's strings),
// and its pool is then moved inside its function, after the directives:
// every text the runtime takes of it carries the pool. The four are joined
// again, one per line.
const LIBRARY = 'runtime/rewriterLib.js';
const LIBRARY_STATEMENTS = [
	'__stompRewriterLight',
	'__stompDeferred',
	'__stompPasskeys',
	'__stompActivation',
];
const statementFile = (index) =>
	join(out, LIBRARY.replace(/\.js$/, `.statement${index}.js`));
{
	const file = readFileSync(join(out, LIBRARY), 'utf8');
	const statements = [];
	let end = file.length;
	for (let index = LIBRARY_STATEMENTS.length - 1; index > 0; index--) {
		const at = file.lastIndexOf(`\nglobalThis.${LIBRARY_STATEMENTS[index]}=`);
		if (at === -1) {
			console.error(
				`build-demo-site: ${LIBRARY} has no ${LIBRARY_STATEMENTS[index]} statement`,
			);
			process.exit(1);
		}
		statements[index] = file.slice(at + 1, end);
		end = at;
	}
	statements[0] = file.slice(0, end);
	statements.forEach((statement, index) => {
		const assignment = `globalThis.${LIBRARY_STATEMENTS[index]}=`;
		if (!statement.startsWith(assignment)) {
			console.error(
				`build-demo-site: ${LIBRARY}'s statement ${index} does not start ${assignment}`,
			);
			process.exit(1);
		}
		writeFileSync(statementFile(index), statement.slice('globalThis.'.length));
	});
	rmSync(join(out, LIBRARY));
}
const HEADER = '/* generated by https://estro.help */';
/** a protected statement's text with its pool moved inside its function */
function poolInside(code, index) {
	const text = code.startsWith(HEADER) ? code.slice(HEADER.length) : code;
	const fail = (why) => {
		console.error(
			`build-demo-site: ${LIBRARY}'s statement ${index} as estrogen wrote it ${why}`,
		);
		process.exit(1);
	};
	const program = parseScript(text, { ecmaVersion: 'latest' });
	const assignment = program.body.at(-1);
	const fn = assignment?.expression?.right;
	if (
		assignment?.type !== 'ExpressionStatement' ||
		assignment.expression.type !== 'AssignmentExpression' ||
		assignment.expression.left.type !== 'Identifier' ||
		fn?.type !== 'FunctionExpression'
	)
		fail('does not end with its assignment');
	const pools = program.body.slice(0, -1);
	if (
		pools.length > 1 ||
		pools.some((node) => node.type !== 'VariableDeclaration')
	)
		fail('has more before its assignment than a pool');
	if (!pools.length) return text.slice(assignment.start, assignment.end);
	let at = fn.body.start + 1;
	for (const node of fn.body.body) {
		if (!node.directive) break;
		at = node.end;
	}
	return (
		text.slice(assignment.start, at) +
		';' +
		text.slice(pools[0].start, pools[0].end) +
		text.slice(at, assignment.end)
	);
}

// the demo's canaries, derived from the source (scripts/demo-canaries.mjs);
// estrogen's own proxy and store names already cover STomp's
const canaries = `${out}.canaries.json`;
const derived = spawnSync(
	process.execPath,
	[join(root, 'scripts/demo-canaries.mjs'), canaries],
	{ cwd: root, stdio: 'inherit' },
);
if (derived.status !== 0) process.exit(1);
const estrogen = join(root, 'node_modules/.bin/estrogen');
const config = join(root, 'demo/estrogen.toml');
// Code that runs for every proxied page (STomp's runtime: the inject on every
// property access, the service worker on every request; the transports, Tor's
// client) and vibeOS's games, which run tight loops, stay out of the VM: it
// made a proxied page 7 to 12 times slower. They take estrogen's literal pool
// and name passes instead (every string encrypted, names renamed), about 1.6
// times the plain demo's time. The demo's own page and its other scripts stay
// in the VM. The gate holds each set to its protection.
const outsideVM = [
	'runtime/**',
	'transport/**',
	'fallback/**',
	'tor/**',
	'public/tor-client/**',
];
const run = (...more) =>
	spawnSync(
		estrogen,
		[
			'--canary',
			canaries,
			'--config',
			config,
			...outsideVM.flatMap((glob) => ['--no-vm-glob', glob]),
			...more,
			out,
		],
		{
			cwd: root,
			encoding: 'utf8',
			maxBuffer: 1 << 28,
		},
	);
const started = Date.now();
const built = run('-v');
const report = `${built.stdout}${built.stderr}`;
writeFileSync(`${out}.estrogen.log`, report);
const summary = report
	.split('\n')
	.filter((line) => /file\(s\)/.test(line))
	.pop();
console.log(
	`build-demo-site: estrogen ${summary ?? '(no summary)'} in ${((Date.now() - started) / 1000).toFixed(1)}s`,
);
if (built.status === 0)
	writeFileSync(
		join(out, LIBRARY),
		HEADER +
			LIBRARY_STATEMENTS.map((name, index) =>
				poolInside(readFileSync(statementFile(index), 'utf8'), index),
			).join('\n'),
	);
for (let index = 0; index < LIBRARY_STATEMENTS.length; index++)
	rmSync(statementFile(index), { force: true });
// The host VM still protects its own code, but the proxy owns its frames'
// DOM hooks. Keep the VM's cross-realm native wrappers out of those frames.
if (built.status === 0) keepNativeRealms(out);
// which hash each runtime file is asked for under, and the hash of its
// protected bytes: the server keeps it for good only while it is that file
writeFileSync(
	join(out, 'kept.json'),
	`${JSON.stringify(
		Object.fromEntries(
			hashedFiles
				.filter(([name]) => existsSync(join(out, 'runtime', name)))
				.map(([name, asked]) => [
					name,
					{
						asked,
						file: createHash('sha256')
							.update(readFileSync(join(out, 'runtime', name)))
							.digest('hex')
							.slice(0, 16),
					},
				]),
		),
		null,
		'\t',
	)}\n`,
);
// (estrogen fails closed: a file that would leak is left as it was. The
// gate still runs, to list every leak at once, and the build fails either way)
if (built.status !== 0) {
	console.error(
		report
			.split('\n')
			.filter((line) => /^estrogen: |error/i.test(line))
			.join('\n'),
	);
	console.error('build-demo-site: estrogen failed');
}
if (plant) {
	// (served files the page never reads, one per form the gate looks for:
	// leaks it must find)
	const planted = {
		'public/leak-plain.json': JSON.stringify({ planted: plant }),
		'public/leak-base64.css': `a{background:url(data:text/plain;base64,${Buffer.from(`x${plant}x`).toString('base64')})}`,
		'public/leak-url.html': `<a href="/?q=${[...plant].map((c) => `%${c.charCodeAt(0).toString(16)}`).join('')}">x</a>`,
	};
	for (const [name, body] of Object.entries(planted))
		writeFileSync(join(out, name), body);
	console.log(
		`build-demo-site: planted ${JSON.stringify(plant)} in ${Object.keys(planted).join(', ')}`,
	);
}
const gateStatus = args.includes('--skip-gate')
	? 0
	: spawnSync(
			process.execPath,
			[
				join(root, 'scripts/demo-leak-gate.mjs'),
				out,
				canaries,
				...outsideVM.flatMap((glob) => ['--outside-vm', glob]),
			],
			{ cwd: root, stdio: 'inherit' },
		).status;
if (holywisp && built.status === 0 && gateStatus === 0) {
	// Flatten the protected demo roots into a standalone static webroot for
	// holyWisp (`holywisp-site.toml`), with static /config.js, /api/tor,
	// /api/status, and /offline.html so zero Node/Express glue is needed.
	rmSync(finalOut, { recursive: true, force: true });
	mkdirSync(finalOut, { recursive: true });
	cpSync(join(out, 'public'), finalOut, { recursive: true });
	for (const dir of ['runtime', 'transport', 'fallback', 'examples']) {
		const from = join(out, dir);
		if (existsSync(from)) renameSync(from, join(finalOut, dir));
	}
	const torFrom = join(out, 'tor');
	if (existsSync(torFrom)) {
		mkdirSync(join(finalOut, 'tor-client'), { recursive: true });
		renameSync(torFrom, join(finalOut, 'tor-client', 'tor'));
	}
	// Real directory copy (no symlinks) because holyWisp opens path components
	// with O_NOFOLLOW. SW-mode Tor loads its worker and assets from /runtime-tor/.
	const runtimeDir = join(finalOut, 'runtime');
	if (existsSync(runtimeDir)) {
		let sidecarCount = 0;
		for (const entry of readdirSync(runtimeDir, { withFileTypes: true })) {
			if (!entry.isFile() || !/\.(?:m?js)$/.test(entry.name)) continue;
			const fullPath = join(runtimeDir, entry.name);
			const raw = readFileSync(fullPath);
			const br = brotliCompressSync(raw, {
				params: {
					[zlibConstants.BROTLI_PARAM_QUALITY]: 6,
					[zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
				},
			});
			if (br.length < raw.length) writeFileSync(`${fullPath}.br`, br);
			const gz = gzipSync(raw, { level: 9 });
			if (gz.length < raw.length) writeFileSync(`${fullPath}.gz`, gz);
			sidecarCount++;
		}
		console.log(
			`build-demo-site: precompressed ${sidecarCount} runtime JS/MJS file(s) (.br/.gz)`,
		);
		cpSync(runtimeDir, join(finalOut, 'runtime-tor'), { recursive: true });
	}
	// Hash each transport directory so a new estrogen build never collides with
	// a browser's 1-hour HTTP cache of the previous build's /transport/index.mjs
	// (whose obfuscated wisp property name differs per build).
	const hashDir = (dirPath) => {
		const h = createHash('sha256');
		const walk = (p) => {
			if (!existsSync(p)) return;
			const entries = readdirSync(p, { withFileTypes: true }).sort((a, b) =>
				a.name.localeCompare(b.name),
			);
			for (const entry of entries) {
				const full = join(p, entry.name);
				if (entry.isDirectory()) walk(full);
				else if (entry.isFile()) {
					h.update(relative(dirPath, full));
					h.update('\0');
					h.update(readFileSync(full));
				}
			}
		};
		walk(dirPath);
		return h.digest('hex').slice(0, 12);
	};
	const transportConfig = {};
	for (const [key, dirName] of [
		['primary', 'transport'],
		['secondary', 'fallback'],
	]) {
		const baseDir = join(finalOut, dirName);
		if (existsSync(baseDir)) {
			const digest = hashDir(baseDir);
			const versionedDir = join(baseDir, digest);
			mkdirSync(versionedDir, { recursive: true });
			for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
				if (entry.name === digest) continue;
				cpSync(join(baseDir, entry.name), join(versionedDir, entry.name), {
					recursive: true,
				});
			}
			transportConfig[key] = `/${dirName}/${digest}/`;
		} else {
			transportConfig[key] = `/${dirName}/`;
		}
	}
	// Version the Tor client module graph too so a new estrogen build never
	// collides with a cached /tor-client/transport.mjs (or its sibling imports
	// or shared worker), whose obfuscated wisp property name differs per build.
	const torClientDir = join(finalOut, 'tor-client');
	const torClientConfig = {
		wasm: '/tor-client/tor/client_bg.wasm',
	};
	if (existsSync(torClientDir)) {
		const torDigest = createHash('sha256')
			.update(hashDir(torClientDir))
			.update('\0')
			.update(transportConfig.primary ?? '')
			.digest('hex')
			.slice(0, 12);
		const primaryImport = `..${transportConfig.primary}index.mjs`;
		for (const entry of readdirSync(torClientDir, { withFileTypes: true })) {
			if (!entry.isFile() || !/\.(?:js|mjs)$/.test(entry.name)) continue;
			const filePath = join(torClientDir, entry.name);
			const source = readFileSync(filePath, 'utf8');
			const rewritten = source
				.replaceAll("'../transport/index.mjs'", `'${primaryImport}'`)
				.replaceAll('"../transport/index.mjs"', `"${primaryImport}"`)
				.replace(
					/(["'])(\.\/[A-Za-z0-9._-]+\.(?:mjs|js))\1/g,
					(match, quote, spec) => `${quote}${spec}?${torDigest}${quote}`,
				);
			if (rewritten !== source) writeFileSync(filePath, rewritten);
		}
		torClientConfig.module = `/tor-client/transport.mjs?${torDigest}`;
		torClientConfig.sharedWorker = `/tor-client/shared.mjs?${torDigest}`;
	}
	const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
	let protectedBuild = null;
	try {
		protectedBuild = JSON.parse(
			readFileSync(join(finalOut, 'runtime/build.json'), 'utf8'),
		);
	} catch {
		// build.json absent
	}
	const shellAssets = [
		'runtime/Controller.js',
		'runtime/SearchBuilder.js',
		'runtime/omnibox.js',
		'pm/main.js',
		'pm/extensions-page.js',
		'pm/vault-ui.js',
		'pm/ads.js',
		'pm/profile.js',
		'pm/theme.js',
	];
	const shellHasher = createHash('sha256').update(`${buildNonce}\0`);
	for (const rel of shellAssets) {
		const p = join(finalOut, rel);
		if (existsSync(p)) {
			shellHasher.update(rel);
			shellHasher.update('\0');
			shellHasher.update(readFileSync(p));
		}
	}
	const shellBuildStamp = shellHasher.digest('hex').slice(0, 12);
	let userAgentsConfig;
	try {
		const ua = createUserAgents({ warm: false });
		await ua.refresh();
		userAgentsConfig = ua.current();
	} catch {
		userAgentsConfig = null;
	}
	const staticConfig = {
		...(process.env.STOMP_WISP_URL && { relay: process.env.STOMP_WISP_URL }),
		http3: true,
		webTransport: { discovery: '/webtransport.json' },
		remoteWorker: '/_rw',
		shieldsDefaults: true,
		torClient: torClientConfig,
		...(userAgentsConfig && { userAgent: userAgentsConfig }),
		version: pkg.version,
		...(protectedBuild && { build: protectedBuild }),
		shellBuild: shellBuildStamp,
		transports: transportConfig,
	};
	const configJsText = `window.BROWSER_CONFIG = ${JSON.stringify(staticConfig)};\n`;
	writeFileSync(join(finalOut, 'config.js'), configJsText);
	const finalIndexPath = join(finalOut, 'index.html');
	if (existsSync(finalIndexPath)) {
		const html = readFileSync(finalIndexPath, 'utf8');
		let updatedHtml = html.replace(
			/\b(src|href)=(["']?)(\/(?:config\.js|pm\/[^"'\s>?]+|runtime\/[^"'\s>?]+))\2/g,
			(match, attr, quote, urlPath) => {
				const filePath = join(finalOut, urlPath.slice(1));
				if (!existsSync(filePath)) return match;
				const isShellCode =
					urlPath === '/config.js' || /\.(?:js|mjs|css)$/.test(urlPath);
				const digest = isShellCode
					? shellBuildStamp
					: createHash('sha256')
							.update(readFileSync(filePath))
							.digest('hex')
							.slice(0, 12);
				return `${attr}=${quote}${urlPath}?${digest}${quote}`;
			},
		);
		const metaTag = `<meta name="shell-build" content="${shellBuildStamp}">`;
		if (/<head(?:\s[^>]*)?>/i.test(updatedHtml)) {
			updatedHtml = updatedHtml.replace(
				/<head(?:\s[^>]*)?>/i,
				(open) => `${open}${metaTag}`,
			);
		}
		if (updatedHtml !== html) writeFileSync(finalIndexPath, updatedHtml);
	}
	mkdirSync(join(finalOut, 'api'), { recursive: true });
	writeFileSync(join(finalOut, 'api/tor'), '{"state":"client"}\n');
	const builtAtMs = Date.now();
	writeFileSync(
		join(finalOut, 'api/status'),
		`${JSON.stringify({ uptime: 0, startedAt: builtAtMs, version: pkg.version, build: protectedBuild })}\n`,
	);
	try {
		const repoSlug = 'Fracital/powerMouse';
		const repoUrl = `https://github.com/${repoSlug}`;
		const ghHeaders = {
			Accept: 'application/vnd.github+json',
			'User-Agent': 'powerMouse-build',
			...(process.env.GITHUB_TOKEN && {
				Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
			}),
		};
		let commits = [];
		const avatarUrls = new Map();
		try {
			const ghRes = await fetch(
				`https://api.github.com/repos/${repoSlug}/commits?per_page=30`,
				{ headers: ghHeaders, signal: AbortSignal.timeout(8000) },
			);
			if (ghRes.ok) {
				const raw = await ghRes.json();
				if (Array.isArray(raw) && raw.length > 0) {
					commits = raw.map((c) => {
						const authorName =
							c.commit?.author?.name || c.author?.login || 'unknown';
						const avKey = c.author?.login || authorName;
						const rawAv = c.author?.avatar_url
							? `${c.author.avatar_url}${c.author.avatar_url.includes('?') ? '&' : '?'}s=48`
							: null;
						if (rawAv) avatarUrls.set(avKey, rawAv);
						return {
							sha: String(c.sha || '').slice(0, 7),
							url: c.html_url || `${repoUrl}/commit/${c.sha}`,
							message: String(c.commit?.message || '').split('\n')[0],
							author: authorName,
							date: c.commit?.author?.date || c.commit?.committer?.date || '',
							deployed: true,
							_avKey: rawAv ? avKey : null,
						};
					});
				}
			}
		} catch {
			// Fall back to local git log below if GitHub API is unreachable.
		}
		if (commits.length === 0) {
			const gitLog = spawnSync(
				'git',
				['log', '-n', '30', '--format=%H%x1f%an%x1f%aI%x1f%s'],
				{ cwd: root, encoding: 'utf8' },
			);
			if (gitLog.status === 0 && gitLog.stdout) {
				commits = gitLog.stdout
					.split('\n')
					.map((line) => line.trim())
					.filter(Boolean)
					.map((line) => {
						const [fullSha, author, date, ...msgParts] = line.split('\x1f');
						const sha = String(fullSha || '').slice(0, 7);
						return {
							sha,
							url: `${repoUrl}/commit/${fullSha}`,
							message: msgParts.join(' '),
							author: author || 'unknown',
							date: date || '',
							deployed: true,
							_avKey: null,
						};
					});
			}
		}
		if (commits.length > 0) {
			const localAvatars = new Map();
			if (avatarUrls.size > 0) {
				const avatarsDir = join(finalOut, 'api/avatars');
				mkdirSync(avatarsDir, { recursive: true });
				await Promise.all(
					[...avatarUrls.entries()].map(async ([login, avUrl]) => {
						try {
							const res = await fetch(avUrl, {
								headers: { 'User-Agent': 'powerMouse-build' },
								signal: AbortSignal.timeout(5000),
							});
							if (!res.ok) return;
							const ct = res.headers.get('content-type') || '';
							if (!/^image\//i.test(ct)) return;
							const buf = Buffer.from(await res.arrayBuffer());
							if (buf.length === 0) return;
							const ext = ct.includes('jpeg')
								? 'jpg'
								: ct.includes('webp')
									? 'webp'
									: 'png';
							const hash = createHash('sha256')
								.update(buf)
								.digest('hex')
								.slice(0, 12);
							const fileName = `${hash}.${ext}`;
							writeFileSync(join(avatarsDir, fileName), buf);
							localAvatars.set(login, `/api/avatars/${fileName}`);
						} catch {
							// Skip failed avatar fetch; client renders placeholder.
						}
					}),
				);
			}
			const finalCommits = commits.map(({ _avKey, ...rest }) => ({
				...rest,
				...(_avKey && localAvatars.has(_avKey)
					? { avatar: localAvatars.get(_avKey) }
					: {}),
			}));
			const rawBytes = Buffer.from(
				JSON.stringify({
					repo: repoSlug,
					url: repoUrl,
					commits: finalCommits,
				}),
				'utf8',
			);
			const keyBytes = createHash('sha256')
				.update(`${builtAtMs}:${finalCommits[0].sha}`)
				.digest()
				.subarray(0, 16);
			const masked = Buffer.allocUnsafe(rawBytes.length);
			for (let i = 0; i < rawBytes.length; i++) {
				masked[i] = rawBytes[i] ^ keyBytes[i % keyBytes.length];
			}
			writeFileSync(
				join(finalOut, 'api/commits'),
				`${JSON.stringify({ k: keyBytes.toString('base64'), v: masked.toString('base64') })}\n`,
			);
		}
	} catch {
		// git/GitHub unavailable; client falls back to fetching commits over Wisp
	}
	for (const name of ['offline.html', 'offline.html.sha256']) {
		const src = join(root, 'build', name);
		if (existsSync(src)) cpSync(src, join(finalOut, name));
	}
	const montserratFiles = join(
		root,
		'node_modules/@fontsource/montserrat/files',
	);
	if (existsSync(montserratFiles)) {
		mkdirSync(join(finalOut, 'fonts/montserrat'), { recursive: true });
		cpSync(montserratFiles, join(finalOut, 'fonts/montserrat'), {
			recursive: true,
		});
	}
	rmSync(out, { recursive: true, force: true });
	rmSync(native, { recursive: true, force: true });
	rmSync(`${out}.estrogen.log`, { force: true });
	console.log(
		`build-demo-site: staged standalone holyWisp root at ${finalOut}`,
	);
}
process.exit(built.status === 0 && gateStatus === 0 ? 0 : 1);
