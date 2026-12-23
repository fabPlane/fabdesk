import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

// Apply before evaluating caller code. Failure to install any required rule aborts execution.
export const restrictions = `
import resource, ctypes as ct, errno
resource.setrlimit(resource.RLIMIT_AS, (2**31, 2**31))
resource.setrlimit(resource.RLIMIT_FSIZE, (131072, 131072))
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
lib = ct.CDLL("libseccomp.so.2")
lib.seccomp_init.restype = ct.c_void_p
ctx = ct.c_void_p(lib.seccomp_init(0x7fff0000))  # SCMP_ACT_ALLOW
if not ctx:
    raise RuntimeError("Cannot initialize seccomp")
for name in b"socket socketpair clone clone3 fork vfork execve execveat unshare setns mount ptrace io_uring_setup".split():
    nr = lib.seccomp_syscall_resolve_name(name)
    if nr == -1 or lib.seccomp_rule_add(ctx, 0x50000 | errno.EPERM, nr, 0):
        raise RuntimeError("Cannot restrict " + name.decode())
if lib.seccomp_load(ctx):
    raise RuntimeError("Cannot load seccomp")
lib.seccomp_release(ctx)
`;

export function sandboxArgs(home: string, python: string) {
  const args = ["/usr/bin/bwrap", "--unshare-user", "--unshare-all", "--disable-userns",
    "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--dev", "/dev",
    "--ro-bind", "/usr", "/usr", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--size", "67108864", "--tmpfs", "/tmp"];
  const managed = join(home, "engineering-python");
  if (python.startsWith(managed + "/")) args.push("--ro-bind", managed, managed);
  return args;
}

export function canSandbox(home: string, python: string | null) {
  if (!python || process.platform !== "linux" || !existsSync("/usr/bin/bwrap")) return false;
  return spawnSync("/usr/bin/bwrap", [...sandboxArgs(home, python).slice(1), "--chdir", "/tmp",
    python, "-I", "-B", "-c", restrictions], {
    timeout: 3000, env: { PATH: "/usr/bin", HOME: "/tmp" },
  }).status === 0;
}
