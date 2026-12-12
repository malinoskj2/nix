"""Descriptor-relative, no-follow file operations for tmp-sweep.

Node has no openat/unlinkat, so every step that deletes or writes outside the
staging area runs here. Paths are opened one component at a time from "/" with
O_NOFOLLOW, identities are checked against what the planner saw, and any
surprise fails closed.
"""

import hashlib
import os
import stat
import subprocess
import sys
import tarfile

DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
CHUNK = 1 << 20


class Refused(Exception):
    pass


def open_dir_at(parent_fd, name):
    try:
        return os.open(name, DIR_FLAGS, dir_fd=parent_fd)
    except OSError as error:
        raise Refused(f"cannot open {name!r} without following links: {error.strerror}") from error


def open_abs_dir(path):
    if not os.path.isabs(path):
        raise Refused(f"not absolute: {path}")
    fd = os.open("/", DIR_FLAGS)
    for part in [p for p in path.split("/") if p]:
        if part in (".", ".."):
            os.close(fd)
            raise Refused(f"unexpected component in {path}")
        try:
            child = open_dir_at(fd, part)
        finally:
            os.close(fd)
        fd = child
    return fd


def identity(text):
    dev, ino = text.split(":")
    return int(dev), int(ino)


def check_identity(fd, expected, what):
    st = os.fstat(fd)
    if (st.st_dev, st.st_ino) != expected:
        raise Refused(f"{what} was replaced since it was planned")


def open_rel_dir(base_fd, rel):
    fd = os.dup(base_fd)
    for part in rel.split("/"):
        if part in ("", ".", ".."):
            os.close(fd)
            raise Refused(f"bad relative path {rel!r}")
        try:
            child = open_dir_at(fd, part)
        finally:
            os.close(fd)
        fd = child
    return fd


def split_parent(rel):
    head, _, name = rel.rpartition("/")
    return head, name


def hash_fd(fd):
    digest = hashlib.sha256()
    while chunk := os.read(fd, CHUNK):
        digest.update(chunk)
    return digest.hexdigest()


def remove_tree_at(parent_fd, name):
    """Remove a cache directory, refusing to enter a nested Git checkout."""
    fd = open_dir_at(parent_fd, name)
    try:
        expected = os.fstat(fd)
        with os.scandir(fd) as entries:
            children = list(entries)
        if any(e.name == ".git" for e in children):
            raise Refused(f"{name} holds a Git checkout")
        for entry in children:
            st = entry.stat(follow_symlinks=False)
            if stat.S_ISDIR(st.st_mode):
                remove_tree_at(fd, entry.name)
            else:
                os.unlink(entry.name, dir_fd=fd)
        check_identity(fd, (expected.st_dev, expected.st_ino), name)
    finally:
        os.close(fd)
    os.rmdir(name, dir_fd=parent_fd)


def cmd_rm(tmp, tmp_id, rel, target_id):
    """Remove the cache directory <tmp>/<rel> planned with identity target_id."""
    tmp_fd = open_abs_dir(tmp)
    try:
        check_identity(tmp_fd, identity(tmp_id), tmp)
        head, name = split_parent(rel)
        parent = open_rel_dir(tmp_fd, head) if head else os.dup(tmp_fd)
        try:
            st = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if not stat.S_ISDIR(st.st_mode) or (st.st_dev, st.st_ino) != identity(target_id):
                raise Refused(f"{rel} was replaced since it was planned")
            remove_tree_at(parent, name)
        finally:
            os.close(parent)
    finally:
        os.close(tmp_fd)


def cmd_hash_archive(archive):
    """Print member, type, size, sha256 and link target for each archive member."""
    with subprocess.Popen(["zstd", "-dcq", "--", archive], stdout=subprocess.PIPE) as proc:
        with tarfile.open(fileobj=proc.stdout, mode="r|") as tar:
            for member in tar:
                if member.isfile():
                    digest = hashlib.sha256()
                    stream = tar.extractfile(member)
                    while chunk := stream.read(CHUNK):
                        digest.update(chunk)
                    row = (member.name, "file", str(member.size), digest.hexdigest(), "-")
                elif member.issym():
                    row = (member.name, "link", "0", "-", member.linkname)
                elif member.isdir():
                    row = (member.name, "dir", "0", "-", "-")
                else:
                    row = (member.name, "other", "0", "-", "-")
                if any("\t" in f or "\n" in f for f in row):
                    raise Refused(f"unsupported member name {member.name!r}")
                print("\t".join(row))
        proc.stdout.close()
        if proc.wait() != 0:
            raise Refused(f"zstd exited {proc.returncode}")


