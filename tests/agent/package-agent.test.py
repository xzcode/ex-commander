import hashlib
import importlib.util
import io
from pathlib import Path
import tarfile
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("package_agent", ROOT / "scripts/package-agent.py")
pack = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pack)

class BundleTests(unittest.TestCase):
    def test_offline_archive_and_checksum_validation(self):
        import json
        version = json.loads((pack.ASSETS / "manifest.json").read_text())["bundledNode"]
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            stem = f"node-v{version}-linux-x64"
            archive = base / (stem + ".tar.xz")
            with tarfile.open(archive, "w:xz") as t:
                for name, data in [("bin/node",b"fixture executable"),("LICENSE",b"fixture notice"),("unrelated",b"not bundled")]:
                    item = tarfile.TarInfo(stem + "/" + name)
                    item.size = len(data)
                    t.addfile(item,io.BytesIO(data))
            checksums = base / "SHASUMS256.txt"
            checksums.write_text("0"*64 + "  " + archive.name + "\n")
            with self.assertRaisesRegex(ValueError,"SHA-256"):
                pack.build("linux-x64",base/"bad",archive,checksums)
            checksums.write_text(hashlib.sha256(archive.read_bytes()).hexdigest() + "  " + archive.name + "\n")
            dest = pack.build("linux-x64",base/"out",archive,checksums)
            with tarfile.open(dest) as t:
                names=t.getnames()
                self.assertTrue(any(x.endswith("/runtime/bin/node") for x in names))
                self.assertTrue(any(x.endswith("/agent/manifest.json") for x in names))
                self.assertFalse(any(x.endswith("/unrelated") or x.endswith("/agent-token") for x in names))
                launch = next(m for m in t.getmembers() if m.name.endswith("/ex-commander-agent"))
                self.assertTrue(launch.mode & 0o100)
            self.assertTrue(dest.with_name(dest.name+".sha256").exists())
            with self.assertRaisesRegex(ValueError,"overwrite"):
                pack.build("linux-x64",base/"out",archive,checksums)

    def test_windows_zip_and_symlink_rejection(self):
        import json
        version=json.loads((pack.ASSETS/"manifest.json").read_text())["bundledNode"]
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp)
            stem=f"node-v{version}-win-arm64"
            archive=base/(stem+".zip")
            checksums=base/"SHASUMS256.txt"
            with zipfile.ZipFile(archive,"w") as z:
                z.writestr(stem+"/node.exe",b"fixture")
                z.writestr(stem+"/LICENSE",b"fixture notice")
            checksums.write_text(pack.sha_file(archive)+"  "+archive.name+"\n")
            dest=pack.build("windows-arm64",base/"out",archive,checksums)
            with zipfile.ZipFile(dest) as z:
                self.assertTrue(any(x.endswith("/runtime/node.exe") for x in z.namelist()))
                self.assertTrue(any(x.endswith("/ex-commander-agent.cmd") for x in z.namelist()))
            stem=f"node-v{version}-linux-arm64"
            archive=base/(stem+".tar.xz")
            with tarfile.open(archive,"w:xz") as t:
                m=tarfile.TarInfo(stem+"/LICENSE");m.size=1;t.addfile(m,io.BytesIO(b"L"))
                m=tarfile.TarInfo(stem+"/bin/node");m.type=tarfile.SYMTYPE;m.linkname="/etc/passwd";t.addfile(m)
            checksums.write_text(pack.sha_file(archive)+"  "+archive.name+"\n")
            with self.assertRaisesRegex(ValueError,"non-regular"):
                pack.build("linux-arm64",base/"bad",archive,checksums)

if __name__ == "__main__":
    unittest.main()
