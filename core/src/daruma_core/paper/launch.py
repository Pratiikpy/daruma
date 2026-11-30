"""Paper mode's launcher (PRD Q1, F1; `research/harvest/paper-mode.md`): the whole product on an anvil fork of HSK
Chain mainnet, deployed and configured by the same tools as live.

``start`` forks mainnet some hours back, so the deploy's real waits (each pool's listing delay and the agent's
appointment delay) can be served on the fork's clock and the clock still end at the wall clock's time. It then
deploys with the deploy tool (``--local``), appoints and funds through the owner commands, and starts the gateway,
the recorder, the sync trader, the agent's loop and the app. One function writes every service's configuration from
the endpoint and the deployment manifest, the same function a live run uses, so paper and live differ only in the
endpoint and the deployment it points at. ``stop`` stops every process ``start`` recorded, by its PID.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import secrets
import signal
import socket
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from daruma_core.chain.reader import Rpc, call_view
from daruma_core.chain.v2 import pairs_for
from daruma_core.deploy.__main__ import main as deploy
from daruma_core.deploy.owner import main as owner
from daruma_core.deploy.tool import Manifest
from daruma_core.paper.sync import base_fee, hold_base_fee

HERE = Path(__file__).resolve()
REPO = HERE.parents[4]
MAINNET_RPC = "https://mainnet.hsk.xyz"
SETUP_BACK_S = 6 * 3_600
"""How far back the fork starts: the deploy waits out three listing delays and the appointment's (an hour each),
which must fit before the clock is brought to the wall clock's time."""
BLOCK_S = 2
FUND_HSK = "12500"
"""The paper vault's starting balance, in HSK sold for USDT by the owner's own ``fund`` command: about 1,000 USDT."""
PORTS = {"node": 18_745, "gateway": 15_890, "app": 3_100}
FORK_CUPS = 100
"""The fork's read budget from mainnet, in anvil's compute units a second (see ``start``)."""


NPX = "npx.cmd" if sys.platform == "win32" else "npx"
ANVIL_MIN = (1, 10, 1)
"""Anvil before 1.10.1 can deadlock in fork mode when fork reads and ``eth_getLogs`` run together, and then never
answers again (foundry-rs/foundry#17596, fixed by #17598): the app's scans and the agent's reads do exactly that."""


def anvil_binary() -> str:
    """The node paper mode runs on (``DARUMA_ANVIL``, else ``anvil`` on the path), refused when it is too old."""
    exe = os.environ.get("DARUMA_ANVIL", "anvil")
    try:
        out = subprocess.run([exe, "--version"], capture_output=True, text=True, check=True, timeout=30).stdout
    except (OSError, subprocess.SubprocessError) as error:
        raise LaunchError(f"no anvil at {exe!r}: {error}") from error
    found = re.search(r"Version: (\d+)\.(\d+)\.(\d+)", out)
    version = tuple(int(x) for x in found.groups()) if found else (0, 0, 0)
    if version < ANVIL_MIN:
        need = ".".join(map(str, ANVIL_MIN))
        have = ".".join(map(str, version))
        raise LaunchError(f"anvil {have} at {exe!r} can deadlock in fork mode (foundry-rs/foundry#17596): "
                          f"paper mode needs {need} or later; set DARUMA_ANVIL to it")  # fmt: skip
    return exe


class LaunchError(RuntimeError):
    pass


def _key() -> tuple[str, str]:
    """A throwaway key for the paper chain only: it holds nothing anywhere else."""
    out = subprocess.run(["cast", "wallet", "new", "--json"], capture_output=True, text=True, check=True).stdout
    w = json.loads(out)[0]
    return str(w["address"]), str(w["private_key"])


def _env_file(path: Path, **values: str) -> Path:
    path.write_text("".join(f"{k}={v}\n" for k, v in values.items()), encoding="utf-8")
    return path