def cmd_put(root, root_dev, rel_dest, *files):
    """rsync files into <root>/<rel_dest>, creating it, through a pinned directory fd."""
    fd = open_abs_dir(root)
    try:
        if os.fstat(fd).st_dev != int(root_dev):
            raise Refused(f"{root} is no longer the checked mount")
        for part in rel_dest.split("/"):
            try:
                os.mkdir(part, 0o755, dir_fd=fd)
            except FileExistsError:
                pass
            child = open_dir_at(fd, part)
            os.close(fd)
            fd = child
            if os.fstat(fd).st_dev != int(root_dev):
                raise Refused(f"{part} leaves the archive mount")
        for f in files:
            name = os.path.basename(f)
            try:
                os.stat(name, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            raise Refused(f"{name} already exists in the destination")
        files = [os.path.abspath(f) for f in files]
        # rsync 3.5 rejects a procfs fd symlink as its destination. Inherit the
        # checked directory as cwd so rsync can address it directly as ".".
        os.fchdir(fd)
        result = subprocess.run(["rsync", "-a", "--partial", "--", *files, "."], check=False)
        if result.returncode != 0:
            raise Refused(f"rsync exited {result.returncode}")
        for f in files:
            name = os.path.basename(f)
            st = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if not stat.S_ISREG(st.st_mode) or st.st_size != os.path.getsize(f):
                raise Refused(f"{name} did not arrive intact")
    finally:
        os.close(fd)


def load_manifest(path):
    archived = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            if line.startswith("#") or not line.strip():
                continue
            _original, member, kind, size, digest, link = line.rstrip("\n").split("\t")
            archived[member.rstrip("/")] = (kind, int(size), digest, link)
    return archived


def same_file(before, after):
    keys = ("st_dev", "st_ino", "st_size", "st_mtime_ns", "st_ctime_ns")
    return all(getattr(before, k) == getattr(after, k) for k in keys)


class Remover:
    def __init__(self, archived, tracked):
        self.archived = archived
        self.tracked = tracked
        self.kept = 0

    def keep(self, member, reason):
        self.kept += 1
        print(f"kept {member}: {reason}")

    def file(self, dir_fd, name, member, kind):
        entry = self.archived.get(member)
        if member in self.tracked:
            return self.keep(member, "tracked by git")
        if entry is None or entry[0] != kind:
            return self.keep(member, "not in the archive")
        if kind == "link":
            if os.readlink(name, dir_fd=dir_fd) != entry[3]:
                return self.keep(member, "link target changed")
            os.unlink(name, dir_fd=dir_fd)
            return None
        # A FIFO swapped in after the scan would block a plain open.
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=dir_fd)
        try:
            before = os.fstat(fd)
            if not stat.S_ISREG(before.st_mode):
                return self.keep(member, "no longer a regular file")
            if before.st_size != entry[1] or hash_fd(fd) != entry[2]:
                return self.keep(member, "content differs from the archive")
            after = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
            if not same_file(before, after) or not same_file(before, os.fstat(fd)):
                return self.keep(member, "changed while verifying")
            os.unlink(name, dir_fd=dir_fd)
        finally:
            os.close(fd)
        return None

    def tree(self, dir_fd, member):
        with os.scandir(dir_fd) as entries:
            children = list(entries)
        if any(e.name == ".git" for e in children):
            return self.keep(member, "holds a Git checkout")
        for entry in children:
            child = f"{member}/{entry.name}"
            st = entry.stat(follow_symlinks=False)
            if stat.S_ISDIR(st.st_mode):
                fd = open_dir_at(dir_fd, entry.name)
                try:
                    if (os.fstat(fd).st_dev, os.fstat(fd).st_ino) != (st.st_dev, st.st_ino):
                        self.keep(child, "replaced while removing")
                        continue
                    self.tree(fd, child)
                finally:
                    os.close(fd)
                try:
                    os.rmdir(entry.name, dir_fd=dir_fd)
                except OSError:
                    pass
            elif stat.S_ISLNK(st.st_mode):
                self.file(dir_fd, entry.name, child, "link")
            elif stat.S_ISREG(st.st_mode):
                self.file(dir_fd, entry.name, child, "file")
            else:
                self.keep(child, "not a regular file")
        return None


def cmd_verify_rm(tmp, tmp_id, manifest, tracked_file, *units):
    """Remove archived units, entry by entry, only where they match the archive."""
    archived = load_manifest(manifest)
    with open(tracked_file, encoding="utf-8") as f:
        tracked = {line.rstrip("\n") for line in f if line.strip()}
    remover = Remover(archived, tracked)
    tmp_fd = open_abs_dir(tmp)
    try:
        check_identity(tmp_fd, identity(tmp_id), tmp)
        for spec in units:
            name, dev, ino = spec.rsplit(":", 2)
            unit_id = f"{dev}:{ino}"
            member = f".tmp/{name}"
            try:
                st = os.stat(name, dir_fd=tmp_fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if (st.st_dev, st.st_ino) != identity(unit_id):
                remover.keep(member, "replaced since it was planned")
            elif stat.S_ISDIR(st.st_mode):
                fd = open_dir_at(tmp_fd, name)
                try:
                    check_identity(fd, identity(unit_id), member)
                    remover.tree(fd, member)
                finally:
                    os.close(fd)
                try:
                    os.rmdir(name, dir_fd=tmp_fd)
                except OSError:
                    pass
            elif stat.S_ISLNK(st.st_mode):
                remover.file(tmp_fd, name, member, "link")
            elif stat.S_ISREG(st.st_mode):
                remover.file(tmp_fd, name, member, "file")
            else:
                remover.keep(member, "not a regular file")
    finally:
        os.close(tmp_fd)
    print(f"kept-count {remover.kept}")


COMMANDS = {
    "rm": cmd_rm,
    "hash-archive": cmd_hash_archive,
    "put": cmd_put,
    "verify-rm": cmd_verify_rm,
}


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
        sys.stderr.write(f"usage: tmp-sweep-fs {{{'|'.join(COMMANDS)}}} ...\n")
        return 2
    try:
        COMMANDS[sys.argv[1]](*sys.argv[2:])
    except (Refused, OSError) as error:
        sys.stderr.write(f"tmp-sweep-fs: {error}\n")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
