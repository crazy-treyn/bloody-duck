"""Check Windows PE import validation from any release host."""
from pathlib import Path
from runpy import run_path
import unittest


scripts = Path(__file__).resolve().parents[1] / "scripts"
windows_imports = run_path(str(scripts / "build-native.py"))["windows_imports"]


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


if __name__ == "__main__":
    unittest.main()
