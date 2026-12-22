"""Install the committed Desk runtime without modifying the checkout."""

import os
import subprocess
import tempfile
from pathlib import Path

FILES = (
    "picker/dispatch-picker.py",
    "static/picker.html",
    "morning/morning-report.py",
    "morning/morning_delivery.py",
    "morning/morning_observe.py",
    "morning/morning_store.py",
    "static/morning.html",
)
COMMANDS = ("harnexus-desk-morning-report", "harnexus-desk-dispatch-picker")


def install(repo, root, bin_dir):
    root.mkdir(parents=True, exist_ok=True)
    revision = subprocess.check_output(
        ["git", "rev-parse", "--verify", "HEAD^{commit}"], cwd=repo, text=True
    ).strip()
    launcher = subprocess.check_output(
        ["git", "cat-file", "blob", f"{revision}:scripts/launcher.py"], cwd=repo
    )
    compile(launcher, "launcher.py", "exec")
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        stage = Path(tmp)
        app = stage / "server"
        app.mkdir()
        for name in FILES:
            data = subprocess.check_output(
                ["git", "cat-file", "blob", f"{revision}:server/{name}"], cwd=repo
            )
            if not data.strip():
                raise ValueError(f"Empty application file: {name}")
            if name.endswith(".py"):
                compile(data, name, "exec")
            target = app / name
            target.parent.mkdir(exist_ok=True)
            target.write_bytes(data)

        # 既存のランチャーも current 直下を参照するため、起動用のパスを維持する。
        for entry in ("morning/morning-report.py", "picker/dispatch-picker.py"):
            (app / Path(entry).name).symlink_to(entry)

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

        # Running reports can still open their own templates after an update.
        release = root / f"{revision}-{stage.name}"
        link = stage / "current"
        link.symlink_to(release.name, target_is_directory=True)
        app.rename(release)
        link.replace(root / "current")


if __name__ == "__main__":
    home = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
    install(
        Path(__file__).resolve().parents[1], home / "harnexus-desk", Path.home() / ".local/bin"
    )