@dataclass(frozen=True)
class Files:
    """Where one run's keys and state live: outside the repository, never committed."""

    root: Path

    def __getattr__(self, name: str) -> Path:
        return self.root / {"deployer": "deployer.env", "agent": "agent.env", "keeper": "keeper.env",
                            "kernel": "kernel.env", "keeper_approval": "keeper-approval.env", "token": "token.env",
                            "seed": "seed.env", "manifest": "177.json", "record": "record",
                            "evidence": "evidence", "state": "paper.json", "logs": "logs"}[name]  # fmt: skip


def configs(endpoint: str, manifest: dict[str, Any], f: Files, secrets_: dict[str, str]) -> dict[str, dict[str, str]]:
    """Every service's configuration for one deployment reached at ``endpoint``. Live and paper call this alike."""
    c = manifest["contracts"]
    gateway = {"GATEWAY_CHAIN_ID": str(manifest["chainId"]), "GATEWAY_RPC_URL": endpoint,
               "GATEWAY_PORT": str(PORTS["gateway"]), "GATEWAY_TOKEN": secrets_["token"],
               "GATEWAY_RELAY_TOKEN": secrets_["relay"], "GATEWAY_VAULT": c["vault"], "GATEWAY_BOOK": c["book"],
               "GATEWAY_FEED": c["feed"], "GATEWAY_AGENT_KEY_FILE": str(f.agent),
               "GATEWAY_APPROVAL_KEY_FILE": str(f.kernel), "GATEWAY_KEEPER_KEY_FILE": str(f.keeper),
               "GATEWAY_KEEPER_APPROVAL_KEY_FILE": str(f.keeper_approval),
               "GATEWAY_JOURNAL": str(f.root / "journal.sqlite"),
               "GATEWAY_KEEPER_JOURNAL": str(f.root / "keeper.sqlite")}  # fmt: skip
    if "arb" in c:
        gateway["GATEWAY_ARB"] = c["arb"]
    app = {"DARUMA_CHAIN_ID": str(manifest["chainId"]), "DARUMA_RPC_URL": endpoint, "DARUMA_VAULT": c["vault"],
           "DARUMA_RECORD_DIR": str(f.record), "DARUMA_EVIDENCE_DIR": str(f.evidence),
           "DARUMA_GATEWAY_URL": f"http://127.0.0.1:{PORTS['gateway']}",
           "DARUMA_GATEWAY_RELAY_TOKEN": secrets_["relay"],
           "DARUMA_FROM_BLOCK": str(min(int(x["block"]) for x in manifest["transactions"]))}  # fmt: skip
    if "arb" in c:
        app["DARUMA_ARB"] = c["arb"]
    agent = {"--manifest": str(f.manifest), "--rpc": endpoint, "--gateway": f"http://127.0.0.1:{PORTS['gateway']}",
             "--token-file": str(f.token), "--approval-key-file": str(f.kernel),
             "--keeper-approval-key-file": str(f.keeper_approval), "--ledger-seed-file": str(f.seed),
             "--record": str(f.record), "--spread-view": str(f.evidence / "view" / "spread.json")}  # fmt: skip
    return {"gateway": gateway, "app": app, "agent": agent}


# ------------------------------------------------------------------------------------------------ processes


SPECS: dict[str, dict[str, Any]] = {}
"""Every service started in this process, as it was started: ``restart`` starts one again exactly the same way."""


def _spawn(name: str, cmd: list[str], cwd: Path, env: dict[str, str], logs: Path, config: str | None = None) -> int:
    # the state file names the configuration a service reads (config.json), never copies its secrets
    SPECS[name] = {"cmd": cmd, "cwd": str(cwd), "config": config, "logs": str(logs)}
    logs.mkdir(parents=True, exist_ok=True)
    out = (logs / f"{name}.log").open("ab")
    # a log written as it happens, so a service's state can be read while it runs
    full = {**os.environ, "PYTHONUNBUFFERED": "1", "PYTHONUTF8": "1", **env}
    if sys.platform == "win32":
        # its own group, so the launcher can stop it with its children and the launcher's exit does not
        proc = subprocess.Popen(cmd, cwd=cwd, env=full, stdout=out, stderr=subprocess.STDOUT,
                                creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)  # fmt: skip
    else:
        proc = subprocess.Popen(cmd, cwd=cwd, env=full, stdout=out, stderr=subprocess.STDOUT,
                                start_new_session=True)  # fmt: skip
    CREATED[proc.pid] = created_at(proc.pid)
    return proc.pid


