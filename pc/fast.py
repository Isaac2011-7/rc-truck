"""Makes Windows keep good time for the driving program."""
import ctypes, os, sys

WIN = os.name == "nt"


class _Throttle(ctypes.Structure):
    _fields_ = [("version", ctypes.c_uint32), ("control", ctypes.c_uint32), ("state", ctypes.c_uint32)]


def boost_process():
    """Short timers (1 ms instead of 15), also when the browser covers this window."""
    sys.setswitchinterval(0.001)
    if not WIN:
        return
    try:
        ctypes.WinDLL("winmm").timeBeginPeriod(1)
        k = ctypes.WinDLL("kernel32")
        k.GetCurrentProcess.restype = ctypes.c_void_p
        me = ctypes.c_void_p(k.GetCurrentProcess())
        # Windows 11 slows the timers of covered or minimized programs. Turn that off (1 = speed, 4 = timers).
        t = _Throttle(1, 1 | 4, 0)
        k.SetProcessInformation(me, 4, ctypes.byref(t), ctypes.sizeof(t))
        k.SetPriorityClass(me, 0x8000)          # a little above normal
    except (OSError, AttributeError):
        pass


def boost_thread():
    if not WIN:
        return
    try:
        k = ctypes.WinDLL("kernel32")
        k.GetCurrentThread.restype = ctypes.c_void_p
        k.SetThreadPriority(ctypes.c_void_p(k.GetCurrentThread()), 2)
    except (OSError, AttributeError):
        pass
