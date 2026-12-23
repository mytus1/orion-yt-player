#!/usr/bin/env python3
"""Install with --install in a full development clone. Git supplies refs on stdin."""
import getpass
import os
from pathlib import Path
import re
import socket
import subprocess
import sys

# This reviewed commit records the project's neutral identity.
BASE = "471901145f3e3fd8a8ce03d690f850936266b43f"
OWN_HOOK = (b"Install with --install in a full development clone.", b"Private, repository-local Git pre-push gate.")
os.environ["GIT_NO_REPLACE_OBJECTS"] = "1"


def git(*args):
    return subprocess.check_output(["git", *args], stderr=subprocess.DEVNULL)


def install(name, email):
    if subprocess.run(["git", "config", "--get", "core.hooksPath"],
                      stdout=subprocess.DEVNULL).returncode != 1:
        sys.exit("Custom hooks path detected. Integrate the check manually.")
    path = Path(os.fsdecode(git("rev-parse", "--git-path", "hooks/pre-push").strip()))
    path.parent.mkdir(exist_ok=True)
    source = Path(__file__).read_bytes()
    if path.is_symlink():
        sys.exit("Existing pre-push hook preserved. Integrate the check manually.")
    if path.exists() and path.read_bytes() != source:
        # Replace an earlier version of this check, keeping a copy. Leave any other hook alone.
        if not any(mark in path.read_bytes()[:400] for mark in OWN_HOOK):
            sys.exit("Existing pre-push hook preserved. Integrate the check manually.")
        path.replace(path.with_name("pre-push.previous"))
        print("Replaced the earlier check. The old copy is hooks/pre-push.previous.")
    if not path.exists():
        with path.open("xb") as out:
            out.write(source)
    path.chmod(0o700)
    for key, value in (("user.name", name), ("user.email", email), ("user.useConfigOnly", "true")):
        git("config", "--local", key, value)
    print("Configured this clone. Use TZ=UTC git commit for new commits.")


def rules():
    patterns = {
        "email": r"[\w.+-]+@[\w.-]+\.[a-z]{2,}",
        "user path": r"(?:/(?:home|Users|mnt|Volumes|media)/|[a-z]:[\\/]+Users[\\/]+)[^/\\\s]+",
        "phone": r"(?<![\w.-])(?:\+\d{1,3}[-. ]?)?(?:\(?\d{2,4}\)?[ -])\d{3,4}[ -]\d{3,4}(?![\d.])|(?<!\d)0[23478]\d{8}(?!\d)|\+[1-9]\d{9,14}\b",
        "network address": r"(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])",
        "address": r"\b\d{1,5} [a-z]{3,}(?: [a-z]{3,})? (?:street|road|st|rd|lane|ln|ave|avenue|blvd|boulevard|drive|dr)\b",
        "personal details": r"\b(?:the\s+owner(?:'s)?|my\s+(?:phone|address|name\s+is|employer|email)|i\s+live\s+in|my\s+real\s+name|home\s+address|birth\s*date|date\s+of\s+birth)\b",
        "timezone": r"\b(?:Australia|America|Asia|Europe|Africa|Pacific)/[a-z_]+|(?:UTC|GMT)[+-]\d{1,2}|\d{4}-\d\d-\d\dT[\d:.]+(?!-0[78]:00)[+-](?!00:?00)\d\d:?\d\d\b",
        "hardware or IPv6 address": r"(?<![\w:-])(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}(?![\w:-])|(?<![\w:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![\w:])|(?<![\w:])(?:fe80|f[cd][0-9a-f]{2}|2[0-9a-f]{3}):(?:[0-9a-f]{0,4}:){1,6}[0-9a-f]{1,4}(?![\w:])",
        "session cookie": r"\b(?:SAPISID|APISID|HSID|SSID|LOGIN_INFO|VISITOR_INFO1_LIVE|__Secure-\w+)\s*[=:]\s*[\w%./+-]{10,}",
        "pasted lock-screen timeline": r"\b\d\d:\d\d:\d\d (?:locked \||unlocked after \d|loadstart t=|ended t=|lock-screen title: |button: \w+ \()",
        "private material": r"-----BEGIN [\w ]*PRIVATE KEY|github_pat_[a-z0-9_]{25,}|gh[pousr]_[a-z0-9]{30,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}|xox[baprs]-[a-z0-9-]{20,}|\bsk-(?:ant|proj)-[\w-]{16,}|Bearer [a-zA-Z0-9_.-]{24,}",
    }
    names = {getpass.getuser(), Path.home().name, socket.gethostname()}
    common = {"localhost", "user", "root", "runner", "admin", "localhost.localdomain"}
    local = [re.escape(n) for n in names if len(n) > 2 and n.lower() not in common]
    if local:
        patterns["machine or account"] = r"(?<![a-z0-9])(?:" + "|".join(local) + r")(?![a-z])"
    return [(category, re.compile(pattern, re.I)) for category, pattern in patterns.items()]