CREATED: dict[int, str | None] = {}
"""When each process this launcher started was created, as the system reports it: a stop checks it is still ours."""


class Unknown(LaunchError):
    """The system could not be asked about a process (out of memory, a timeout): nothing is concluded from it."""


def created_at(pid: int) -> str | None:
    """The process's creation time as the system reports it, or None when there is no such process. Raises Unknown
    when the question itself fails, so a failure to ask is never read as "gone" or "not ours"."""
    try:
        if sys.platform == "win32":
            done = subprocess.run(["powershell", "-NoProfile", "-Command",
                                   f"$p = Get-Process -Id {int(pid)} -ErrorAction SilentlyContinue; "
                                   "if ($p) { $p.StartTime.ToFileTimeUtc() } else { 'gone' }"],
                                  capture_output=True, text=True, check=False, timeout=60)  # fmt: skip
        else:
            done = subprocess.run(["ps", "-o", "lstart=", "-p", str(int(pid))], capture_output=True, text=True,
                                  check=False, timeout=60)  # fmt: skip
            if done.returncode == 1 and not done.stdout.strip():
                return None
    except (OSError, subprocess.SubprocessError) as error:
        raise Unknown(f"process {pid} could not be looked up: {error}") from error
    out = done.stdout.strip()
    if out == "gone":
        return None
    if not out:
        raise Unknown(f"process {pid} could not be looked up (exit {done.returncode}): {done.stderr.strip()[:200]}")
    return out


def stop_pid(pid: int, created: str | None) -> bool:
    """Stop one process this launcher started, with its children, only if it is still that process: a PID reused
    after a crash or a reboot belongs to someone else and is left alone. True when it was stopped."""
    if created is None:
        return False
    now = created_at(pid)  # raises Unknown when the system cannot be asked
    if now is None or now != created:
        return False
    if sys.platform == "win32":
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, check=False)
        return True
    with contextlib.suppress(ProcessLookupError):
        # its own session's leader, as it was started: never another group
        if os.getpgid(pid) == pid:
            os.killpg(pid, signal.SIGTERM)
            return True
    return False


def _private(path: Path) -> None:
    """Readable by its owner only. On Windows the user's profile already keeps others out; POSIX needs the mode."""
    if sys.platform != "win32":
        os.chmod(path, 0o700 if path.is_dir() else 0o600)


def _wait_rpc(url: str, seconds: int = 120) -> Rpc:
    rpc = Rpc(url, timeout_s=30)
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            rpc.request("eth_chainId", [])
            return rpc
        except Exception:
            time.sleep(1)
    raise LaunchError(f"the paper node at {url} did not answer within {seconds} s")


def _wait_http(url: str, headers: dict[str, str] | None = None, seconds: int = 300) -> None:
    import urllib.request

    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers or {}), timeout=5) as res:
                if res.status < 500:
                    return
        except OSError:
            pass
        time.sleep(2)
    raise LaunchError(f"{url} did not answer within {seconds} s")


def _warp_past(rpc: Rpc, until: int) -> None:
    rpc.request("evm_setNextBlockTimestamp", [hex(until + 1)])
    rpc.request("evm_mine", [])


# ------------------------------------------------------------------------------------------------ start


def ports_taken(ports: dict[str, int] = PORTS, host: str = "127.0.0.1") -> list[str]:
    """Each service whose port something already listens on, checked before anything starts: found late, a taken port
    costs the whole setup (about 8 minutes of fork and deploy) and leaves a run that cannot finish."""
    taken = []
    for name, port in ports.items():
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.settimeout(1)
            if s.connect_ex((host, port)) == 0:
                taken.append(f"{name} ({host}:{port})")
    return taken


