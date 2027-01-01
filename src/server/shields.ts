// The per-site shields the controller plumbs to the service worker (the demo's
// content-blocker UI, docs/adblock.md "Per-site shields"). One store per
// server, set as a whole by the controller's `shields` RPC and consulted by
// the request path and the document builder before each privacy layer runs.
//
// A host with no entry of its own is governed by the `'*'` entry of the
// pushed list when the controller sends one: the demo's "goodies on by
// default" (the blocker on, HTTPS upgraded, third-party cookies blocked,
// fingerprint emulation on), keyed under `'*'` so it reaches every host
// without an entry each. With no `'*'` entry the no-entry host is neutral,
// as it always was (the blocker on as the controller configured it, no
// forced HTTPS upgrade, cookies as SameSite allows), so a controller that
// sends neither, every test suite's own and the demo opted out of defaults,
// is unchanged. A host's own entry overrides the default. The master toggle
// (enabled=false) turns every layer off for the host without touching STomp's
// core rewriting.
import {
	FP_DEFAULT_ON,
	FP_DEFAULT_ON_SURFACES,
	FP_SURFACES,
	shieldsDown,
	type FpSurface,
	type SiteShields,
} from '../blocker/types';

const UPPER_ASCII_RE = /[A-Z]/;
const lowerHost = (host: string) =>
	UPPER_ASCII_RE.test(host) ? host.toLowerCase() : host;

function isOnion(host: string): boolean {
	let len = host.length;
	while (len > 0 && host.charCodeAt(len - 1) === 46) len--;
	if (len < 6) return false;
	return (
		host.charCodeAt(len - 6) === 46 &&
		(host.charCodeAt(len - 5) | 32) === 111 &&
		(host.charCodeAt(len - 4) | 32) === 110 &&
		(host.charCodeAt(len - 3) | 32) === 105 &&
		(host.charCodeAt(len - 2) | 32) === 111 &&
		(host.charCodeAt(len - 1) | 32) === 110
	);
}

