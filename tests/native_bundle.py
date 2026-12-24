"""Check native distribution inputs and Windows binaries from any release host."""
from contextlib import redirect_stdout
from hashlib import sha256
from io import StringIO
import os
from pathlib import Path
from runpy import run_path
from struct import pack
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch


scripts = Path(__file__).resolve().parents[1] / "scripts"
windows_imports = run_path(str(scripts / "build-native.py"))["windows_imports"]
repack = run_path(str(scripts / "repack_windows.py"))
client = run_path(str(scripts / "package-client.py"))


class WindowsImports(unittest.TestCase):
    output = ("Dump of file sales.exe\r\n  Image has the following dependencies:\r\n"
              "\r\n    KERNEL32.dll\r\n    api-ms-win-core-synch-l1-2-0.dll\r\n    RstrtMgr.DLL\r\n")

    def test_system_imports(self):
        self.assertEqual(windows_imports(self.output + "\r\n  Summary\r\n"),
                         ["KERNEL32.dll", "api-ms-win-core-synch-l1-2-0.dll", "RstrtMgr.DLL"])

    def test_missing_dependencies(self):
        with self.assertRaises(SystemExit):
            windows_imports("Dump of file sales.exe\r\n  Summary\r\n")

    def test_additional_dependencies(self):
        for name in ("duckdb.dll", "VCRUNTIME140_1.DLL", "libstdc++-6.dll", "third party.dll",
                     "api-ms-win-core-other.dll", "api-ms-win-crt-runtime-l1-1-0.dll"):
            with self.subTest(name=name), self.assertRaises(SystemExit):
                windows_imports(self.output + f"    {name}  \r\n")


def coff(symbol, flags=b' /DEFAULTLIB:"MSVCRT" /FAILIFMISMATCH:"RuntimeLibrary=MD_DynamicRelease"'):
    # One x64 return instruction, a CRT directive and an external symbol.
    header = pack("<HHIIIHH", 0x8664, 2, 0, 101 + len(flags), 1, 0, 0)
    code = pack("<8s8xII12xI", b".text", 1, 100, 0x60100020)
    directives = pack("<8s8xII12xI", b".drectve", len(flags), 101, 0x00100A00)
    symbols = pack("<8sIhHBBI", symbol, 0, 1, 0x20, 2, 0, 4)
    return header + code + directives + b"\xc3" + flags + symbols


def library(objects):
    """Small COFF library with a big-endian first linker member."""
    def member(name, contents):
        head = b"%-16s%-12d%-6d%-6d%-8s%-10d\x60\n" % (name, 0, 0, 0, b"100644", len(contents))
        return head + contents + (b"\n" if len(contents) % 2 else b"")

    names = b"".join(symbol + b"\0" for symbol in objects)
    index_size = 4 + 4 * len(objects) + len(names)
    start = 8 + 60 + index_size + index_size % 2
    index = pack(">I", len(objects))
    data = b""
    for symbol, obj in objects.items():
        index += pack(">I", start + len(data))
        data += member(symbol + b".obj/", obj)
    return b"!<arch>\n" + member(b"/", index + names) + data


class WindowsArchives(unittest.TestCase):
    def setUp(self):
        work = TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.base = Path(work.name)

    def test_repack_preserves_symbol_targets_and_objects(self):
        symbols = [f"test{i}".encode() for i in range(6)]
        objects = {symbol: coff(symbol) for symbol in symbols}
        extensions = ("core_functions_extension.lib", "json_extension.lib", "parquet_extension.lib")
        for name in ("duckdb_static.lib", *extensions):
            (self.base / name).write_bytes(library(objects))
        first, second = self.base / "first", self.base / "second"
        with redirect_stdout(StringIO()):
            for dest in (first, second):
                repack["split_windows"](self.base, dest)
        expected = {f"duckdb_static_{i}.lib": symbols[i * 2:i * 2 + 2] for i in range(3)}
        expected.update({name: symbols for name in extensions})
        self.assertEqual({p.name for p in first.iterdir()}, expected.keys())
        for name, subset in expected.items():
            with self.subTest(name=name):
                self.assertEqual((first / name).read_bytes(), (second / name).read_bytes())
                entries, members = repack["read_lib"](first / name)
                self.assertEqual(len(members), len(subset))
                self.assertEqual([(sym, members[pos]) for pos, sym in entries],
                                 [(sym, objects[sym]) for sym in subset])

    def test_incompatible_or_mixed_runtime(self):
        path = self.base / "runtime.lib"
        for flags in (b" /DEFAULTLIB:LIBCMT", b" /DEFAULTLIB:msvcrt.lib /DEFAULTLIB:libcpmt.lib",
                      b" -defaultlib:msvcrt -failifmismatch:RuntimeLibrary=MT_StaticRelease",
                      b" /DEFAULTLIB:msvcrtd", b""):
            with self.subTest(flags=flags), self.assertRaisesRegex(ValueError, "expected /MD"):
                path.write_bytes(library({b"ok": coff(b"ok"), b"bad": coff(b"bad", flags)}))
                repack["read_lib"](path)

    def test_malformed_archive(self):
        path = self.base / "broken.lib"
        obj = coff(b"f", b"/DEFAULTLIB:MSVCRT")
        data = library({b"f": obj})
        self.assertTrue(data.endswith(b"\n"))  # Odd-sized member requires padding.
        for label, invalid in {
            "missing header": data[:64],
            "truncated object": data[:-2],
            "missing padding": data[:-1],
            "oversized index": data[:68] + b"\xff" * 4 + data[72:],
            "bad member offset": data[:72] + pack(">I", 1) + data[76:],
            "unterminated symbol": data[:77] + b"x" + data[78:],
            "wrong machine": library({b"f": b"\x4c\x01" + obj[2:]}),
            "misplaced directives": library({b"f": obj[:80] + pack("<I", 0) + obj[84:]}),
        }.items():
            with self.subTest(label=label), self.assertRaises(ValueError):
                path.write_bytes(invalid)
                repack["read_lib"](path)


class NativeInputs(unittest.TestCase):
    @unittest.skipUnless(os.name == "posix", "Creating Windows links may require extra privileges")
    def test_environment_directory_symlink(self):
        with TemporaryDirectory() as work:
            base = Path(work)
            source, link = base / "source", base / "link"
            source.mkdir()
            (source / "test.a").write_bytes(b"test")
            link.symlink_to(source, target_is_directory=True)
            target = "linux-x64"
            pins = {target: {"test.a": sha256(b"test").hexdigest()}}
            with patch.dict(client["PINS"], pins), patch.dict(os.environ, DUCKDB_BLOOD_LIBRARIES=str(link)):
                client["copy_libraries"](source, base / "ok", target)
                inputs = client["native_inputs"](target, base)
                with self.assertRaisesRegex(SystemExit, "Unexpected linux-x64 library set"):
                    client["copy_libraries"](inputs, base / "bad", target)
                self.assertFalse((base / "bad").exists())


if __name__ == "__main__":
    unittest.main()
