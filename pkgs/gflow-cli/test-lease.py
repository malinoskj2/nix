import os
import socket
import tempfile
import unittest
from pathlib import Path

from gflow_cli.errors import ProfileLockedError
from gflow_cli.profile_lease import ProfileLease

NAMES = ("SingletonLock", "SingletonCookie", "SingletonSocket")


class Lease(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.profile = Path(temporary.name).resolve() / "profile_default"
        self.profile.mkdir()

    def lock(self, host):
        for name, target in zip(NAMES, (f"{host}-4242", "1", "/tmp/gone/SingletonSocket")):
            (self.profile / name).symlink_to(target)

    def left(self):
        return sorted(os.listdir(self.profile))

    def test_removes_the_lock_of_a_chrome_on_another_host(self):
        self.lock("other-host")
        with ProfileLease(self.profile):
            self.assertEqual(self.left(), [])

    def test_keeps_the_lock_of_a_chrome_on_this_host(self):
        self.lock(socket.gethostname())
        with ProfileLease(self.profile):
            self.assertEqual(self.left(), sorted(NAMES))

    def test_keeps_the_lock_while_another_process_holds_the_lease(self):
        ready, done = os.pipe(), os.pipe()
        child = os.fork()
        if child == 0:
            with ProfileLease(self.profile):
                os.write(ready[1], b"1")
                os.read(done[0], 1)
            os._exit(0)
        os.read(ready[0], 1)
        self.lock("other-host")
        with self.assertRaises(ProfileLockedError):
            ProfileLease(self.profile).acquire()
        self.assertEqual(self.left(), sorted(NAMES))
        os.write(done[1], b"1")
        os.waitpid(child, 0)


unittest.main()
