#!/bin/sh
# Self-contained POSIX installer for the stomp CLI (@sysce/stomp).
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/Fracital/powerMouse/master/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/Fracital/powerMouse/master/install.sh | sh -s -- --version nightly
set -eu

STOMP_PACKAGE="@sysce/stomp"
STOMP_VERSION="${STOMP_VERSION:-nightly}"
STOMP_REGISTRY="${STOMP_REGISTRY:-https://registry.npmjs.org}"
STOMP_NODE_VERSION="${STOMP_NODE_VERSION:-v22.14.0}"
STOMP_NODE_MIRROR="${STOMP_NODE_MIRROR:-https://nodejs.org/dist}"
STOMP_STANDALONE_NODE="${STOMP_STANDALONE_NODE:-0}"
STOMP_USE_NPM="${STOMP_USE_NPM:-0}"
STOMP_INSTALL_DIR="${STOMP_INSTALL_DIR:-}"
STOMP_PREFIX="${STOMP_PREFIX:-}"
STOMP_NO_COMPLETIONS="${STOMP_NO_COMPLETIONS:-0}"
STOMP_TARBALL_URL="${STOMP_TARBALL_URL:-}"
STOMP_TARBALL_SHA1="${STOMP_TARBALL_SHA1:-}"
STOMP_TARBALL_SHA256="${STOMP_TARBALL_SHA256:-}"

usage() {
	cat <<'EOF'
stomp CLI installer (Linux, macOS, Windows Git Bash/MSYS2/Cygwin, FreeBSD/OpenBSD)

Usage:
  install.sh [options]

Options:
  -v, --version <tag|semver>  Version or dist-tag to install (default: nightly)
  --home <dir>                Installation root (default: $HOME/.stomp)
  --prefix <dir>              Prefix for bin and completions (default: $HOME/.local)
  --bin-dir <dir>             Executable wrapper directory (default: <prefix>/bin)
  --tarball <url>             Install directly from a .tgz URL or file:// path
  --standalone-node           Always install a private Node.js v22 LTS runtime
  --use-npm                   Install with npm install --prefix instead of direct tarball
  --no-completions            Skip automatic bash tab-completion setup
  -h, --help                  Show this help message

Environment overrides:
  STOMP_VERSION, STOMP_HOME, STOMP_INSTALL_DIR, STOMP_BIN_DIR,
  STOMP_NO_COMPLETIONS, STOMP_TARBALL_URL, STOMP_TARBALL_SHA256,
  STOMP_STANDALONE_NODE, STOMP_NODE_VERSION, STOMP_NODE_MIRROR,
  STOMP_REGISTRY, STOMP_USE_NPM
EOF
}

log() {
	printf '[stomp] %s\n' "$*"
}

warn() {
	printf '[stomp] warning: %s\n' "$*" >&2
}

die() {
	printf '[stomp] error: %s\n' "$*" >&2
	exit 1
}

while [ "$#" -gt 0 ]; do
	case "$1" in
		-h|--help)
			usage
			exit 0
			;;
		-v|--version)
			[ "$#" -ge 2 ] || die "--version requires a value"
			STOMP_VERSION="$2"
			shift 2
			;;
		--version=*)
			STOMP_VERSION="${1#*=}"
			shift
			;;
		--home)
			[ "$#" -ge 2 ] || die "--home requires a directory"
			STOMP_HOME="$2"
			shift 2
			;;
		--home=*)
			STOMP_HOME="${1#*=}"
			shift
			;;
		--prefix)
			[ "$#" -ge 2 ] || die "--prefix requires a directory"
			STOMP_PREFIX="$2"
			shift 2
			;;
		--prefix=*)
			STOMP_PREFIX="${1#*=}"
			shift
			;;
		--bin-dir|--prefix-bin)
			[ "$#" -ge 2 ] || die "--bin-dir requires a directory"
			STOMP_BIN_DIR="$2"
			shift 2
			;;
		--bin-dir=*|--prefix-bin=*)
			STOMP_BIN_DIR="${1#*=}"
			shift
			;;
		--tarball)
			[ "$#" -ge 2 ] || die "--tarball requires a URL or path"
			STOMP_TARBALL_URL="$2"
			shift 2
			;;
		--tarball=*)
			STOMP_TARBALL_URL="${1#*=}"
			shift
			;;
		--standalone-node)
			STOMP_STANDALONE_NODE="1"
			shift
			;;
		--use-npm)
			STOMP_USE_NPM="1"
			shift
			;;
		--no-completions)
			STOMP_NO_COMPLETIONS="1"
			shift
			;;
		*)
			die "unknown option: $1 (run with --help for usage)"
			;;
	esac
