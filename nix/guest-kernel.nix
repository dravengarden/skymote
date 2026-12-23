# Linux for the inside of a sandbox: only what Firecracker offers and programs need. No modules, no network devices.
{ stdenv, linux, flex, bison, bc, perl, elfutils, openssl, writeText }:
let
  yes = [
    "64BIT" "SMP" "PRINTK" "BUG" "FUTEX" "EPOLL" "SIGNALFD" "TIMERFD" "EVENTFD" "SHMEM" "AIO" "IO_URING" "ADVISE_SYSCALLS" "MEMBARRIER" "RSEQ"
    "MULTIUSER" "SYSFS_SYSCALL" "FHANDLE" "POSIX_TIMERS" "POSIX_MQUEUE" "SYSVIPC" "BINFMT_ELF" "BINFMT_SCRIPT" "ELF_CORE" "COREDUMP" "PROC_FS" "PROC_SYSCTL" "SYSFS" "TMPFS" "TMPFS_XATTR"
    "DEVTMPFS" "DEVTMPFS_MOUNT" "TTY" "UNIX98_PTYS" "FILE_LOCKING" "INOTIFY_USER" "FANOTIFY" "NO_HZ_IDLE" "HIGH_RES_TIMERS" "PREEMPT_VOLUNTARY"
    "CGROUPS" "MEMCG" "CGROUP_PIDS" "CGROUP_SCHED" "NAMESPACES" "UTS_NS" "PID_NS" "IPC_NS" "NET_NS"
    "HYPERVISOR_GUEST" "PARAVIRT" "KVM_GUEST" "X86_LOCAL_APIC" "X86_IO_APIC" "X86_X2APIC" "X86_TSC" "ACPI" "PCI" "SERIO" "SERIO_I8042" "HW_RANDOM"
    "BLOCK" "BLK_DEV" "VIRTIO_MENU" "VIRTIO" "VIRTIO_MMIO" "VIRTIO_BLK" "NET" "INET" "IPV6" "UNIX" "PACKET" "VSOCKETS" "VIRTIO_VSOCKETS"
    "EXT4_FS" "EXT4_FS_POSIX_ACL" "MISC_FILESYSTEMS" "EROFS_FS" "EROFS_FS_ZIP" "TRANSPARENT_HUGEPAGE" "SECCOMP" "SECCOMP_FILTER" "CPU_MITIGATIONS"
    "STRICT_KERNEL_RWX" "RANDOMIZE_BASE" "RELOCATABLE" "STACKPROTECTOR" "STACKPROTECTOR_STRONG" "VMAP_STACK" "HARDENED_USERCOPY" "FORTIFY_SOURCE" "EXPERT" "MMU" "MITIGATION_RETPOLINE"
  ];
  config = writeText "guest-config" (builtins.concatStringsSep "\n" (map (o: "CONFIG_${o}=y") yes) + "\nCONFIG_NR_CPUS=16\nCONFIG_DEFAULT_HOSTNAME=\"sandbox\"\n");
in stdenv.mkDerivation {
  pname = "skymote-guest-kernel";
  inherit (linux) version src;
  nativeBuildInputs = [ flex bison bc perl elfutils openssl ];
  buildInputs = [ elfutils openssl ];
  enableParallelBuilding = true;
  hardeningDisable = [ "all" ];
  postPatch = "patchShebangs scripts";
  configurePhase = ''
    make ARCH=x86_64 KCONFIG_ALLCONFIG=${config} allnoconfig
    for o in ${toString yes}; do grep -q "^CONFIG_$o=y" .config || echo "not set: $o"; done
    for o in MEMCG CGROUP_PIDS VIRTIO_MMIO VIRTIO_BLK VIRTIO_VSOCKETS EXT4_FS EROFS_FS SECCOMP_FILTER ACPI KVM_GUEST; do grep -q "^CONFIG_$o=y" .config || { echo "missing $o"; exit 1; }; done
  '';
  buildPhase = "make ARCH=x86_64 -j$NIX_BUILD_CORES vmlinux";
  installPhase = "install -D -m644 vmlinux $out/vmlinux; install -m644 .config $out/config; $STRIP -g $out/vmlinux";
}
