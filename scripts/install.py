"""Build a committed revision and atomically switch both Desk commands."""

import hashlib
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

PREVIOUS_LAUNCHER_SHA256 = "9cda38838e690c7a0f8aa6ed3704a722621baf6e812018bc55c4dea1d57403df"
COMMANDS = ("harnexus-desk", "harnexus-desk-dispatch-picker")


def install(repo, root, bin_dir):
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=repo)

    revision = git("rev-parse", "--verify", "HEAD^{commit}").decode().strip()
    launcher = git("cat-file", "blob", f"{revision}:scripts/launcher.py")
    compile(launcher, "launcher.py", "exec")
    entrypoint = git("cat-file", "blob", f"{revision}:scripts/entrypoint.py")
    compile(entrypoint, "entrypoint.py", "exec")
    root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        stage = Path(tmp)
        source = stage / "source"
        files = git(
            "ls-tree", "-rz", "--name-only", revision, "--",
            "server/src", "server/static", "server/tools",
            "Cargo.toml", "Cargo.lock", "rust-toolchain.toml",
        )
        for name in files.decode().split("\0"):
            if name:
                target = source / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(git("cat-file", "blob", f"{revision}:{name}"))

        build = stage / "target"
        subprocess.run(
            ["cargo", "build", "--locked", "--release", "--target-dir", str(build)],
            cwd=source, check=True,
        )
        app = stage / "server"
        app.mkdir()
        shutil.copy2(build / "release/harnexus-desk", app / "harnexus-desk")
        subprocess.run([app / "harnexus-desk", "report", "--help"], check=True,
                       stdout=subprocess.DEVNULL)

        (app / "dispatch-picker.py").write_bytes(entrypoint)

        bin_dir.mkdir(parents=True, exist_ok=True)
        for command in COMMANDS:
            with tempfile.NamedTemporaryFile(dir=bin_dir, delete=False) as output:
                temp_command = Path(output.name)
                try:
                    output.write(launcher)
                    output.flush()
                    temp_command.chmod(0o755)
                    temp_command.replace(bin_dir / command)
                finally:
                    temp_command.unlink(missing_ok=True)

        release = root / f"{revision}-{stage.name}"
        link = stage / "current"
        link.symlink_to(release.name, target_is_directory=True)
        app.rename(release)
        link.replace(root / "current")

        # 同名の独自コマンドを残すため、配布したランチャーと一致する場合だけ撤去する。
        previous = bin_dir / "harnexus-desk-morning-report"
        if previous.is_file() and not previous.is_symlink():
            try:
                contents = previous.read_bytes()
            except (PermissionError, FileNotFoundError):
                return
            if hashlib.sha256(contents).hexdigest() == PREVIOUS_LAUNCHER_SHA256:
                previous.unlink()


if __name__ == "__main__":
    home = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
    install(
        Path(__file__).resolve().parents[1], home / "harnexus-desk", Path.home() / ".local/bin"
    )
