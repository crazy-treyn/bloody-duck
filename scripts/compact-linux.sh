#!/usr/bin/env bash
# Maintainer-only repacking of the official DuckDB 2.0.1 Linux x64 archive.
# One ELF object has a 21 MB table of names for its 192k sections. Remove
# redundant C++ suffixes in that table, keeping the sections separate for
# linker GC and preserving all public symbols, relocations and C++ unwinding.
set -euo pipefail
export LC_ALL=C
if (( $# != 2 )); then echo "Usage: $0 ARCHIVE_DIR NEW_DESTINATION" >&2; exit 2; fi
src=$(realpath "$1")
dst=$(realpath -m "$2")
if [[ -e "$dst" || -L "$2" ]]; then echo 'Choose an unused destination' >&2; exit 2; fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
(cd "$src" && sha256sum --check --status <<'PINS'
0f0d319a79550ba1cc006a56b8cbb44bd9a6431b62193ba518b94f798286d487  libduckdb_static.a
c6c9e4545b26fb20063088b16bd8b9526f7d0a48d96302af1311eb28143dbb5c  libcore_functions_extension.a
095fa256716e977841d6f8033294786402f9094d619fb086f424d40f72404b7a  libjson_extension.a
4eab7cb754171455af128370e55df459f312be08751f224ec4414ce3b3c8a69f  libparquet_extension.a
PINS
)
llvm-ar p "$src/libduckdb_static.a" libduckdb_static.a.lto.o > "$tmp/input.o"
cd "$tmp"
llvm-readelf -SW input.o |
    sed -nE 's/^ +\[ *[0-9]+\] ((\.(text|gcc_except_table|rodata|data\.rel\.ro))\._Z[.A-Za-z_0-9$]+) .*/--rename-section=\1=\2/p' |
    sort -u >names.rsp
llvm-objcopy --strip-unneeded @names.rsp input.o duckdb.o
llvm-ar rcsD libduckdb_static.a duckdb.o
for obj in input.o duckdb.o; do
    llvm-nm --defined-only --extern-only -P "$obj" | sort > "$obj.nm"
done
cmp input.o.nm duckdb.o.nm
if (( $(stat -c %s libduckdb_static.a) >= 104857600 )); then
    echo 'DuckDB archive exceeds the Git host file limit' >&2
    exit 1
fi
# The upstream relocatable link leaves these bookkeeping sections without
# their symbol table (sh_link=0). LLD conservatively ignores them and warns.
mkdir "$dst"
for archive in libduckdb_static.a "$src"/lib{core_functions,json,parquet}_extension.a; do
    llvm-objcopy --remove-section=.llvm_addrsig "$archive" "$dst/${archive##*/}"
done
