import json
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
            env = dict(os.environ, HOME=tmp, XDG_DATA_HOME=str(Path(tmp) / "data"))
            repo = Path(tmp) / "source"
            repo.mkdir()
            shutil.copytree(
                ROOT / "server",
                repo / "server",
                ignore=shutil.ignore_patterns("__pycache__"),
            )
            script = repo / "scripts/install.py"
            script.parent.mkdir()
            shutil.copyfile(ROOT / "scripts/install.py", script)
            shutil.copyfile(ROOT / "scripts/launcher.py", script.parent / "launcher.py")

            def git(*args):
                subprocess.run(
                    ["git", *args], cwd=repo, check=True, capture_output=True
                )

            git("init", "-b", "main")
            git("config", "user.name", "Example")
            git("config", "user.email", "example@example.test")
            git("add", "server", "scripts/launcher.py")
            git("commit", "-m", "initial")
            picker = repo / "server/static/picker.html"
            picker.write_text("uncommitted")
            cmd = [sys.executable, str(script)]
            current = Path(tmp) / "data/harnexus-desk/current"
            subprocess.run(cmd, env=env, check=True)
            first = current.resolve(strict=True)
            for file in (ROOT / "server").rglob("*"):
                if file.suffix in {".py", ".html"}:
                    self.assertEqual(
                        (first / file.relative_to(ROOT / "server")).read_bytes(),
                        file.read_bytes(),
                    )
            subprocess.run(
                [str(Path(tmp) / ".local/bin/harnexus-desk-morning-report"), "--help"],
                env=env,
                check=True,
                capture_output=True,
            )
            for name, script_name in (
                ("harnexus-desk-morning-report", "morning-report.py"),
                ("harnexus-desk-dispatch-picker", "dispatch-picker.py"),
            ):
                self.assertTrue((first / script_name).is_file())
                (first / script_name).write_text(
                    "import json, sys\nprint(json.dumps(sys.argv))\nsys.exit(23)\n"
                )
                result = subprocess.run(
                    [str(Path(tmp) / ".local/bin" / name), "hello world", "--flag"],
                    env=env,
                    text=True,
                    capture_output=True,
                )
                self.assertEqual(result.returncode, 23, result.stderr)
                self.assertEqual(
                    json.loads(result.stdout),
                    [str(first / script_name), "hello world", "--flag"],
                )

            picker.write_text("updated")
            git("commit", "-am", "update")
            subprocess.run(cmd, env=env, check=True)
            second = current.resolve(strict=True)
            self.assertNotEqual(first, second)
            self.assertEqual((current / "static/picker.html").read_text(), "updated")
            self.assertTrue((first / "static/morning.html").is_file())

            (repo / "server/morning/morning_store.py").write_text("invalid syntax")
            git("commit", "-am", "broken")
            failed = subprocess.run(cmd, env=env, capture_output=True)
            self.assertNotEqual(failed.returncode, 0)
            self.assertEqual(current.resolve(strict=True), second)

    def test_launch_command_default_data_and_missing_install(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            env = dict(os.environ, HOME=tmp, XDG_DATA_HOME="")
            launcher = home / "harnexus-desk-morning-report"
            shutil.copyfile(ROOT / "scripts/launcher.py", launcher)
            result = subprocess.run(
                [sys.executable, str(launcher)], env=env, text=True, capture_output=True
            )
            self.assertEqual(result.returncode, 1)
            self.assertIn("dotctl sync-agent-tools", result.stderr)
            self.assertIn("dotctl sync-agent-tools --force", result.stderr)
            app = home / ".local/share/harnexus-desk/current"
            app.mkdir(parents=True)
            (app / "morning-report.py").write_text("raise SystemExit(23)\n")
            result = subprocess.run([sys.executable, str(launcher)], env=env)
            self.assertEqual(result.returncode, 23)
