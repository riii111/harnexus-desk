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
            home = Path(tmp)
            repo = home / "source"
            repo.mkdir()
            for directory in ("server", "scripts"):
                shutil.copytree(ROOT / directory, repo / directory)
            for name in ("Cargo.toml", "Cargo.lock", "rust-toolchain.toml"):
                shutil.copyfile(ROOT / name, repo / name)

            def git(*args):
                subprocess.run(["git", *args], cwd=repo, check=True, capture_output=True)

            git("init", "-b", "main")
            git("config", "user.name", "Example")
            git("config", "user.email", "example@example.test")
            git("add", ".")
            git("commit", "-m", "initial")
            picker = repo / "server/static/picker.html"
            original = picker.read_bytes()
            picker.write_text("uncommitted")

            # Record the exact build input without rebuilding dependencies on every switch.
            cargo = home / "cargo"
            cargo.write_text(f"""#!{sys.executable}
import pathlib, sys
assert sys.argv[1:5] == ["build", "--locked", "--release", "--target-dir"]
assert pathlib.Path("Cargo.lock").is_file()
assert pathlib.Path("server/tools/Cargo.toml").is_file()
assert pathlib.Path("server/tools/spacing.rs").is_file()
page = pathlib.Path("server/static/picker.html").read_bytes()
if page == b"broken":
    raise SystemExit(1)
binary = pathlib.Path(sys.argv[5]) / "release/harnexus-desk"
binary.parent.mkdir(parents=True)
binary.write_text("#!{sys.executable}\\nimport json,sys\\nprint(json.dumps(sys.argv[1:]))\\n")
binary.chmod(0o755)
pathlib.Path({str(home / 'built')!r}).write_bytes(page)
""")
            cargo.chmod(0o755)
            env = dict(os.environ, HOME=tmp, XDG_DATA_HOME=str(home / "data"),
                       PATH=tmp + os.pathsep + os.environ["PATH"])
            cmd = [sys.executable, str(repo / "scripts/install.py")]
            current = home / "data/harnexus-desk/current"
            subprocess.run(cmd, env=env, check=True)
            first = current.resolve(strict=True)
            self.assertEqual((home / "built").read_bytes(), original)
            commands = home / ".local/bin"
            self.assertFalse((commands / "harnexus-desk-morning-report").exists())
            self.assertFalse((current / "morning-report.py").exists())
            result = subprocess.check_output([commands / "harnexus-desk", "report", "--help"], env=env)
            self.assertEqual(json.loads(result), ["report", "--help"])
            for launch in ([commands / "harnexus-desk-dispatch-picker"],
                           [sys.executable, current / "dispatch-picker.py"]):
                result = subprocess.check_output([*launch, "hello world", "--flag"], env=env)
                self.assertEqual(json.loads(result), ["picker", "hello world", "--flag"])

            previous = commands / "harnexus-desk-morning-report"
            launcher = (ROOT / "tests/fixtures/previous-launcher.txt").read_bytes()
            previous.write_bytes(launcher)
            previous.chmod(0o755)
            picker.write_text("broken")
            git("commit", "-am", "broken")
            failed = subprocess.run(cmd, env=env, capture_output=True)
            self.assertNotEqual(failed.returncode, 0)
            self.assertEqual(current.resolve(strict=True), first)
            self.assertEqual(previous.read_bytes(), launcher)

            picker.write_text("updated")
            git("commit", "-am", "update")
            subprocess.run(cmd, env=env, check=True)
            self.assertFalse(previous.exists())
            self.assertNotEqual(first, current.resolve(strict=True))
            self.assertEqual((home / "built").read_bytes(), b"updated")
            self.assertTrue((first / "harnexus-desk").is_file())

            previous.write_text("custom")
            for mode in (0o755, 0o111):
                previous.chmod(mode)
                subprocess.run(cmd, env=env, check=True)
                previous.chmod(0o755)
                self.assertEqual(previous.read_text(), "custom")

    def test_launch_command_default_data_and_missing_install(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            env = dict(os.environ, HOME=tmp, XDG_DATA_HOME="")
            launcher = home / "harnexus-desk-dispatch-picker"
            shutil.copyfile(ROOT / "scripts/launcher.py", launcher)
            result = subprocess.run(
                [sys.executable, str(launcher)], env=env, text=True, capture_output=True
            )
            self.assertEqual(result.returncode, 1)
            self.assertIn("dotctl sync-agent-tools --force", result.stderr)
            app = home / ".local/share/harnexus-desk/current"
            app.mkdir(parents=True)
            (app / "dispatch-picker.py").write_text("raise SystemExit(23)")
            result = subprocess.run([sys.executable, str(launcher)], env=env)
            self.assertEqual(result.returncode, 23)
