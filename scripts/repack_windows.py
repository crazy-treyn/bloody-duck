"""Repartition Microsoft's ordinary .lib archives for Blood's lld-link.

The first COFF linker member uses the same big-endian index format as
GNU ar. Remap its member offsets per shard, omitting the redundant MSVC
linker member and path table. No COFF data or CRT directives are changed.
"""
from pathlib import Path

import struct
import sys

MAGIC = b'!<arch>\n'
U32 = struct.Struct('>I')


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
        if header[58:] != b'`\n':
            raise ValueError(f'bad member header at {pos} in {path}')
        size = int(header[48:58])
        payload = data[pos+60:pos+60+size]
        if len(payload) != size:
            raise ValueError(f'truncated member at {pos} in {path}')
        name = header[:16].rstrip()
        if pos == 8 and name == b'/':
            index = payload
        elif name not in (b'/', b'//'):
            if size < 20 or not (payload[:2] == b'\x64\x86' or
                    (payload[:4] == b'\0\0\xff\xff' and payload[6:8] == b'\x64\x86')):
                raise ValueError(f'expected x64 COFF member at {pos} in {path}')
            objects[pos] = payload
        pos += 60 + size + size % 2
    if not index or not objects:
        raise ValueError(f'missing index or objects in {path}')
    count = U32.unpack_from(index)[0]
    table_size = (count+1)*4
    names = bytes(index[table_size:]).rstrip(b'\0').split(b'\0')
    if len(names) != count or not names[-1]:
        raise ValueError(f'bad symbol count in {path}')
    entries = [(U32.unpack_from(index, 4+i*4)[0], name) for i,name in enumerate(names)]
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
    if (check_symbols != [(mapped[offset], name) for offset,name in keep] or
        any(check_objects[mapped[o]] != data for o,data in objects.items())):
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
    print(f'{split_windows(Path(sys.argv[1]),Path(sys.argv[2])):,} bytes')
