"""Test harness: reproduces a live Vercel Sandbox's process in a local container.

Run as root with every capability added (`docker run --user root --cap-add ALL`).
Switches to uid 1000 and keeps the full capability set as ambient capabilities,
so the exec'd command is uid 1000 with CapEff full, as in a live sandbox.
"""

import ctypes
import os
import platform
import sys

PR_SET_KEEPCAPS = 8
PR_CAP_AMBIENT = 47
PR_CAP_AMBIENT_RAISE = 2
LINUX_CAPABILITY_VERSION_3 = 0x20080522
CAPSET_SYSCALL = {"x86_64": 126, "aarch64": 91}
JOB_UID = 1000
JOB_HOME = "/home/vercel-sandbox"


class Header(ctypes.Structure):
    _fields_ = [("version", ctypes.c_uint32), ("pid", ctypes.c_int)]


class Data(ctypes.Structure):
    _fields_ = [
        ("effective", ctypes.c_uint32),
        ("permitted", ctypes.c_uint32),
        ("inheritable", ctypes.c_uint32),
    ]


def check(result: int, what: str) -> None:
    if result != 0:
        raise OSError(ctypes.get_errno(), what)


def main(argv: list[str]) -> None:
    libc = ctypes.CDLL(None, use_errno=True)
    with open("/proc/sys/kernel/cap_last_cap", encoding="ascii") as handle:
        last_cap = int(handle.read())
    check(libc.prctl(PR_SET_KEEPCAPS, 1, 0, 0, 0), "PR_SET_KEEPCAPS")
    os.setgroups([])
    os.setresgid(JOB_UID, JOB_UID, JOB_UID)
    os.setresuid(JOB_UID, JOB_UID, JOB_UID)
    header = Header(LINUX_CAPABILITY_VERSION_3, 0)
    data = (Data * 2)(Data(0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF), Data(0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF))
    check(libc.syscall(CAPSET_SYSCALL[platform.machine()], ctypes.byref(header), data), "capset")
    for cap in range(last_cap + 1):
        check(libc.prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, cap, 0, 0), f"ambient raise {cap}")
    os.environ["HOME"] = JOB_HOME
    os.execvp(argv[1], argv[1:])


if __name__ == "__main__":
    main(sys.argv)
