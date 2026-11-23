"""Keep a contract invocation's descendants alive only while its supervisor owns them.

Linux adopts orphaned descendants as a subreaper and reaps them after a stop. Windows puts a
waiting launcher in a job before allowing it to start Node; the job also contains detached workers.
The parent's stdin is a stop channel. The runner inherits the original stdout and stderr.
"""

import ctypes
import errno
import json
import os
import signal
import subprocess
import sys
import threading
import time
from contextlib import suppress
from typing import ClassVar


def write_result(path, result):
    temporary = path + ".tmp"
    with open(temporary, "w", encoding="utf-8") as file:
        json.dump(result, file)
    os.replace(temporary, path)


def spawn_error(error, executable):
    code = errno.errorcode.get(error.errno, "UNKNOWN")
    return {"error": {"code": code, "message": f"spawn {executable} {code}"}}


def exit_result(status):
    if status < 0:
        return {"exitCode": None, "signal": signal.Signals(-status).name}
    return {"exitCode": status, "signal": None}


def start_runner(config):
    return subprocess.Popen(
        [config["executable"], *config["args"]],
        stdin=subprocess.PIPE,
    )


def monitor_parent():
    stopped = threading.Event()

    def read_stop():
        try:
            # A byte or EOF both mean stop, including an unexpected parent exit.
            with suppress(OSError):
                os.read(sys.stdin.fileno(), 1)
        finally:
            stopped.set()

    threading.Thread(target=read_stop, daemon=True).start()
    return stopped


def wait_linux_children(runner, stopped):
    result = None
    while True:
        if stopped.is_set():
            # Only our own unreaped children are named here. A child PID cannot be reused
            # until we reap it. Killing parents adopts their surviving children, even if
            # those children created a new session or closed every inherited pipe.
            with open(f"/proc/self/task/{os.getpid()}/children", encoding="ascii") as file:
                children = file.read().split()
            for child in children:
                with suppress(ProcessLookupError):
                    os.kill(int(child), signal.SIGKILL)
        try:
            pid, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return result
        if pid == 0:
            if stopped.is_set():
                time.sleep(0.01)
            else:
                stopped.wait(0.025)
        elif pid == runner.pid:
            runner.returncode = os.waitstatus_to_exitcode(status)
            result = exit_result(runner.returncode)


def check_linux_access():
    # Prove both child enumeration and signalling before starting fixture code. Closing the pipe
    # also lets this probe exit if a sandbox refuses the kill.
    probe = subprocess.Popen(
        [sys.executable, "-I", "-c", "import sys; sys.stdin.buffer.read()"],
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        with open(f"/proc/self/task/{os.getpid()}/children", encoding="ascii") as file:
            if str(probe.pid) not in file.read().split():
                raise RuntimeError("cannot enumerate contract supervisor children in /proc")
        os.kill(probe.pid, signal.SIGKILL)
    finally:
        probe.stdin.close()
        probe.wait()


def linux(config, stopped):
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        number = ctypes.get_errno()
        raise OSError(number, os.strerror(number))
    if stopped.is_set():
        return {"exitCode": None, "signal": "SIGKILL"}
    check_linux_access()
    if stopped.is_set():
        return {"exitCode": None, "signal": "SIGKILL"}
    try:
        runner = start_runner(config)
    except OSError as error:
        return spawn_error(error, config["executable"])
    try:
        try:
            result = wait_linux_children(runner, stopped)
        except BaseException:
            stopped.set()
            wait_linux_children(runner, stopped)
            raise
    finally:
        if runner.stdin is not None:
            runner.stdin.close()
    return result or {"exitCode": None, "signal": "SIGKILL"}


def windows_job():
    from ctypes import wintypes

    class BasicLimit(ctypes.Structure):
        _fields_: ClassVar[list[tuple[str, type]]] = [
            ("process_time", ctypes.c_int64),
            ("job_time", ctypes.c_int64),
            ("flags", wintypes.DWORD),
            ("min_working_set", ctypes.c_size_t),
            ("max_working_set", ctypes.c_size_t),
            ("active_process_limit", wintypes.DWORD),
            ("affinity", ctypes.c_size_t),
            ("priority", wintypes.DWORD),
            ("scheduling", wintypes.DWORD),
        ]

    class IoCounters(ctypes.Structure):
        _fields_: ClassVar[list[tuple[str, type]]] = [
            (name, ctypes.c_uint64)
            for name in (
                "read_operations",
                "write_operations",
                "other_operations",
                "read_bytes",
                "write_bytes",
                "other_bytes",
            )
        ]

    class ExtendedLimit(ctypes.Structure):
        _fields_: ClassVar[list[tuple[str, type]]] = [
            ("basic", BasicLimit),
            ("io", IoCounters),
            ("process_memory", ctypes.c_size_t),
            ("job_memory", ctypes.c_size_t),
            ("peak_process_memory", ctypes.c_size_t),
            ("peak_job_memory", ctypes.c_size_t),
        ]

    class Accounting(ctypes.Structure):
        _fields_: ClassVar[list[tuple[str, type]]] = [
            ("user_time", ctypes.c_int64),
            ("kernel_time", ctypes.c_int64),
            ("period_user_time", ctypes.c_int64),
            ("period_kernel_time", ctypes.c_int64),
            ("page_faults", wintypes.DWORD),
            ("total_processes", wintypes.DWORD),
            ("active_processes", wintypes.DWORD),
            ("terminated_processes", wintypes.DWORD),
        ]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes = [
        wintypes.HANDLE,
        ctypes.c_int,
        ctypes.c_void_p,
        wintypes.DWORD,
    ]
    kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
    kernel.QueryInformationJobObject.argtypes = [
        wintypes.HANDLE,
        ctypes.c_int,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.c_void_p,
    ]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]

    def checked(value):
        if not value:
            raise ctypes.WinError(ctypes.get_last_error())
        return value

    job = checked(kernel.CreateJobObjectW(None, None))
    limits = ExtendedLimit()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; no breakaway allowed.
    try:
        checked(kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)))
    except BaseException:
        kernel.CloseHandle(job)
        raise
    return kernel, job, Accounting, checked


