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
            for name, mode in (("morning-report", "morning"), ("dispatch-picker", "picker")):
                for launch in ([home / ".local/bin" / f"harnexus-desk-{name}"],
                               [sys.executable, current / f"{name}.py"]):
                    result = subprocess.check_output([*launch, "hello world", "--flag"], env=env)
                    self.assertEqual(json.loads(result), [mode, "hello world", "--flag"])

            picker.write_text("updated")
            git("commit", "-am", "update")
            subprocess.run(cmd, env=env, check=True)
            second = current.resolve(strict=True)
            self.assertNotEqual(first, second)
            self.assertEqual((home / "built").read_bytes(), b"updated")
            self.assertTrue((first / "harnexus-desk").is_file())
            picker.write_text("broken")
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
            self.assertIn("dotctl sync-agent-tools --force", result.stderr)
            app = home / ".local/share/harnexus-desk/current"
            app.mkdir(parents=True)
            (app / "morning-report.py").write_text("raise SystemExit(23)")
            result = subprocess.run([sys.executable, str(launcher)], env=env)
            self.assertEqual(result.returncode, 23)
