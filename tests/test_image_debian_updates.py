"""The image takes Debian's security updates on every build.

Found on v0.9.945: the python:3.14-slim base was nine days old and six
packages from stable-security (OpenSSL among them) were pending in the
released image. The Dockerfile now runs dist-upgrade, the CI passes a value
that changes per run so the layer is never replayed from cache, and a CI step
fails the build if the pushed image still has pending updates.
"""

import os
import re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as f:
        return f.read()


def test_the_dockerfile_upgrades_before_it_installs():
    d = _read("Dockerfile")
    run = re.search(r"ARG APT_REFRESH=local\nRUN (.*?)\n\n", d, re.S).group(1)
    assert "$APT_REFRESH" in run                       # the arg is used, so it busts the cache
    up, inst = run.index("apt-get dist-upgrade -y"), run.index("apt-get install -y")
    assert run.index("apt-get update") < up < inst
    assert "DEBIAN_FRONTEND=noninteractive" in run
    assert run.rstrip().endswith("rm -rf /var/lib/apt/lists/*")


def test_ci_changes_the_refresh_value_on_every_run_in_both_build_steps():
    w = _read(".github", "workflows", "docker-publish.yml")
    assert w.count("APT_REFRESH=${{ github.run_id }}-${{ github.run_attempt }}") == 2


def test_ci_fails_a_build_with_pending_updates():
    w = _read(".github", "workflows", "docker-publish.yml")
    step = w.split("- name: Image has no pending Debian updates", 1)[1].split("\n  # ", 1)[0]
    assert "apt-get -s dist-upgrade" in step and 'grep "^Inst "' in step
    assert "exit 1" in step