def start(root: Path, mainnet: str = MAINNET_RPC, with_app: bool = True) -> dict[str, Any]:
    f = Files(root)
    if root.resolve().is_relative_to(REPO.resolve()):
        raise LaunchError(f"{root} is inside the repository: a run's keys must never sit where they could be committed")
    if f.state.exists():
        raise LaunchError(f"paper mode is already running from {root}: stop or reset it first")
    taken = ports_taken() if with_app else ports_taken({k: v for k, v in PORTS.items() if k != "app"})
    if taken:
        raise LaunchError(f"something already listens on {', '.join(taken)}: stop it first (nothing was started)")
    root.mkdir(parents=True, exist_ok=True)
    _private(root)
    main = Rpc(mainnet, timeout_s=30)
    head = int(main.request("eth_blockNumber", []), 16)
    fork_block = head - SETUP_BACK_S // BLOCK_S
    url = f"http://127.0.0.1:{PORTS['node']}"
    pids: dict[str, int] = {}
    node = anvil_binary()
    pids["node"] = _spawn("node", [node, "--fork-url", mainnet, "--fork-block-number", str(fork_block), "--port",
                                   str(PORTS["node"]), "--chain-id", "177", "--block-time", str(BLOCK_S),
                                   # an upstream request that hangs is given up, never left to wedge the node
                                   "--timeout", "20000", "--retries", "3",
                                   # mainnet's public RPC sits behind Cloudflare, which bans an IP for a while once
                                   # it reads too fast (error 1015, seen 2026-11-30 during a deploy). Its limit is not
                                   # published; anvil's default budget (330 CU/s, about 20 reads a second) tripped it,
                                   # so the fork reads at under a third of that
                                   "--compute-units-per-second", str(FORK_CUPS),
                                   # mainnet's base fee from the first block, and no tip of anvil's own: paper pays
                                   # mainnet's gas (the sync loop then holds the base fee every block)
                                   "--base-fee", str(base_fee(main)), "--disable-min-priority-fee"],
                          REPO, {}, f.logs)  # fmt: skip
    state: dict[str, Any] = {"root": str(root), "pids": pids, "endpoint": url, "forkBlock": fork_block}
    _save(f, state)
    rpc = _wait_rpc(url)

    keys = {name: _key() for name in ("deployer", "agent", "keeper", "guardian")}
    for addr, _ in keys.values():
        rpc.request("anvil_setBalance", [addr, hex(10**25)])
    _env_file(f.deployer, KEY=keys["deployer"][1], ADDRESS=keys["deployer"][0])
    _env_file(f.agent, AGENT_PRIVATE_KEY=keys["agent"][1])
    _env_file(f.keeper, KEEPER_PRIVATE_KEY=keys["keeper"][1])
    _env_file(f.kernel, APPROVAL_KEY=secrets.token_hex(32))
    _env_file(f.keeper_approval, APPROVAL_KEY=secrets.token_hex(32))
    token, relay = secrets.token_hex(32), secrets.token_hex(32)
    _env_file(f.token, GATEWAY_TOKEN=token)
    _env_file(f.seed, LEDGER_SEED=secrets.token_hex(32))

    args = ["mainnet", "--key-file", str(f.deployer), "--key-var", "KEY", "--address-var", "ADDRESS", "--guardian",
            keys["guardian"][0], "--keeper", keys["keeper"][0], "--rpc", url, "--local", "--manifest",
            str(f.manifest)]  # fmt: skip
    for _ in range(12):
        if deploy(args) != 0:
            raise LaunchError("the deploy tool stopped: see its output above")
        listing = str(Manifest.load(f.manifest).data.get("listing", ""))
        if listing == "listed" and "arb" in Manifest.load(f.manifest).data["contracts"]:
            break
        if not listing.startswith("waiting until"):
            raise LaunchError(f"the deploy ended in {listing!r}")
        _warp_past(rpc, int(listing.rsplit(" ", 1)[1]))
    else:
        raise LaunchError("the deploy did not finish listing")
    base = ["--manifest", str(f.manifest), "--key-file", str(f.deployer), "--key-var", "KEY", "--address-var",
            "ADDRESS", "--rpc", url]  # fmt: skip
    if owner([*base, "appoint", keys["agent"][0], "--days", "30", "--budget", "100"]) != 0:
        raise LaunchError("appointing the agent failed")
    now_fork = int(rpc.request("eth_getBlockByNumber", ["latest", False])["timestamp"], 16)
    _warp_past(rpc, now_fork + 3_600)
    if owner([*base, "apply-agent"]) != 0 or owner([*base, "fund", FUND_HSK]) != 0:
        raise LaunchError("applying the agent or funding the vault failed")
    # the setup's waits are served; from here the fork's clock is the wall clock's
    fork_now = int(rpc.request("eth_getBlockByNumber", ["latest", False])["timestamp"], 16)
    wall = int(time.time())
    if fork_now > wall:
        raise LaunchError(f"the setup ran {fork_now - wall} s past the wall clock: start the fork further back")
    _warp_past(rpc, wall)
    # the setup's empty blocks lowered the base fee: mainnet's again before any service prices gas
    hold_base_fee(rpc, base_fee(main))
    rpc.request("evm_mine", [])

    m = Manifest.load(f.manifest).data
    # everything a service reads from the state is written before the first service starts
    state.update({"contracts": m["contracts"], "tracked": tracked(main, rpc, m), "startedAt": wall})
    _save(f, state)
    cfg = configs(url, m, f, {"token": token, "relay": relay})
    (root / "config.json").write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
    for secret in (*root.glob("*.env"), root / "config.json"):
        _private(secret)
    try:
        _services(root, f, state, pids, cfg, mainnet, token, with_app)
    except (subprocess.CalledProcessError, LaunchError) as error:
        # nothing is left running untracked: everything started so far is stopped, and the run is cleared
        stop(root)
        detail = getattr(error, "stderr", b"") or b""
        tail = detail.decode("utf-8", "replace")[-1500:] if isinstance(detail, bytes) else str(detail)[-1500:]
        raise LaunchError(f"a service did not start: {error} {tail}".strip()) from error
    return state


