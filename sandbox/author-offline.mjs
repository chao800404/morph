// Run only from the platform directory, before loading any project code.
// Docker does not grant CAP_SYS_ADMIN. libseccomp installs an inherited,
// irreversible filter without that capability or a privileged container.
import { dlopen, ptr } from "bun:ffi";
const { symbols: filter } = dlopen("libseccomp.so.2", {
  seccomp_init: { args: ["u32"], returns: "ptr" },
  seccomp_rule_add_array: { args: ["ptr", "u32", "i32", "u32", "ptr"], returns: "i32" },
  seccomp_syscall_resolve_name: { args: ["ptr"], returns: "i32" },
  seccomp_load: { args: ["ptr"], returns: "i32" },
});
const ctx = filter.seccomp_init(0x7fff0000); // SCMP_ACT_ALLOW
if (!ctx) throw Error("Cannot initialize offline build");
function deny(name, comparison) {
  const nr = filter.seccomp_syscall_resolve_name(ptr(Buffer.from(name + "\0")));
  const denyEPERM = 0x00050001; // SCMP_ACT_ERRNO(EPERM)
  if (nr < 0 || filter.seccomp_rule_add_array(ctx, denyEPERM, nr,
      comparison ? 1 : 0, comparison ? ptr(comparison) : null) !== 0) {
    throw Error("Cannot enforce offline build: " + name);
  }
}
// struct scmp_arg_cmp on linux-x64: argument 0, SCMP_CMP_NE, AF_UNIX,
// datum_b. Keep local IPC for compilers. Disable alternate async networking.
deny("socket", new Uint32Array([0, 1, 1, 0, 0, 0]));
for (const name of ["io_uring_setup", "ptrace", "pidfd_getfd", "process_vm_writev"]) deny(name);
const [cwd, file, ...args] = process.argv.slice(2);
const command = file === "node" ? "/usr/local/bin/node" : file;
if (!command.startsWith("/") || filter.seccomp_load(ctx) !== 0) {
  throw Error("Cannot enter offline build");
}
// exec replaces all Bun threads. Only this filtered thread survives.
process.chdir(cwd);
process.execve(command, [command, ...args], process.env);
throw Error("Cannot execute " + command);
