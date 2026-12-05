#!/opt/ai-review-bot/serena/bin/python -I
"""Runs a command with every Linux capability dropped, failing closed.

A Vercel Sandbox starts commands as the image's USER but with a full capability
set, which bypasses file permissions. This clears the ambient, bounding,
effective, permitted and inheritable sets, sets no-new-privs, checks the result
in /proc/self/status, and only then execs the command. Exit 70 means it refused
to run the command, 127 and 126 mean the command was not found or not executable.

Without CAP_SETPCAP the bounding set cannot be dropped and is left as it is. The
guarantee then rests on the empty permitted set plus no-new-privs, which stop
every exec from gaining capabilities.
"""

import ctypes
import errno
import os
import platform
import sys

PR_CAPBSET_DROP = 24
PR_CAP_AMBIENT = 47
PR_CAP_AMBIENT_CLEAR_ALL = 4
PR_SET_NO_NEW_PRIVS = 38
CAP_SETPCAP = 8
CAPSET_SYSCALL = {"x86_64": 126, "aarch64": 91}
LINUX_CAPABILITY_VERSION_3 = 0x20080522
USAGE_EXIT = 64
UNSAFE_EXIT = 70
EXEC_FAILED_EXIT = 126
NOT_FOUND_EXIT = 127


class Header(ctypes.Structure):
    _fields_ = [("version", ctypes.c_uint32), ("pid", ctypes.c_int)]


class Data(ctypes.Structure):
    _fields_ = [
        ("effective", ctypes.c_uint32),
        ("permitted", ctypes.c_uint32),
        ("inheritable", ctypes.c_uint32),
    ]


def status_field(name: str) -> int:
    with open("/proc/self/status", encoding="ascii") as status:
        for line in status:
            if line.startswith(f"{name}:"):
                return int(line.split()[1], 16)
    raise RuntimeError(f"/proc/self/status has no {name}")


def last_cap() -> int:
    with open("/proc/sys/kernel/cap_last_cap", encoding="ascii") as handle:
        return int(handle.read())


def drop_capabilities(libc: ctypes.CDLL) -> None:
    can_drop_bounding = bool(status_field("CapEff") & (1 << CAP_SETPCAP))
    libc.prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0)
    for cap in range(last_cap() + 1):
        if libc.prctl(PR_CAPBSET_DROP, cap, 0, 0, 0) != 0:
            if can_drop_bounding or ctypes.get_errno() != errno.EPERM:
                raise OSError(ctypes.get_errno(), f"PR_CAPBSET_DROP {cap} failed")
    header = Header(LINUX_CAPABILITY_VERSION_3, 0)
    data = (Data * 2)()
    syscall_number = CAPSET_SYSCALL[platform.machine()]
    if libc.syscall(syscall_number, ctypes.byref(header), data) != 0:
        raise OSError(ctypes.get_errno(), "capset failed")
    if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "PR_SET_NO_NEW_PRIVS failed")
    if can_drop_bounding and status_field("CapBnd") != 0:
        raise RuntimeError("bounding set is not empty")
    leftover = {name: status_field(name) for name in ("CapEff", "CapPrm", "CapInh", "CapAmb")}
    if any(leftover.values()) or status_field("NoNewPrivs") != 1:
        raise RuntimeError(f"capabilities remain: {leftover}")


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print("usage: capdrop COMMAND [ARGS...]", file=sys.stderr)
        return USAGE_EXIT
    try:
        drop_capabilities(ctypes.CDLL(None, use_errno=True))
    except (OSError, RuntimeError, KeyError, ValueError) as error:
        print(f"capdrop: refusing to run, capabilities not dropped: {error!r}", file=sys.stderr)
        return UNSAFE_EXIT
    try:
        os.execvp(argv[1], argv[1:])
    except OSError as error:
        print(f"capdrop: cannot run {argv[1]}: {error.strerror}", file=sys.stderr)
        return NOT_FOUND_EXIT if isinstance(error, FileNotFoundError) else EXEC_FAILED_EXIT


if __name__ == "__main__":
    sys.exit(main(sys.argv))