def _save(f: Files, state: dict[str, Any]) -> None:
    state["services"] = SPECS
    state["created"] = {name: CREATED.get(pid) for name, pid in state["pids"].items()}
    f.state.write_text(json.dumps(state, indent=2), encoding="utf-8")
    _private(f.state)


def _services(root: Path, f: Files, state: dict[str, Any], pids: dict[str, int], cfg: dict[str, dict[str, str]],
              mainnet: str, token: str, with_app: bool) -> None:  # fmt: skip
    """The gateway, recorder, sync trader, agent and app, the state saved after each one starts."""
    py = sys.executable
    pids["gateway"] = _spawn("gateway", ["node", "--import", "tsx", "src/main.ts"], REPO / "gateway", cfg["gateway"],
                             f.logs, "gateway")  # fmt: skip
    _save(f, state)
    _wait_http(f"http://127.0.0.1:{PORTS['gateway']}/v1/ready", {"authorization": f"Bearer {token}"})
    pids["recorder"] = _spawn("recorder", [py, "-m", "daruma_core.evidence", "run", "--out", str(f.evidence / "raw"),
                                           "--rpc", mainnet], REPO / "core", {}, f.logs)  # fmt: skip
    _save(f, state)
    pids["sync"] = _spawn("sync", [py, "-m", "daruma_core.paper", "sync", "--root", str(root), "--mainnet", mainnet],
                          REPO / "core", {}, f.logs)  # fmt: skip
    _save(f, state)
    agent_args = [x for kv in cfg["agent"].items() for x in kv]
    pids["agent"] = _spawn("agent", [py, "-m", "daruma_core.agent", *agent_args], REPO / "core", {}, f.logs)
    _save(f, state)
    if with_app:
        app = REPO / "app"
        # built every start: a build left from older source would show something other than this code
        subprocess.run([NPX, "next", "build"], cwd=app, check=True, capture_output=True)
        pids["app"] = _spawn("app", [NPX, "next", "start", "-p", str(PORTS["app"])], app, cfg["app"], f.logs, "app")
        _save(f, state)
        _wait_http(f"http://127.0.0.1:{PORTS['app']}/")
    state["app"] = f"http://127.0.0.1:{PORTS['app']}" if with_app else None
    _save(f, state)