def stop(oid, reason):
    # Output only an object ID, category and optional line number.
    sys.exit(f"Push stopped at {oid[:12]} ({reason}). Review locally.")


def check_blob(oid, scan):
    if int(git("cat-file", "-s", oid)) > 4 * 1024 * 1024:
        stop(oid, "large file")
    data = git("cat-file", "blob", oid)
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        pos = 8
        while pos + 12 <= len(data):
            size = int.from_bytes(data[pos:pos+4], "big")
            kind = data[pos+4:pos+8]
            if kind not in b"IHDR IDAT IEND PLTE sRGB tRNS gAMA cHRM pHYs".split():
                stop(oid, "image metadata")
            pos += size + 12
            if kind == b"IEND" and pos == len(data):
                return
        stop(oid, "invalid PNG or appended data")
    if b"\0" in data:
        stop(oid, "binary file")
    scan(oid, data)


def check_push(identity):
    patterns = rules()

    def scan(oid, data):
        text = data.decode("utf-8")
        for category, regex in patterns:
            match = regex.search(text)
            if match:
                line = 1 + text.count("\n", 0, match.start())
                stop(oid, f"{category}, line {line}")

    def metadata(oid, kind):
        header, _, body = git("cat-file", kind, oid).partition(b"\n\n")
        fields = header.splitlines()
        for role in ([b"tagger"] if kind == "tag" else [b"author", b"committer"]):
            line = next(s for s in fields if s.startswith(role + b" "))
            person, _, zone = line[len(role)+1:].rsplit(b" ", 2)
            if person != identity or zone != b"+0000":
                stop(oid, "check " + role.decode() + " identity and UTC timestamp")
        scan(oid, body)
        if kind == "tag":
            scan(oid, next(s for s in fields if s.startswith(b"tag ")))
            return fields[0].split()[1].decode()

    tips = set()
    commits = set()
    for update in sys.stdin.buffer:
        _, new, ref, _ = update.split()
        if not re.fullmatch(rb"[a-f0-9]{40}", new):
            sys.exit("Unexpected Git object ID.")
        if not new.strip(b"0"):
            continue
        oid = new.decode()
        scan(oid, ref)
        while git("cat-file", "-t", oid).strip() == b"tag":
            oid = metadata(oid, "tag")
        if git("cat-file", "-t", oid).strip() != b"commit":
            stop(oid, "unsupported ref type")
        tips.add(oid)
        # Include intermediate snapshots even when a later commit removed a file.
        commits.update(git("rev-list", oid, "^" + BASE).decode().splitlines())

    seen = set()
    blocked = re.compile(rb"(^|/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|credentials|id_rsa|id_ed25519|.*\.(?:pem|p12|key))$|^tests/(?:live|browser)/out/|^dist/", re.I)
    for commit in sorted(commits | tips):
        if commit in commits:
            metadata(commit, "commit")
        for entry in git("ls-tree", "-rz", commit).split(b"\0"):
            if not entry:
                continue
            desc, path = entry.split(b"\t", 1)
            _, kind, oid = desc.decode().split()
            scan(oid, path)
            if kind != "blob" or blocked.search(path):
                stop(oid, "private or generated file, or unreviewed submodule")
            if oid not in seen:
                check_blob(oid, scan)
                seen.add(oid)


if __name__ == "__main__":
    try:
        author, address = git("show", "-s", "--format=%an%x00%ae", BASE).strip().split(b"\0")
        if sys.argv[1:] == ["--install"]:
            install(author.decode(), address.decode())
        elif len(sys.argv) == 3:
            check_push(author + b" <" + address + b">")
        else:
            sys.exit("Usage: python3 scripts/pre-push.py --install")
    except (OSError, subprocess.CalledProcessError, ValueError, StopIteration):
        sys.exit("Cannot complete the Git check. Verify the full clone, file encoding and permissions.")
