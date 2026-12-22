import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class InstallTest(unittest.TestCase):
    def test_install_switch_and_failed_update(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = dict(os.environ, XDG_DATA_HOME=tmp)
            repo = Path(tmp) / "source"
            repo.mkdir()
            shutil.copytree(
                ROOT / "app", repo / "app", ignore=shutil.ignore_patterns("__pycache__")
            )
            script = repo / "scripts/install.py"
            script.parent.mkdir()
            shutil.copyfile(ROOT / "scripts/install.py", script)

            def git(*args):
                subprocess.run(
                    ["git", *args], cwd=repo, check=True, capture_output=True
                )

            git("init", "-b", "main")
            git("config", "user.name", "Example")
            git("config", "user.email", "example@example.test")
            git("add", "app")
            git("commit", "-m", "initial")
            picker = repo / "app/picker.html"
            picker.write_text("uncommitted")
            cmd = [sys.executable, str(script)]
            current = Path(tmp) / "harnexus-desk/current"
            subprocess.run(cmd, env=env, check=True)
            first = current.resolve(strict=True)
            for file in (ROOT / "app").iterdir():
                if file.suffix in {".py", ".html"}:
                    self.assertEqual(
                        (first / file.name).read_bytes(), file.read_bytes()
                    )

            picker.write_text("updated")
            git("commit", "-am", "update")
            subprocess.run(cmd, env=env, check=True)
            second = current.resolve(strict=True)
            self.assertNotEqual(first, second)
            self.assertEqual((current / "picker.html").read_text(), "updated")
            self.assertTrue((first / "morning.html").is_file())

            (repo / "app/morning_store.py").write_text("invalid syntax")
            git("commit", "-am", "broken")
            failed = subprocess.run(cmd, env=env, capture_output=True)
            self.assertNotEqual(failed.returncode, 0)
            self.assertEqual(current.resolve(strict=True), second)
