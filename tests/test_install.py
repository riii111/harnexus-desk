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
            env = dict(os.environ, HOME=tmp, XDG_DATA_HOME=tmp)
            repo = Path(tmp) / "source"
            repo.mkdir()
            shutil.copytree(
                ROOT / "app", repo / "app", ignore=shutil.ignore_patterns("__pycache__")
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
            git("add", "app", "scripts/launcher.py")
            git("commit", "-m", "initial")
            picker = repo / "app/picker.html"
            picker.write_text("uncommitted")
            cmd = [sys.executable, str(script)]
            current = Path(tmp) / "harnexus-desk/current"
            subprocess.run(cmd, env=env, check=True)
            for name in (
                "harnexus-desk-morning-report", "harnexus-desk-dispatch-picker"
            ):
                self.assertTrue(os.access(Path(tmp) / ".local/bin" / name, os.X_OK))
            first = current.resolve(strict=True)
            for file in (ROOT / "app").iterdir():
                if file.suffix in {".py", ".html"}:
                    self.assertEqual(
                        (first / file.name).read_bytes(), file.read_bytes()
                    )
            for name, script_name in (
                ("harnexus-desk-morning-report", "morning-report.py"),
                ("harnexus-desk-dispatch-picker", "dispatch-picker.py"),
            ):
                (first / script_name).write_text("raise SystemExit(23)\n")
                result = subprocess.run([str(Path(tmp) / ".local/bin" / name)], env=env)
                self.assertEqual(result.returncode, 23)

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

    def test_launch_commands_resolve_version_and_forward_arguments(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            env = dict(os.environ, HOME=tmp, XDG_DATA_HOME=str(home / "data"))
            data = home / "data/harnexus-desk"
            release = data / "release"
            release.mkdir(parents=True)
            (data / "current").symlink_to(release, target_is_directory=True)
            for command, script in (
                ("harnexus-desk-morning-report", "morning-report.py"),
                ("harnexus-desk-dispatch-picker", "dispatch-picker.py"),
            ):
                (release / script).write_text(
                    "import json, sys\nprint(json.dumps(sys.argv[1:]))\nsys.exit(23)\n"
                )
                launcher = home / command
                shutil.copyfile(ROOT / "scripts/launcher.py", launcher)
                result = subprocess.run(
                    [sys.executable, str(launcher), "hello world", "--flag"],
                    env=env,
                    text=True,
                    capture_output=True,
                )
                self.assertEqual(result.returncode, 23, result.stderr)
                self.assertEqual(result.stdout.strip(), '["hello world", "--flag"]')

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
