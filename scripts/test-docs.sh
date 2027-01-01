#!/usr/bin/env bash
# Compile and run each complete Blood example as an external package.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$root"
work=$(mktemp -d)
work=$(cd "$work" && pwd -P)
trap 'rm -rf "$work"' EXIT
mkdir "$work/docs"
cp -R pkg package.lock "$work/"
cat > "$work/workspace.blood" <<'BLOOD'
Workspace {
    toolchain: "0.0.30"
    members: ["pkg/duckdb", "pkg/sql-duckdb", "pkg/arrow", "docs"]
}
BLOOD
cat > "$work/docs/package.blood" <<'BLOOD'
Package {
    name: "doc_examples"
    deps: [
        Dep { name: "duckdb", allow_ffi: true }
        Dep { name: "duckdb.sql", allow_ffi: true, caps: [.Clock] }
        Dep { name: "duckdb.arrow", allow_ffi: true }
        Dep { name: "sql", source: .Blood, caps: [.Clock] }
        Dep { name: "arrow", source: .Blood }
    ]
}
BLOOD
count=$(python3 - "$work/docs/examples_tests.blood" <<'PY'
from pathlib import Path
import re
import sys

examples = []
documents = sorted([*Path(".").glob("*.md"), *Path("docs").glob("*.md"),
                    *Path("research").glob("*.md"),
                    *Path("pkg").glob("*/*.md"), *Path("bench").glob("*.md"),
                    *Path("pkg/duckdb/skills").glob("*/SKILL.md")])
linked = sorted([*documents, *Path("web").glob("*.md"), *Path("web/duckdb.web").glob("*.md"),
                 *Path("web/extensions").glob("*.md"), *Path("web/notices").glob("*.md"),
                 *Path("examples/quickstart").glob("*.md")])
for doc in linked:
    text = doc.read_text()
    for link in re.findall(r'\[[^\]\n]+\]\(([^)\s]+)\)', text):
        if ":" not in link and not link.startswith("#"):
            target = (doc.parent / link.split("#")[0]).resolve()
            if not target.is_relative_to(Path.cwd()) or not target.exists():
                raise SystemExit(f"Broken local link in {doc}: {link}")
for doc in documents:
    text = doc.read_text()
    blocks = re.findall(r"^```blood\n(.*?)^```$", text, flags=re.M | re.S)
    if len(blocks) != text.count("```blood\n"):
        raise SystemExit(f"Unclosed Blood example in {doc}")
    for block in blocks:
        if len(re.findall(r'^test "', block, flags=re.M)) != 1:
            raise SystemExit(f"Each Blood block must contain a single runnable test in {doc}")
        examples.append(f"// {doc}\n{block}")
if not examples:
    raise SystemExit("No Blood examples found")
Path(sys.argv[1]).write_text("namespace doc_examples\n\n" + "\n".join(examples))
print(len(examples))
PY
)
cd "$work"
unset BLOOD_DB
export BLOOD_NO_VERDICT_CACHE=1
blood pkg fetch
"$root/scripts/with-duckdb.sh" blood test --release docs 2>&1 | tee "$work/result"
grep -Fxq "ok listed=0 picked=$count executed=$count passed=$count failed=0 skipped=0 refused=0" "$work/result"
echo "All $count documentation examples passed"