def job_processes(kernel, job, accounting_type, checked):
    accounting = accounting_type()
    checked(
        kernel.QueryInformationJobObject(
            job,
            1,
            ctypes.byref(accounting),
            ctypes.sizeof(accounting),
            None,
        )
    )
    return accounting.active_processes


def finish_job(kernel, job, accounting_type, checked):
    if job_processes(kernel, job, accounting_type, checked):
        checked(kernel.TerminateJobObject(job, 1))
        while job_processes(kernel, job, accounting_type, checked):
            time.sleep(0.01)


def windows_result(path, stopped):
    if os.path.exists(path):
        with open(path, encoding="utf-8") as file:
            return json.load(file)
    if stopped.is_set():
        return {"exitCode": None, "signal": "SIGKILL"}
    raise RuntimeError("contract supervisor's Windows launcher exited without a result")


def windows(config, stopped, config_path):
    kernel, job, accounting_type, checked = windows_job()
    guardian = None
    attached = False
    try:
        if stopped.is_set():
            return {"exitCode": None, "signal": "SIGKILL"}
        # The guardian cannot start the runner until it has joined the job.
        guardian = subprocess.Popen(
            [sys.executable, "-I", __file__, "--guardian", config_path],
            stdin=subprocess.PIPE,
        )
        try:
            checked(kernel.AssignProcessToJobObject(job, int(guardian._handle)))
            attached = True
        except BaseException:
            guardian.kill()
            guardian.wait()
            raise
        job_processes(kernel, job, accounting_type, checked)
        if not stopped.is_set():
            guardian.stdin.write(b"G")
            guardian.stdin.flush()
        while job_processes(kernel, job, accounting_type, checked):
            if stopped.wait(0.025):
                finish_job(kernel, job, accounting_type, checked)
                break
        guardian.wait()
        return windows_result(config["result"], stopped)
    finally:
        if attached:
            finish_job(kernel, job, accounting_type, checked)
            guardian.wait()
        if guardian is not None and guardian.stdin is not None:
            guardian.stdin.close()
        kernel.CloseHandle(job)


def guardian(config):
    if sys.stdin.buffer.read(1) != b"G":
        return
    try:
        runner = start_runner(config)
    except OSError as error:
        write_result(config["result"], spawn_error(error, config["executable"]))
    else:
        result = exit_result(runner.wait())
        if runner.stdin is not None:
            runner.stdin.close()
        write_result(config["result"], result)


def main():
    guardian_mode = len(sys.argv) == 3 and sys.argv[1] == "--guardian"
    config_path = sys.argv[-1]
    with open(config_path, encoding="utf-8") as file:
        config = json.load(file)
    # The driver handles terminal signals and sends stop through stdin. A caught handler is reset
    # on exec, unlike SIG_IGN, so the runner retains its ordinary signal dispositions.
    signal.signal(signal.SIGINT, lambda *_: None)
    signal.signal(signal.SIGTERM, lambda *_: None)
    if guardian_mode:
        guardian(config)
        return
    stopped = monitor_parent()
    try:
        if sys.platform == "win32":
            result = windows(config, stopped, config_path)
        else:
            result = linux(config, stopped)
    except Exception as error:
        result = {"error": {"code": "ESUPERVISOR", "message": str(error)}}
    write_result(config["result"], result)


if __name__ == "__main__":
    main()