done

if [ -z "${HOME:-}" ]; then
	HOME="$( (cd ~ 2>/dev/null && pwd) || pwd )"
fi

STOMP_HOME="${STOMP_HOME:-$HOME/.stomp}"
EFFECTIVE_PREFIX="${STOMP_PREFIX:-${STOMP_INSTALL_DIR:-}}"
if [ -n "$EFFECTIVE_PREFIX" ] && [ -z "${STOMP_BIN_DIR:-}" ]; then
	STOMP_BIN_DIR="${EFFECTIVE_PREFIX%/}/bin"
fi
if [ -z "${STOMP_BIN_DIR:-}" ]; then
	if [ "$(id -u 2>/dev/null || echo 1)" = "0" ] && [ -d "/usr/local/bin" ] && [ -w "/usr/local/bin" ]; then
		STOMP_BIN_DIR="/usr/local/bin"
	else
		STOMP_BIN_DIR="$HOME/.local/bin"
	fi
fi
if [ -n "$EFFECTIVE_PREFIX" ]; then
	COMPLETION_PREFIX="${EFFECTIVE_PREFIX%/}"
else
	case "$STOMP_BIN_DIR" in
		*/bin) COMPLETION_PREFIX="${STOMP_BIN_DIR%/bin}" ;;
		*) COMPLETION_PREFIX="$HOME/.local" ;;
	esac
fi

has_cmd() {
	command -v "$1" >/dev/null 2>&1
}