export class ShieldsStore {
	#map = new Map<string, SiteShields>();
	/**
	 * The per-session farbling seed, carried to a document (Config.fingerprintSeed)
	 * when a seeded surface is active and mixed there with the document's eTLD+1,
	 * so a site's canvas/webgl/audio noise is deterministic within itself but
	 * unique across sites. The controller owns it and sends it with the shields
	 * (kept in the host origin's storage, so it is stable across reloads, tabs and
	 * this worker restarting); until then this random fallback serves, so a worker
	 * with no controller yet still farbles consistently within its own lifetime.
	 * The page never reads it, only its noise, so it is no fingerprint of its own.
	 */
	#seed: number = (() => {
		try {
			const bytes = new Uint32Array(1);
			crypto.getRandomValues(bytes);
			return bytes[0] >>> 0;
		} catch (error) {
			return (Math.random() * 0x100000000) >>> 0;
		}
	})();
	get seed(): number {
		return this.#seed;
	}
	/**
	 * The baseline a host with no entry of its own is governed by: the `'*'`
	 * entry of the pushed list, when the controller sends one (the demo's
	 * "goodies on by default", keyed under `'*'`). Without it a no-entry host
	 * is neutral, as it always was, so a controller that sends no `'*'` entry
	 * (every test's own, the demo opted out) is unchanged.
	 */
	#default: SiteShields | undefined;

	/**
	 * Replace the whole allowlist (the controller sends it as one list). `seed`
	 * is the controller's persisted farbling seed, when it sent one: a valid
	 * 32-bit integer replaces the fallback, so every document of this worker
	 * farbles with the same per-session seed the controller keeps.
	 */
	set(list: SiteShields[], seed?: number): void {
		if (
			typeof seed === 'number' &&
			Number.isInteger(seed) &&
			seed >= 0 &&
			seed <= 0xffffffff
		)
			this.#seed = seed;
		this.#map.clear();
		this.#default = undefined;
		for (let i = 0; i < list.length; i++) {
			const entry = list[i];
			if (!entry || !entry.host) continue;
			if (entry.host === '*') this.#default = entry;
			else this.#map.set(lowerHost(entry.host), entry);
		}
	}

	/**
	 * The entry that governs the host: its own, or the `'*'` default when it
	 * has none (undefined when there is neither, which is the neutral host)
	 */
	get(host: string): SiteShields | undefined {
		if (!host || !this.#map.size) return this.#default;
		return this.#map.get(lowerHost(host)) ?? this.#default;
	}

	/** the master toggle is down for the host: every layer off */
	down(host: string): boolean {
		return shieldsDown(this.get(host));
	}

	/**
	 * Whether the ad/tracker blocker runs for the host: off when shields are
	 * down or the blocker is in "allow all" mode. 'aggressive' and 'standard'
	 * both run it; standard leaves a first-party request to the host's own
	 * filters (`standard`).
	 */
	blocks(host: string): boolean {
		const entry = this.get(host);
		if (!entry) return true; // neutral: the blocker runs as configured
		return entry.enabled && entry.mode !== 'allow';
	}

	/**
	 * Whether the host's blocker is in standard mode, where the lists leave
	 * a first-party request alone and only the host's own filters judge it
	 * (Blocker.decide). A host with no entry is neutral: every request is
	 * judged by every list, as before shields existed.
	 */
	standard(host: string): boolean {
		const entry = this.get(host);
		return !!entry && entry.enabled && entry.mode === 'standard';
	}

	/**
	 * Whether the host's requests are upgraded to HTTPS (shields up, 'upgrade'
	 * or 'strict'), unless the user went on to the host over http from the
	 * strict interstitial (allowHttp)
	 */
	httpsUpgrade(host: string): boolean {
		const key = host ? lowerHost(host) : '';
		const entry =
			(key && this.#map.size ? this.#map.get(key) : undefined) ?? this.#default;
		if (
			!entry ||
			shieldsDown(entry) ||
			(entry.httpsUpgrade !== 'upgrade' && entry.httpsUpgrade !== 'strict')
		)
			return false;
		if (this.#httpAllowed.size > 0 && this.#httpAllowed.has(key)) return false;
		// .onion services are already end-to-end encrypted by Tor v3 and
		// typically serve plain HTTP on port 80 with no port 443 TLS
		return !isOnion(key);
	}

	/**
	 * Whether the host is HTTPS only ('strict', Brave's "require HTTPS"):
	 * its top-level page is upgraded as well, and an upgraded page whose
	 * https load fails at the connection or at TLS gets the interstitial
	 * (./httpsOnly.ts), never the http page in its place. 'upgrade' leaves
	 * the top-level page as it was asked for, so a host with no https still
	 * loads.
	 */
	httpsOnly(host: string): boolean {
		const key = host ? lowerHost(host) : '';
		const entry =
			(key && this.#map.size ? this.#map.get(key) : undefined) ?? this.#default;
		if (!entry || shieldsDown(entry) || entry.httpsUpgrade !== 'strict')
			return false;
		if (this.#httpAllowed.size > 0 && this.#httpAllowed.has(key)) return false;
		return !isOnion(key);
	}

	/**
	 * The hosts the user went on to over http from the strict interstitial,
	 * kept for the worker's life (Chrome's HTTPS-Only Mode keeps its
	 * exceptions for the session) and across shield pushes
	 */
	#httpAllowed = new Set<string>();
	allowHttp(host: string): void {
		if (host) this.#httpAllowed.add(lowerHost(host));
	}

	/**
	 * The cookie policy for the host's requests: 'allow' sends cookies as
	 * STomp would anyway (SameSite), 'third-party' drops them on cross-site
	 * requests, 'all' ("block all cookies") sends none. Neutral (no entry) and
	 * shields-down are 'allow'.
	 */
	cookies(host: string): 'all' | 'third-party' | 'allow' {
		const entry = this.get(host);
		if (!entry || shieldsDown(entry)) return 'allow';
		return entry.cookies ?? 'allow';
	}

	/**
	 * Whether the page's own scripts are blocked for the host (the inject
	 * enforces `script-src 'none'` against the page's code, src/csp.ts stage 2;
	 * STomp's own inject is exempt). Off unless an entry turns it on, and off
	 * when shields are down: destructive, so never a default.
	 */
	blockScripts(host: string): boolean {
		const entry = this.get(host);
		if (!entry || shieldsDown(entry)) return false;
		return !!entry.blockScripts;
	}

	/**
	 * The fingerprint surfaces STomp actively protects for the host (the shell
	 * carries these to the inject as `Config.fingerprintOn`, and the
	 * FingerprintModule installs a hook for each). A surface with no per-site
	 * flag takes its default (FP_DEFAULT_ON: `performanceMemory` on, every
	 * farbling/limiting surface off), so a neutral host and the "goodies on"
	 * default both protect `performanceMemory` alone. The master
	 * `blockFingerprinting` off, or shields down, protects nothing.
	 */
	fingerprintOn(host: string): FpSurface[] {
		const entry = this.get(host);
		if (!entry) return [...FP_DEFAULT_ON_SURFACES];
		if (shieldsDown(entry) || entry.blockFingerprinting === false) return [];
		const fp = entry.fingerprint;
		if (!fp) return [...FP_DEFAULT_ON_SURFACES];
		const on: FpSurface[] = [];
		for (let i = 0; i < FP_SURFACES.length; i++) {
			const surface = FP_SURFACES[i];
			const v = fp[surface];
			if (v === undefined ? FP_DEFAULT_ON[surface] : v) on.push(surface);
		}
		return on;
	}

	/**
	 * The active set to put in a document's config, or undefined when it is the
	 * default (`performanceMemory` alone): the shell then omits `fingerprintOn`
	 * and the inject defaults to it, so a default page's config is unchanged by
	 * this feature and no field rides on every request.
	 */
	fingerprintConfig(host: string): FpSurface[] | undefined {
		const entry = this.get(host);
		if (!entry) return undefined;
		if (shieldsDown(entry) || entry.blockFingerprinting === false) return [];
		const fp = entry.fingerprint;
		if (!fp) return undefined;
		let differs = false;
		for (let i = 0; i < FP_SURFACES.length; i++) {
			const surface = FP_SURFACES[i];
			const v = fp[surface];
			if (v !== undefined && !!v !== FP_DEFAULT_ON[surface]) {
				differs = true;
				break;
			}
		}
		if (!differs) return undefined;
		const on: FpSurface[] = [];
		for (let i = 0; i < FP_SURFACES.length; i++) {
			const surface = FP_SURFACES[i];
			const v = fp[surface];
			if (v === undefined ? FP_DEFAULT_ON[surface] : v) on.push(surface);
		}
		return on;
	}

	/** whether STomp protects a given fingerprint surface for the host */
	fingerprintSurface(host: string, surface: FpSurface): boolean {
		const entry = this.get(host);
		if (!entry) return FP_DEFAULT_ON[surface];
		if (shieldsDown(entry) || entry.blockFingerprinting === false) return false;
		const fp = entry.fingerprint;
		if (!fp) return FP_DEFAULT_ON[surface];
		const v = fp[surface];
		return v === undefined ? FP_DEFAULT_ON[surface] : !!v;
	}

	/**
	 * Whether STomp's fingerprint protection runs for the host at all (the
	 * master): true unless every surface is off (`blockFingerprinting` off or
	 * shields down). On everywhere by default, since `performanceMemory` is.
	 */
	fingerprint(host: string): boolean {
		const entry = this.get(host);
		if (!entry) return FP_DEFAULT_ON_SURFACES.length > 0;
		if (shieldsDown(entry) || entry.blockFingerprinting === false) return false;
		const fp = entry.fingerprint;
		if (!fp) return FP_DEFAULT_ON_SURFACES.length > 0;
		for (let i = 0; i < FP_SURFACES.length; i++) {
			const surface = FP_SURFACES[i];
			const v = fp[surface];
			if (v === undefined ? FP_DEFAULT_ON[surface] : v) return true;
		}
		return false;
	}
}