def tracked(main: Rpc, fork: Rpc, m: dict[str, Any]) -> dict[str, Any]:
    """The pools the sync trader keeps on mainnet's prices: the vault's listed HSKSwap pools (read from the paper
    vault) and every V2 pair for their assets (found on mainnet, where they trade)."""
    vault = m["contracts"]["vault"]
    (quote,) = call_view(fork, vault, "QUOTE", (), ("address",), (), "latest")
    (count,) = call_view(fork, vault, "poolCount", (), ("uint256",), (), "latest")
    pools = [str(call_view(fork, vault, "poolList", ("uint256",), ("address",), (i,), "latest")[0])
             for i in range(int(count))]  # fmt: skip
    v2: list[list[str]] = []
    for pool in pools:
        (t0,) = call_view(main, pool, "token0", (), ("address",), (), "latest")
        (t1,) = call_view(main, pool, "token1", (), ("address",), (), "latest")
        asset = str(t1) if str(t0).lower() == str(quote).lower() else str(t0)
        for p in pairs_for(main, 177, asset, str(quote), "latest"):
            if not isinstance(p, tuple):
                v2.append([p.venue.name, p.pair])
    return {"v3": pools, "v2": v2, "quote": str(quote)}


def restart(root: Path, name: str) -> int:
    """One service stopped and started again as it was first started (the app rebuilt first, from the source now)."""
    f = Files(root)
    if not f.state.exists():
        raise LaunchError("paper mode is not running")
    state = json.loads(f.state.read_text(encoding="utf-8"))
    spec = state.get("services", {}).get(name)
    if spec is None or name == "node":
        raise LaunchError(f"{name!r} cannot be restarted on its own (the node holds the paper chain: use reset)")
    stop_pid(int(state["pids"][name]), state.get("created", {}).get(name))
    if name == "app":
        subprocess.run([NPX, "next", "build"], cwd=spec["cwd"], check=True, capture_output=True)
    cfg = json.loads((root / "config.json").read_text(encoding="utf-8"))
    env = cfg[spec["config"]] if spec.get("config") else {}
    SPECS.update(state.get("services", {}))
    CREATED.update({int(state["pids"][n]): c for n, c in state.get("created", {}).items()})
    pid = _spawn(name, spec["cmd"], Path(spec["cwd"]), env, Path(spec["logs"]), spec.get("config"))
    state["pids"][name] = pid
    _save(f, state)
    if name == "app":
        _wait_http(f"http://127.0.0.1:{PORTS['app']}/")
    return pid


def stop(root: Path) -> list[str]:
    f = Files(root)
    if not f.state.exists():
        return []
    state = json.loads(f.state.read_text(encoding="utf-8"))
    stopped = []
    created = state.get("created", {})
    unsure: dict[str, int] = {}
    for name, pid in reversed(list(state.get("pids", {}).items())):
        try:
            if stop_pid(int(pid), created.get(name)):
                stopped.append(f"{name} ({pid})")
            else:
                stopped.append(f"{name} ({pid}: already gone, or no longer ours, left alone)")
        except Unknown as error:
            unsure[name] = int(pid)
            stopped.append(f"{name} ({pid}: not checked, {error})")
    if unsure:
        # the record stays while any process could not be checked, so the next stop can finish the job
        state["pids"] = {n: p for n, p in state["pids"].items() if n in unsure}
        f.state.write_text(json.dumps(state, indent=2), encoding="utf-8")
        raise LaunchError("not every process could be checked: " + "; ".join(stopped) + ". Run stop again.")
    f.state.unlink()
    return stopped
