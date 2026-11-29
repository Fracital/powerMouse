// Compatibility with the pinned @sysce/estrogen 0.5.9 VM runtime. Its
// Function.toString registration walks descendant windows and installs
// document methods made in the host realm. Chrome then gives parser nodes
// the host's prototypes: Svelte hydration bypasses the proxy's DOM hooks.
// The host marks frames whose own runtime handles native APIs. Leave that
// subtree alone; keep the VM, its native appearance and all other realms.
// Replace this adapter with an upstream realm opt-out when available.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function* files(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) yield* files(path);
		else if (/\.m?js$/.test(entry.name)) yield path;
	}
}

// Names the boundary declares beside the walker. The chunk must not use them.
const NAMES = ['$nrA', '$nrF', '$nrP', '$nrH'];

/**
 * One VM chunk's source with the native realm boundary in its window walker,
 * or null when the chunk has no VM runtime.
 */
export function keepNativeRealmsIn(source, path = '(source)') {
	// The VM's cross-realm registrar protocol, and its minified window
	// walker. Names change between chunks; the structure does not.
	if (!source.includes('q7Xv0k2Lm9')) return null;
	const walker =
		/function ([$\w]+)\(([$\w]+)\)\{if\(!\2\)return;try\{[$\w]+\(\2\)\}catch\([$\w]+\)\{\}let /g;
	const matches = [...source.matchAll(walker)];
	// Do not silently ship the known-broken combination if the VM
	// runtime changes. The normal canary/coverage gate still runs.
	if (matches.length !== 1)
		throw new Error(`Unrecognized estrogen realm walker in ${path}`);
	for (const name of NAMES)
		if (source.includes(name))
			throw new Error(`estrogen chunk ${path} already uses ${name}`);
	const match = matches[0];
	const win = match[2];
	const at = match.index + `function ${match[1]}(${win}){`.length;
	// The frame's own frameElement and parent are the proxy's hooks once
	// STomp runs in it, and the hook reads parent through a getter this VM
	// wraps to walk what it returns: a check through them re-enters the
	// walker without end (a Google search froze the tab, 2026-11-29). So
	// the check uses the host's getters, taken before the walker wraps
	// them, and climbs to the top: a frame inside a marked frame (a
	// proxied page's own iframe) belongs to that frame's runtime too.
	const natives =
		'const $nrA=Reflect.apply;let $nrF,$nrP,$nrH;' +
		'try{$nrF=Object.getOwnPropertyDescriptor(globalThis,"frameElement")?.get;' +
		'$nrP=Object.getOwnPropertyDescriptor(globalThis,"parent")?.get;' +
		'$nrH=Element.prototype.hasAttribute}catch{}';
	// Without the host's getters (a realm that has no frames) the old
	// check through the window's own frameElement still keeps hydration
	// in the frame's realm.
	const guard =
		`try{if(${win}!==globalThis){if($nrF&&$nrP&&$nrH)` +
		`for(let w=${win},k=0;k<64;k++){const f=$nrA($nrF,w,[]);if(!f)break;` +
		'if($nrA($nrH,f,["data-native-realm"]))return;' +
		'const p=$nrA($nrP,w,[]);if(!p||p===w)break;w=p}' +
		`else if(${win}.frameElement?.hasAttribute("data-native-realm"))return}}catch{}`;
	return (
		source.slice(0, match.index) +
		natives +
		source.slice(match.index, at) +
		guard +
		source.slice(at)
	);
}

export function keepNativeRealms(site) {
	let changed = 0;
	for (const path of files(site)) {
		const patched = keepNativeRealmsIn(readFileSync(path, 'utf8'), path);
		if (patched === null) continue;
		writeFileSync(path, patched);
		changed++;
	}
	if (!changed) throw new Error('Missing estrogen VM realm walker');
	console.log(`build-demo-site: native realm boundary in ${changed} VM chunks`);
}
