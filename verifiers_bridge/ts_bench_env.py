"""Cross-platform Prime Intellect Verifiers bridge for ts-agent-eval-bench.

Invokes the zero-dependency Node.js host harness (`harness/run_trial.mjs`) using
`shutil.which("node")` so it runs identically on Windows PowerShell and Linux/macOS.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional

REPO_ROOT = Path(__file__).resolve().parent.parent
TASKS_DIR = REPO_ROOT / "tasks"
RUN_TRIAL_SCRIPT = REPO_ROOT / "harness" / "run_trial.mjs"
RESULTS_DIR = REPO_ROOT / "results"


@dataclass
class TaskSpec:
    task_id: str
    task_dir: Path
    title: str
    domain: str
    memory_mb: int
    instruction: str


def _parse_simple_toml(path: Path) -> Dict[str, Any]:
    data: Dict[str, Any] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or line.startswith("["):
            continue
        match = re.match(r'^([A-Za-z0-9_]+)\s*=\s*(.+)$', line)
        if not match:
            continue
        key, val = match.group(1), match.group(2).strip()
        if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
            data[key] = val[1:-1]
        elif re.match(r"^-?\d+$", val):
            data[key] = int(val)
        elif re.match(r"^-?\d+\.\d+$", val):
            data[key] = float(val)
        elif val.lower() in ("true", "false"):
            data[key] = val.lower() == "true"
        else:
            data[key] = val
    return data


def load_tasks(tasks_root: Path = TASKS_DIR) -> List[TaskSpec]:
    """Load all benchmark tasks and their prompt instructions."""
    specs: List[TaskSpec] = []
    for entry in sorted(tasks_root.iterdir()):
        if not entry.is_dir():
            continue
        toml_path = entry / "task.toml"
        instr_path = entry / "instruction.md"
        if not toml_path.exists() or not instr_path.exists():
            continue
        meta = _parse_simple_toml(toml_path)
        specs.append(
            TaskSpec(
                task_id=str(meta.get("id", entry.name)),
                task_dir=entry,
                title=str(meta.get("title", entry.name)),
                domain=str(meta.get("domain", "unknown")),
                memory_mb=int(meta.get("memory_mb", 512)),
                instruction=instr_path.read_text(encoding="utf-8"),
            )
        )
    return specs


def evaluate_task(
    task_id_or_dir: str | Path,
    mode: str = "agent",
    agent_cmd: Optional[str] = None,
    timeout_sec: int = 300,
) -> Dict[str, Any]:
    """Execute one air-gapped Docker trial via `node harness/run_trial.mjs`."""
    node_bin = shutil.which("node")
    if not node_bin:
        raise RuntimeError("Node.js executable ('node') was not found on PATH.")

    candidate = Path(task_id_or_dir)
    if candidate.exists() and candidate.is_dir():
        task_dir = candidate.resolve()
    else:
        task_dir = (TASKS_DIR / str(task_id_or_dir)).resolve()

    if not task_dir.exists():
        raise FileNotFoundError(f"Task directory not found: {task_dir}")

    env = os.environ.copy()
    if agent_cmd is not None:
        env["AGENT_CMD"] = agent_cmd

    cmd = [node_bin, str(RUN_TRIAL_SCRIPT), str(task_dir), mode]
    proc = subprocess.run(
        cmd,
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout_sec,
        check=False,
    )

    reward_path = RESULTS_DIR / task_dir.name / mode / "reward.json"
    if reward_path.exists():
        payload = json.loads(reward_path.read_text(encoding="utf-8"))
        payload["exit_code"] = proc.returncode
        return payload

    return {
        "reward": 0.0,
        "passed": False,
        "task_id": task_dir.name,
        "reason": f"HARNESS_ERROR_EXIT_{proc.returncode}",
        "stdout": proc.stdout[-2000:],
        "stderr": proc.stderr[-2000:],
    }


class TsBenchEnvironment:
    """Lightweight Verifiers-compatible environment facade for ts-agent-eval-bench."""

    def __init__(self, tasks_root: Path = TASKS_DIR) -> None:
        self.tasks = load_tasks(tasks_root)

    def get_dataset(self) -> List[Dict[str, Any]]:
        """Return dataset rows compatible with Verifiers prompt/info conventions."""
        return [
            {
                "prompt": [{"role": "user", "content": t.instruction}],
                "info": {
                    "task_id": t.task_id,
                    "task_dir": str(t.task_dir),
                    "title": t.title,
                    "domain": t.domain,
                    "memory_mb": t.memory_mb,
                },
            }
            for t in self.tasks
        ]

    def score(self, task_id: str, mode: str = "agent", agent_cmd: Optional[str] = None) -> float:
        result = evaluate_task(task_id, mode=mode, agent_cmd=agent_cmd)
        return float(result.get("reward", 0.0))


def load_environment(**kwargs: Any) -> TsBenchEnvironment:
    """Entry point compatible with `verifiers.load_environment`."""
    tasks_root = Path(kwargs["tasks_root"]) if "tasks_root" in kwargs else TASKS_DIR
    return TsBenchEnvironment(tasks_root=tasks_root)


if __name__ == "__main__":
    env = load_environment()
    print(json.dumps([row["info"] for row in env.get_dataset()], indent=2))
