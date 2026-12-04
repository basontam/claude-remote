using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace ServerSync.Core.Bootstrap;

internal static class MacDirectory
{
    private const int DirectoryFlags = 0x100000 | 0x01000000 | 0x20000000; // O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW_ANY
    private const uint RenameExclusive = 4; // RENAME_EXCL

    [DllImport("libSystem.B.dylib", SetLastError = true)]
    private static extern int open(string path, int flags);
    [DllImport("libSystem.B.dylib", SetLastError = true)]
    private static extern int mkdirat(SafeFileHandle parent, string name, uint mode);
    [DllImport("libSystem.B.dylib", SetLastError = true)]
    private static extern int renameatx_np(SafeFileHandle from, string source, SafeFileHandle to, string destination, uint flags);
    // Darwin's 64-bit struct stat (sys/stat.h). Only its device/inode pair is needed.
    [StructLayout(LayoutKind.Explicit, Size = 144)]
    private struct FileIdentity
    {
        [FieldOffset(0)] public int Device;
        [FieldOffset(8)] public ulong Inode;
    }

    [DllImport("libSystem.B.dylib", SetLastError = true)]
    private static extern int fstat(SafeFileHandle directory, out FileIdentity identity);

    internal static SafeFileHandle Open(string path)
    {
        var fd = open(path, DirectoryFlags);
        if (fd < 0) throw new IOException($"无法打开本地目录 {path}（errno {Marshal.GetLastPInvokeError()}）");
        return new SafeFileHandle((IntPtr)fd, true);
    }

    internal static bool CreateChild(SafeFileHandle parent, string name) => mkdirat(parent, name, 0x1c0) == 0; // 0700

    internal static void Publish(SafeFileHandle stage, SafeFileHandle target, string name)
    {
        if (renameatx_np(stage, name, target, name, RenameExclusive) != 0)
            throw new IOException($"无法独占发布 {name}（errno {Marshal.GetLastPInvokeError()}）");
    }

    internal static void CheckPath(SafeFileHandle directory, string expected)
    {
        using var current = Open(expected);
        if (fstat(directory, out var held) != 0 || fstat(current, out var named) != 0 ||
            held.Device != named.Device || held.Inode != named.Inode)
            throw new IOException("暂存目录已移动，停止清理。");
    }
}
