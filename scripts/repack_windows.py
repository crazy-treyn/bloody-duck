"""Repartition Microsoft's ordinary .lib archives for Blood's lld-link.

The first COFF linker member uses the same big-endian index format as
GNU ar. Remap its member offsets per shard, omitting the redundant MSVC
linker member and path table. No COFF data or CRT directives are changed.
"""
import argparse
from pathlib import Path
import re
import struct
from tempfile import TemporaryDirectory

MAGIC = b'!<arch>\n'
U32 = struct.Struct('>I')
BIGOBJ = bytes.fromhex('c7a1bad1eebaa94baf20faf66aa4dcb8')


def validate_object(data, label):
    """Accept x64 objects built for the same release DLL CRT as stock Blood."""
    if len(data) >= 20 and data[:2] == b'\x64\x86' and data[16:18] == b'\0\0':
        first = 20
        sections = struct.unpack_from('<H', data, 2)[0]
    elif (len(data) >= 56 and data[:4] == b'\0\0\xff\xff' and data[6:8] == b'\x64\x86'
          and struct.unpack_from('<H', data, 4)[0] >= 2 and data[12:28] == BIGOBJ):
        first = 56
        sections = struct.unpack_from('<I', data, 44)[0]
    else:
        raise ValueError(f'not an x64 COFF object: {label}')
    end = first + sections * 40
    if not sections or end > len(data):
        raise ValueError(f'invalid COFF sections: {label}')
    directives = []
    for pos in range(first, end, 40):
        if data[pos:pos+8] == b'.drectve':
            size, offset = struct.unpack_from('<II', data, pos + 16)
            if offset < end or offset + size > len(data):
                raise ValueError(f'invalid COFF directives: {label}')
            directives.append(bytes(data[offset:offset+size]))
    flags = b' '.join(directives).lower().replace(b'"', b'')
    defaults = re.findall(rb'[-/]defaultlib:([^\s.]+)', flags)
    runtime = re.findall(rb'runtimelibrary=([^\s]+)', flags)
    if (b'msvcrt' not in defaults or any(lib.startswith((b'libcmt', b'libcpmt', b'msvcrtd', b'msvcprtd'))
                                        for lib in defaults) or any(r != b'md_dynamicrelease' for r in runtime)):
        raise ValueError(f'object requires incompatible runtime, expected /MD: {label}')


def member_header(name, size):
    line = f'{name:<16}{"0":<12}{"0":<6}{"0":<6}{"100644":<8}{size:<10}`\n'.encode('ascii')
    if len(line) != 60:
        raise ValueError('invalid member header')
    return line


def read_lib(path):
    data = memoryview(path.read_bytes())
    if data[:8] != MAGIC:
        raise ValueError(f'bad library magic: {path}')
    index, objects = None, {}
    pos = 8
    while pos < len(data):
        header = bytes(data[pos:pos+60])
        if header[58:] != b'`\n' or not header[48:58].strip().isdigit():
            raise ValueError(f'bad member header at {pos} in {path}')
        size = int(header[48:58])
        payload = data[pos+60:pos+60+size]
        if len(payload) != size:
            raise ValueError(f'truncated member at {pos} in {path}')
        if size % 2 and data[pos+60+size:pos+61+size] != b'\n':
            raise ValueError(f'invalid member padding at {pos} in {path}')
        name = header[:16].rstrip()
        if pos == 8 and name == b'/':
            index = payload
        elif name not in (b'/', b'//'):
            validate_object(payload, f'{path}@{pos}')
            objects[pos] = payload
        pos += 60 + size + size % 2
    if not index or len(index) < 4 or not objects:
        raise ValueError(f'missing index or objects in {path}')
    count = U32.unpack_from(index)[0]
    table_size = (count+1)*4
    if not count or table_size >= len(index) or index[-1] != 0:
        raise ValueError(f'invalid symbol table in {path}')
    names = bytes(index[table_size:]).rstrip(b'\0').split(b'\0')
    if len(names) != count or not all(names):
        raise ValueError(f'bad symbol count in {path}')
    entries = [(U32.unpack_from(index, 4+i*4)[0], name) for i, name in enumerate(names)]
    if any(offset not in objects for offset, _ in entries):
        raise ValueError(f'bad member offset in {path}')
    return entries, objects


def write_shard(path, objects, symbols):
    keep = [(offset, name) for offset, name in symbols if offset in objects]
    strings = b''.join(name+b'\0' for _, name in keep)
    index_size = (len(keep)+1)*4 + len(strings)
    position = 8 + 60 + index_size + index_size % 2
    mapped = {}
    for offset, payload in objects.items():
        mapped[offset] = position
        position += 60 + len(payload) + len(payload) % 2
    if not objects or not keep or position >= 100 * 1024**2:
        raise ValueError(f'invalid output archive size for {path}: {position}')
    with path.open('xb') as out:
        out.write(MAGIC)
        out.write(member_header('/', index_size))
        out.write(U32.pack(len(keep)))
        out.write(b''.join(U32.pack(mapped[offset]) for offset, _ in keep))
        out.write(strings)
        if index_size % 2:
            out.write(b'\n')
        for offset, payload in objects.items():
            out.write(member_header(f'{offset:09d}.obj/', len(payload)))
            out.write(payload)
            if len(payload) % 2:
                out.write(b'\n')
    check_symbols, check_objects = read_lib(path)
    if (check_symbols != [(mapped[offset], name) for offset, name in keep] or
            any(check_objects[mapped[o]] != data for o, data in objects.items())):
        raise ValueError(f'archive validation failed: {path}')
    print(f'{path.name} {position:,} bytes, {len(objects)} COFF members, {len(keep)} symbols')
    return position


def split_windows(src, dst):
    dst.mkdir(parents=True, exist_ok=True)
    total = 0
    for stem in ('duckdb_static', 'core_functions_extension', 'json_extension', 'parquet_extension'):
        parts = 3 if stem == 'duckdb_static' else 1
        entries, objects = read_lib(src / (stem+'.lib'))
        size = sum(map(len, objects.values()))
        by_part = [{} for _ in range(parts)]
        pos = 0
        for offset, payload in objects.items():
            by_part[pos*parts//size][offset] = payload
            pos += len(payload)
        for number, items in enumerate(by_part):
            name = f'{stem}_{number}.lib' if parts > 1 else f'{stem}.lib'
            total += write_shard(dst/name, items, entries)
    return total


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('destination', type=Path)
    args = parser.parse_args()
    if args.destination.exists() or args.destination.is_symlink():
        parser.error('Choose an unused destination')
    args.destination.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=args.destination.parent) as work:
        stage = Path(work) / 'libs'
        size = split_windows(args.source, stage)
        stage.rename(args.destination)
        print(f'{size:,} bytes')