fetch_file() {
	src="$1"
	dest="$2"
	case "$src" in
		file://*)
			local_path="${src#file://}"
			[ -f "$local_path" ] || die "local file not found: $local_path"
			cp "$local_path" "$dest"
			return 0
			;;
		/*|./*|../*)
			[ -f "$src" ] || die "local file not found: $src"
			cp "$src" "$dest"
			return 0
			;;
	esac
	if has_cmd curl; then
		curl -fsSL --retry 3 --connect-timeout 15 -o "$dest" "$src"
	elif has_cmd wget; then
		wget -q -T 15 -O "$dest" "$src"
	else
		die "curl or wget is required to download $src"
	fi
}

fetch_stdout() {
	src="$1"
	case "$src" in
		file://*)
			local_path="${src#file://}"
			[ -f "$local_path" ] || die "local file not found: $local_path"
			cat "$local_path"
			return 0
			;;
	esac
	if has_cmd curl; then
		curl -fsSL --retry 3 --connect-timeout 15 "$src"
	elif has_cmd wget; then
		wget -q -T 15 -O - "$src"
	else
		die "curl or wget is required to download $src"
	fi
}

compute_sha256() {
	target="$1"
	if has_cmd sha256sum; then
		sha256sum "$target" | awk '{print $1}'
	elif has_cmd shasum; then
		shasum -a 256 "$target" | awk '{print $1}'
	elif has_cmd openssl; then
		openssl dgst -sha256 "$target" | awk '{print $NF}'
	elif has_cmd certutil; then
		win_target="$target"
		if has_cmd cygpath; then
			win_target="$(cygpath -w "$target")"
		fi
		certutil -hashfile "$win_target" SHA256 | awk 'NR==2 {gsub(/\r/, ""); print tolower($0)}'
	else
		echo ""
	fi
}

compute_sha1() {
	target="$1"
	if has_cmd sha1sum; then
		sha1sum "$target" | awk '{print $1}'
	elif has_cmd shasum; then
		shasum -a 1 "$target" | awk '{print $1}'
	elif has_cmd openssl; then
		openssl dgst -sha1 "$target" | awk '{print $NF}'
	else
		echo ""
	fi
}

detect_platform() {
	raw_os="$(uname -s 2>/dev/null || echo unknown)"
	raw_arch="$(uname -m 2>/dev/null || echo unknown)"
	IS_WINDOWS_POSIX="0"
	IS_WSL="0"
	BSD_KIND=""

	case "$raw_os" in
		Linux|linux)
			NODE_OS="linux"
			if grep -qi microsoft /proc/version 2>/dev/null || [ -n "${WSL_DISTRO_NAME:-}" ]; then
				IS_WSL="1"
			fi
			;;
		Darwin|darwin)
			NODE_OS="darwin"
			;;
		MINGW*|MSYS*|CYGWIN*)
			NODE_OS="win"
			IS_WINDOWS_POSIX="1"
			win_arch="${PROCESSOR_ARCHITEW6432:-${PROCESSOR_ARCHITECTURE:-$raw_arch}}"
			case "$win_arch" in
				ARM64|arm64|aarch64) raw_arch="arm64" ;;
				AMD64|amd64|x86_64) raw_arch="x86_64" ;;
			esac
			;;
		FreeBSD|freebsd|OpenBSD|openbsd)
			NODE_OS="bsd"
			BSD_KIND="$(printf '%s' "$raw_os" | tr '[:upper:]' '[:lower:]')"
			;;
		*)
			die "unsupported operating system: $raw_os (Linux, macOS, Windows POSIX, FreeBSD, and OpenBSD are supported)"
			;;
	esac

	# Detect Apple Silicon running under Rosetta 2 translation.
	if [ "$NODE_OS" = "darwin" ] && [ "$raw_arch" = "x86_64" ]; then
		if has_cmd sysctl; then
			if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ] || [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ]; then
				raw_arch="arm64"
			fi
		fi
	fi

	case "$raw_arch" in
		x86_64|amd64)
			NODE_ARCH="x64"
			;;
		aarch64|arm64)
			NODE_ARCH="arm64"
			;;
		armv7l|armv7)
			if [ "$NODE_OS" = "linux" ]; then
				NODE_ARCH="armv7l"
			else
				die "unsupported CPU architecture: $raw_arch on $raw_os"
			fi
			;;
		*)
			die "unsupported CPU architecture: $raw_arch (x86_64, arm64, and Linux armv7l are supported)"
			;;
	esac
}

pinned_node_v22_14_0_sha256() {
	case "$1" in
		node-v22.14.0-linux-x64.tar.xz) printf '%s\n' "69b09dba5c8dcb05c4e4273a4340db1005abeafe3927efda2bc5b249e80437ec" ;;
		node-v22.14.0-linux-x64.tar.gz) printf '%s\n' "9d942932535988091034dc94cc5f42b6dc8784d6366df3a36c4c9ccb3996f0c2" ;;
		node-v22.14.0-linux-arm64.tar.xz) printf '%s\n' "08bfbf538bad0e8cbb0269f0173cca28d705874a67a22f60b57d99dc99e30050" ;;
		node-v22.14.0-linux-arm64.tar.gz) printf '%s\n' "8cf30ff7250f9463b53c18f89c6c606dfda70378215b2c905d0a9a8b08bd45e0" ;;
		node-v22.14.0-linux-armv7l.tar.xz) printf '%s\n' "32804b6d7fca03e668765e91ea892dd329ff928d02e6c61d4b3b3c4afac178c6" ;;
		node-v22.14.0-linux-armv7l.tar.gz) printf '%s\n' "1cadf5aee7d71b6f0921235faec05e42d908ba5e8a76959f0697968fe0741204" ;;
		node-v22.14.0-darwin-x64.tar.gz) printf '%s\n' "6698587713ab565a94a360e091df9f6d91c8fadda6d00f0cf6526e9b40bed250" ;;
		node-v22.14.0-darwin-x64.tar.xz) printf '%s\n' "deb5b211c25f3f803cd49c1c3fc3964e6c3725546d7d9608d994270388dcbf02" ;;
		node-v22.14.0-darwin-arm64.tar.gz) printf '%s\n' "e9404633bc02a5162c5c573b1e2490f5fb44648345d64a958b17e325729a5e42" ;;
		node-v22.14.0-darwin-arm64.tar.xz) printf '%s\n' "4e845cb71b4e897289312743b2e31c405a8a48720655404d82a4dce23fc43527" ;;
		node-v22.14.0-win-x64.zip) printf '%s\n' "55b639295920b219bb2acbcfa00f90393a2789095b7323f79475c9f34795f217" ;;
		node-v22.14.0-win-arm64.zip) printf '%s\n' "2d71f5f9b2fffa33baa108c07d74b0d24e0c3dd8f441d567772ae0e3dd4b1a22" ;;
		*) printf '%s\n' "" ;;
	esac
}

node_supports_stomp() {
	candidate="$1"
	[ -n "$candidate" ] && [ -x "$candidate" ] || return 1
	"$candidate" -e 'process.exit(typeof process.getBuiltinModule === "function" ? 0 : 1)' >/dev/null 2>&1
}

TMP_WORK=""
cleanup() {
	if [ -n "$TMP_WORK" ] && [ -d "$TMP_WORK" ]; then
		rm -rf "$TMP_WORK"
	fi
}
trap cleanup EXIT INT TERM

make_tmp_dir() {
	base_tmp="${TMPDIR:-/tmp}"
	mkdir -p "$base_tmp"
	if has_cmd mktemp; then
		TMP_WORK="$(mktemp -d "${base_tmp%/}/stomp-install.XXXXXX")"
	else
		TMP_WORK="${base_tmp%/}/stomp-install.$$"
		rm -rf "$TMP_WORK"
		mkdir -p "$TMP_WORK"
	fi
}

bootstrap_node() {
	if [ "$NODE_OS" = "bsd" ]; then
		die "Prebuilt Node.js binaries are unavailable for ${BSD_KIND}; install Node.js >= 22 via your OS package manager (for example 'pkg install node22' on FreeBSD or 'pkg_add node' on OpenBSD) and re-run."
	fi

	node_ver="$STOMP_NODE_VERSION"
	case "$node_ver" in
		v*) ;;
		*) node_ver="v$node_ver" ;;
	esac

	if [ "$NODE_OS" = "win" ]; then
		archive_ext="zip"
	elif [ "$NODE_OS" = "linux" ] && has_cmd xz; then
		archive_ext="tar.xz"
	else
		archive_ext="tar.gz"
	fi

	dist_stem="node-${node_ver}-${NODE_OS}-${NODE_ARCH}"
	archive_name="${dist_stem}.${archive_ext}"
	base_url="${STOMP_NODE_MIRROR%/}/${node_ver}"
	archive_url="${base_url}/${archive_name}"
	shasums_url="${base_url}/SHASUMS256.txt"

	log "Downloading portable Node.js ${node_ver} (${NODE_OS}-${NODE_ARCH})..."
	archive_file="$TMP_WORK/$archive_name"
	shasums_file="$TMP_WORK/SHASUMS256.txt"

	fetch_file "$archive_url" "$archive_file"

	pinned_sha="$(pinned_node_v22_14_0_sha256 "$archive_name")"
	if [ "${STOMP_NODE_MIRROR%/}" = "https://nodejs.org/dist" ] && [ -n "$pinned_sha" ]; then
		expected_sha="$pinned_sha"
	else
		fetch_file "$shasums_url" "$shasums_file"
		expected_sha="$(awk -v f="$archive_name" '$2 == f || $2 == ("*" f) { print $1; exit }' "$shasums_file")"
		[ -n "$expected_sha" ] || die "could not find SHA-256 entry for $archive_name in $shasums_url"
	fi

	actual_sha="$(compute_sha256 "$archive_file")"
	[ -n "$actual_sha" ] || die "sha256sum, shasum, openssl, or certutil is required to verify Node.js archive integrity"
	if [ "$actual_sha" != "$expected_sha" ]; then
		die "SHA-256 mismatch for $archive_name (expected $expected_sha, got $actual_sha)"
	fi

	extract_dir="$TMP_WORK/node-extract"
	mkdir -p "$extract_dir"
	case "$archive_ext" in
		tar.xz)
			tar -xJf "$archive_file" -C "$extract_dir"
			;;
		tar.gz)
			tar -xzf "$archive_file" -C "$extract_dir"
			;;
		zip)
			if has_cmd unzip; then
				unzip -q "$archive_file" -d "$extract_dir"
			elif has_cmd powershell.exe; then
				win_arc="$archive_file"
				win_ext="$extract_dir"
				if has_cmd cygpath; then
					win_arc="$(cygpath -w "$archive_file")"
					win_ext="$(cygpath -w "$extract_dir")"
				fi
				powershell.exe -NoProfile -Command "Expand-Archive -LiteralPath '$win_arc' -DestinationPath '$win_ext' -Force"
			else
				die "unzip or powershell.exe is required to extract $archive_name"
			fi
			;;
	esac

	if [ "$NODE_OS" = "win" ]; then
		[ -f "$extract_dir/$dist_stem/node.exe" ] || die "extracted Node.js archive did not contain node.exe"
	else
		[ -x "$extract_dir/$dist_stem/bin/node" ] || die "extracted Node.js archive did not contain bin/node"
	fi

	mkdir -p "$STOMP_HOME"
	node_stage="$STOMP_HOME/.node.staging.$$"
	node_dest="$STOMP_HOME/node"
	rm -rf "$node_stage"
	mv "$extract_dir/$dist_stem" "$node_stage"
	rm -rf "$node_dest"
	mv "$node_stage" "$node_dest"

	if [ "$NODE_OS" = "win" ]; then
		RESOLVED_NODE="$node_dest/node.exe"
	else
		RESOLVED_NODE="$node_dest/bin/node"
	fi
	node_supports_stomp "$RESOLVED_NODE" || die "bootstrapped Node.js at $RESOLVED_NODE failed runtime check"
}

resolve_node_runtime() {
	RESOLVED_NODE=""
	USED_PORTABLE_NODE="0"
	if [ "$NODE_OS" = "win" ]; then
		portable_node_bin="$STOMP_HOME/node/node.exe"
	else
		portable_node_bin="$STOMP_HOME/node/bin/node"
	fi

	if [ "$STOMP_STANDALONE_NODE" != "1" ]; then
		if has_cmd node; then
			sys_node="$(command -v node)"
			if node_supports_stomp "$sys_node"; then
				RESOLVED_NODE="$sys_node"
				return 0
			fi
		fi
		if [ -x "$portable_node_bin" ] && node_supports_stomp "$portable_node_bin"; then
			RESOLVED_NODE="$portable_node_bin"
			USED_PORTABLE_NODE="1"
			return 0
		fi
	else
		if [ -x "$portable_node_bin" ] && node_supports_stomp "$portable_node_bin"; then
			# Still refresh when explicitly requested unless same version matches.
			current_ver="$("$portable_node_bin" -p 'process.version' 2>/dev/null || echo '')"
			want_ver="$STOMP_NODE_VERSION"
			case "$want_ver" in
				v*) ;;
				*) want_ver="v$want_ver" ;;
			esac
			if [ "$current_ver" = "$want_ver" ]; then
				RESOLVED_NODE="$portable_node_bin"
				USED_PORTABLE_NODE="1"
				return 0
			fi
		fi
	fi

	bootstrap_node
	USED_PORTABLE_NODE="1"
}

resolve_registry_tarball() {
	meta_url="${STOMP_REGISTRY%/}/${STOMP_PACKAGE}/${STOMP_VERSION}"
	meta_file="$TMP_WORK/registry-meta.json"
	log "Resolving ${STOMP_PACKAGE}@${STOMP_VERSION} from ${STOMP_REGISTRY%/}..."
	if ! fetch_file "$meta_url" "$meta_file"; then
		if [ "$STOMP_VERSION" = "nightly" ]; then
			warn "nightly tag unavailable on ${STOMP_REGISTRY%/}; falling back to latest"
			STOMP_VERSION="latest"
			meta_url="${STOMP_REGISTRY%/}/${STOMP_PACKAGE}/latest"
			fetch_file "$meta_url" "$meta_file"
		else
			die "failed to query ${meta_url}"
		fi
	fi

	parsed="$("$RESOLVED_NODE" -e '
		const fs = process.getBuiltinModule("node:fs");
		const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
		const tarball = data && data.dist && data.dist.tarball ? String(data.dist.tarball) : "";
		const shasum = data && data.dist && data.dist.shasum ? String(data.dist.shasum) : "";
		const version = data && data.version ? String(data.version) : "";
		if (!tarball) process.exit(1);
		process.stdout.write(version + "\n" + tarball + "\n" + shasum + "\n");
	' "$meta_file")" || die "invalid npm registry metadata from $meta_url"

	RESOLVED_PKG_VERSION="$(printf '%s\n' "$parsed" | sed -n '1p')"
	STOMP_TARBALL_URL="$(printf '%s\n' "$parsed" | sed -n '2p')"
	if [ -z "$STOMP_TARBALL_SHA1" ]; then
		STOMP_TARBALL_SHA1="$(printf '%s\n' "$parsed" | sed -n '3p')"
	fi
}

install_from_tarball() {
	tgz_file="$TMP_WORK/stomp-pkg.tgz"
	fetch_file "$STOMP_TARBALL_URL" "$tgz_file"

	if [ -n "$STOMP_TARBALL_SHA256" ]; then
		got_sha256="$(compute_sha256 "$tgz_file")"
		[ -n "$got_sha256" ] || die "cannot verify STOMP_TARBALL_SHA256 without sha256sum/shasum/openssl"
		[ "$got_sha256" = "$STOMP_TARBALL_SHA256" ] || die "tarball SHA-256 mismatch (expected $STOMP_TARBALL_SHA256, got $got_sha256)"
	fi

	if [ -n "$STOMP_TARBALL_SHA1" ]; then
		got_sha1="$(compute_sha1 "$tgz_file")"
		if [ -n "$got_sha1" ] && [ "$got_sha1" != "$STOMP_TARBALL_SHA1" ]; then
			die "tarball SHA-1 mismatch (expected $STOMP_TARBALL_SHA1, got $got_sha1)"
		fi
	fi

	unpack_dir="$TMP_WORK/pkg-unpack"
	mkdir -p "$unpack_dir"
	tar -xzf "$tgz_file" -C "$unpack_dir"

	pkg_src="$unpack_dir/package"
	if [ ! -d "$pkg_src" ]; then
		# Handle tarballs whose root folder is not named `package`.
		first_sub="$(find "$unpack_dir" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
		[ -n "$first_sub" ] || die "tarball $STOMP_TARBALL_URL contained no package directory"
		pkg_src="$first_sub"
	fi

	[ -f "$pkg_src/dist/stomp-cli.mjs" ] || die "tarball is missing dist/stomp-cli.mjs (specify a @sysce/stomp >= 4.2 / nightly build)"
	chmod 755 "$pkg_src/dist/stomp-cli.mjs" 2>/dev/null || true

	mkdir -p "$STOMP_HOME"
	app_stage="$STOMP_HOME/.app.staging.$$"
	app_dest="$STOMP_HOME/app"
	rm -rf "$app_stage"
	mkdir -p "$app_stage"
	mv "$pkg_src" "$app_stage/package"
	rm -rf "$app_dest"
	mv "$app_stage" "$app_dest"

	CLI_ENTRY="$app_dest/package/dist/stomp-cli.mjs"
}

install_via_npm() {
	npm_cmd=""
	if [ "$USED_PORTABLE_NODE" = "1" ] && [ -x "$STOMP_HOME/node/bin/npm" ]; then
		npm_cmd="$STOMP_HOME/node/bin/npm"
	elif [ "$USED_PORTABLE_NODE" = "1" ] && [ -f "$STOMP_HOME/node/npm.cmd" ]; then
		npm_cmd="$STOMP_HOME/node/npm.cmd"
	elif has_cmd npm; then
		npm_cmd="$(command -v npm)"
	fi
	[ -n "$npm_cmd" ] || return 1

	log "Installing ${STOMP_PACKAGE}@${STOMP_VERSION} with npm..."
	mkdir -p "$STOMP_HOME"
	app_stage="$STOMP_HOME/.app.staging.$$"
	app_dest="$STOMP_HOME/app"
	rm -rf "$app_stage"
	mkdir -p "$app_stage"

	node_dir="$(dirname "$RESOLVED_NODE")"
	if ! PATH="$node_dir:$PATH" "$npm_cmd" install \
		--prefix "$app_stage" \
		--no-audit \
		--no-fund \
		--loglevel=error \
		"${STOMP_PACKAGE}@${STOMP_VERSION}"; then
		rm -rf "$app_stage"
		return 1
	fi

	candidate_entry="$app_stage/node_modules/@sysce/stomp/dist/stomp-cli.mjs"
	if [ ! -f "$candidate_entry" ]; then
		rm -rf "$app_stage"
		return 1
	fi
	chmod 755 "$candidate_entry" 2>/dev/null || true
	rm -rf "$app_dest"
	mv "$app_stage" "$app_dest"
	CLI_ENTRY="$app_dest/node_modules/@sysce/stomp/dist/stomp-cli.mjs"
	return 0
}

write_wrapper() {
	mkdir -p "$STOMP_BIN_DIR"
	wrapper_tmp="$STOMP_BIN_DIR/.stomp.tmp.$$"
	wrapper_dest="$STOMP_BIN_DIR/stomp"

	if [ "$USED_PORTABLE_NODE" = "1" ]; then
		if [ "$NODE_OS" = "win" ]; then
			cat >"$wrapper_tmp" <<EOF
#!/bin/sh
set -eu
STOMP_HOME="\${STOMP_HOME:-$STOMP_HOME}"
if [ -x "\$STOMP_HOME/node/node.exe" ]; then
	exec "\$STOMP_HOME/node/node.exe" "$CLI_ENTRY" "\$@"
fi
exec "$RESOLVED_NODE" "$CLI_ENTRY" "\$@"
EOF
		else
			cat >"$wrapper_tmp" <<EOF
#!/bin/sh
set -eu
STOMP_HOME="\${STOMP_HOME:-$STOMP_HOME}"
if [ -x "\$STOMP_HOME/node/bin/node" ]; then
	exec "\$STOMP_HOME/node/bin/node" "$CLI_ENTRY" "\$@"
fi
exec "$RESOLVED_NODE" "$CLI_ENTRY" "\$@"
EOF
		fi
	else
		cat >"$wrapper_tmp" <<EOF
#!/bin/sh
set -eu
if command -v node >/dev/null 2>&1 && node -e 'process.exit(typeof process.getBuiltinModule === "function" ? 0 : 1)' >/dev/null 2>&1; then
	exec node "$CLI_ENTRY" "\$@"
fi
if [ -x "$STOMP_HOME/node/bin/node" ]; then
	exec "$STOMP_HOME/node/bin/node" "$CLI_ENTRY" "\$@"
fi
if [ -x "$STOMP_HOME/node/node.exe" ]; then
	exec "$STOMP_HOME/node/node.exe" "$CLI_ENTRY" "\$@"
fi
exec "$RESOLVED_NODE" "$CLI_ENTRY" "\$@"
EOF
	fi

	chmod 755 "$wrapper_tmp"
	mv -f "$wrapper_tmp" "$wrapper_dest"
	WRAPPER_PATH="$wrapper_dest"

	if [ "$IS_WINDOWS_POSIX" = "1" ]; then
		win_node="$RESOLVED_NODE"
		win_entry="$CLI_ENTRY"
		if has_cmd cygpath; then
			win_node="$(cygpath -w "$RESOLVED_NODE")"
			win_entry="$(cygpath -w "$CLI_ENTRY")"
		fi
		cmd_tmp="$STOMP_BIN_DIR/.stomp.cmd.tmp.$$"
		cmd_dest="$STOMP_BIN_DIR/stomp.cmd"
		if [ "$USED_PORTABLE_NODE" = "1" ]; then
			printf '@echo off\r\n"%s" "%s" %%*\r\n' "$win_node" "$win_entry" >"$cmd_tmp"
		else
			printf '@echo off\r\nwhere node >nul 2>nul && (node "%s" %%*) || ("%s" "%s" %%*)\r\n' "$win_entry" "$win_node" "$win_entry" >"$cmd_tmp"
		fi
		mv -f "$cmd_tmp" "$cmd_dest"
	fi
}

install_completions() {
	if [ "$STOMP_NO_COMPLETIONS" = "1" ]; then
		return 0
	fi
	if "$WRAPPER_PATH" completion bash --install --prefix "$COMPLETION_PREFIX" >/dev/null 2>&1; then
		log "Bash tab-completion installed to ${COMPLETION_PREFIX}/share/bash-completion/completions/stomp"
		log "Reload your shell or run: source ~/.bashrc"
	else
		comp_file="${COMPLETION_PREFIX}/share/bash-completion/completions/stomp"
		if [ -r "$comp_file" ]; then
			rc_file="$HOME/.bashrc"
			if [ ! -f "$rc_file" ] || ! grep -F "# >>> stomp bash completion >>>" "$rc_file" >/dev/null 2>&1; then
				{
					printf '\n# >>> stomp bash completion >>>\n'
					printf '[[ -n "${BASH_VERSION:-}" && -r "%s" ]] && . "%s"\n' "$comp_file" "$comp_file"
					printf '# <<< stomp bash completion <<<\n'
				} >>"$rc_file"
				log "Bash tab-completion wired in ${rc_file}; run: source ~/.bashrc"
			fi
		fi
	fi
}

path_contains() {
	target_dir="$1"
	case ":${PATH:-}:" in
		*":$target_dir:"*) return 0 ;;
		*) return 1 ;;
	esac
}

main() {
	detect_platform
	make_tmp_dir
	has_cmd tar || die "tar is required to extract packages"

	resolve_node_runtime

	CLI_ENTRY=""
	RESOLVED_PKG_VERSION="$STOMP_VERSION"

	if [ -n "$STOMP_TARBALL_URL" ]; then
		log "Installing stomp from tarball ${STOMP_TARBALL_URL}..."
		install_from_tarball
	elif [ "$STOMP_USE_NPM" = "1" ]; then
		if ! install_via_npm; then
			warn "npm install failed or unavailable; falling back to direct registry tarball"
			resolve_registry_tarball
			install_from_tarball
		fi
	else
		resolve_registry_tarball
		log "Downloading ${STOMP_PACKAGE}@${RESOLVED_PKG_VERSION}..."
		install_from_tarball
	fi

	write_wrapper

	installed_ver="$("$WRAPPER_PATH" --version 2>/dev/null || true)"
	[ -n "$installed_ver" ] || die "self-verification failed: $WRAPPER_PATH --version returned empty output"

	log "Installed stomp ${installed_ver} to ${WRAPPER_PATH}"
	if [ "$IS_WSL" = "1" ]; then
		log "Environment: Linux (WSL)"
	fi
	if [ "$USED_PORTABLE_NODE" = "1" ]; then
		log "Node runtime: ${RESOLVED_NODE} (portable)"
	else
		log "Node runtime: ${RESOLVED_NODE}"
	fi

	install_completions

	if ! path_contains "$STOMP_BIN_DIR"; then
		printf '\nAdd %s to your PATH to run stomp from anywhere:\n' "$STOMP_BIN_DIR"
		printf '  export PATH="%s:$PATH"\n' "$STOMP_BIN_DIR"
	fi
}

main "$@"
