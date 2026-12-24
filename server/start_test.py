"""Run with python3 server/start_test.py; only synthetic commands are on PATH."""

from pathlib import Path
import shutil
import subprocess
import tempfile


server = Path(__file__).resolve().parent
bash = shutil.which("bash")
with tempfile.TemporaryDirectory(dir=server) as tmp:
    root = Path(tmp)
    shutil.copyfile(server / "start.sh", root / "start.sh")
    (root / "compose.yaml").touch()
    (root / "dirname").symlink_to(shutil.which("dirname"))

    def stub(name, body):
        path = root / name
        path.write_text(f"#!{bash}\n{body}\n")
        path.chmod(0o700)

    stub("openssl", "printf 'reached secret setup\\n' >&2; exit 99")
    stub("curl", "exit 98")
    stub("docker", """
case $1 in
  version)
    [[ $2 == --format && $3 == *'.Server.Components'* ]] || exit 97
    printf '%s\\n' "$COMPONENTS"; exit "$ENGINE_RC" ;;
  compose) [[ $2 == version ]] || exit 97; exit "$COMPOSE_RC" ;;
  ps) printf '%s\\n' "$CONTAINERS"; exit "$PS_RC" ;;
  container)
    [[ $2 == inspect && $3 == --format && $5 == -- ]] || exit 97
    case $6 in
      a) printf '%s\\n' "$FIRST" ;;
      b) printf '%s\\n' "$SECOND" ;;
      *) exit 97 ;;
    esac
    exit "$INSPECT_RC" ;;
  *) exit 97 ;;
esac
""")

    defaults = dict(PATH=tmp, COMPONENTS="Engine\ncontainerd", CONTAINERS="",
                    ENGINE_RC="0", COMPOSE_RC="0", PS_RC="0", INSPECT_RC="0",
                    FIRST="other", SECOND="other")

    def check(expected, **env):
        result = subprocess.run([bash, root / "start.sh", "https://foundry.example.invalid"],
                                env=defaults | env, capture_output=True, text=True, timeout=5)
        assert expected in result.stderr, result
        assert result.returncode == (99 if expected == "reached secret setup" else 1), result
        assert not (root / ".chat-card-clarity.env").exists()

    canonical = "upgrade chat-card-clarity /chat-card-clarity-clarity-1"
    check("reachable Docker Engine", COMPONENTS="Podman Engine\nEngine API")
    check("reachable Docker Engine", ENGINE_RC="1")
    check("Docker Compose v2", COMPOSE_RC="1")
    check("Could not list", PS_RC="1")
    check("Could not inspect", CONTAINERS="a", INSPECT_RC="1")
    check("Unexpected Docker container inspection", CONTAINERS="a", FIRST="")
    check("Another Clarity", CONTAINERS="a", FIRST="clarity")
    check("Another Clarity", CONTAINERS="a", FIRST="upgrade second /second-clarity-1")
    check("Another Clarity", CONTAINERS="a\nb", FIRST=canonical, SECOND="clarity")
    check("More than one", CONTAINERS="a\nb", FIRST=canonical,
          SECOND="upgrade chat-card-clarity /chat-card-clarity_clarity_1")
    check("reached secret setup")
    check("reached secret setup", CONTAINERS="a\nb", FIRST=canonical)
    check("reached secret setup", CONTAINERS="a", COMPOSE_PROJECT_NAME="custom",
          FIRST="upgrade custom /custom-clarity-1")

print("startup guard: passed")
