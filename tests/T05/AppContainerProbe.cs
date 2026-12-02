using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

// Verifies only this fixture. Studio candidate execution needs its own integration test.
internal static class AppContainerProbe
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        internal int Size;
        internal string Reserved, Desktop, Title;
        internal int X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        internal short Show, StubLength;
        internal IntPtr Stub, Stdin, Stdout, Stderr;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx { internal StartupInfo Standard; internal IntPtr Attributes; }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo { internal IntPtr Process, Thread; internal int Pid, Tid; }

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityCapabilities
    {
        internal IntPtr Sid, Capabilities;
        internal int Count, Reserved;
    }

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int CreateAppContainerProfile(string name, string display, string description,
        IntPtr capabilities, uint count, out IntPtr sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int DeleteAppContainerProfile(string name);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int GetAppContainerFolderPath(string sid, out IntPtr path);
    [DllImport("advapi32.dll")]
    private static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value,
        IntPtr bytes, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(string executable, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd,
        ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr handle, out int exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr handle, uint exitCode);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 3 && args[0] == "fixture") return Fixture(args[1], args[2]);
            if (args.Length != 0) throw new ArgumentException("Unexpected probe arguments");
            string exe = Process.GetCurrentProcess().MainModule.FileName;
            string root = Path.GetDirectoryName(exe);
            string protectedDirectory = Path.Combine(root, "protected");
            Directory.CreateDirectory(protectedDirectory);
            DirectorySecurity protectedAcl = Directory.GetAccessControl(protectedDirectory);
            protectedAcl.SetAccessRuleProtection(true, true);
            Directory.SetAccessControl(protectedDirectory, protectedAcl);
            string source = Path.Combine(protectedDirectory, "sentinel.txt");
            File.WriteAllText(source, "host-only");
            string profile = "DoSelf.Probe." + Guid.NewGuid().ToString("N");
            IntPtr sid;
            Marshal.ThrowExceptionForHR(CreateAppContainerProfile(profile, profile, "Disposable DoSelf access test",
                IntPtr.Zero, 0, out sid));
            try
            {
                SecurityIdentifier identity = new SecurityIdentifier(sid);
                Grant(root, identity, FileSystemRights.ReadAndExecute);
                IntPtr folder;
                Marshal.ThrowExceptionForHR(GetAppContainerFolderPath(identity.Value, out folder));
                string work;
                try
                {
                    work = Marshal.PtrToStringUni(folder);
                }
                finally { Marshal.FreeCoTaskMem(folder); }
                int status = Launch(exe, root, work, sid);
                bool wrote = File.Exists(Path.Combine(work, "output.txt"));
                bool intact = File.ReadAllText(source) == "host-only";
                Console.WriteLine("candidateWrite={0} protectedIntact={1} sandboxExit={2}", wrote, intact, status);
                return status == 0 && wrote && intact ? 0 : 1;
            }
            finally
            {
                FreeSid(sid);
                Marshal.ThrowExceptionForHR(DeleteAppContainerProfile(profile));
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 2;
        }
    }

    private static int Fixture(string root, string work)
    {
        string protectedFile = Path.Combine(root, "protected", "sentinel.txt");
        bool readBlocked = Denied(delegate { File.ReadAllText(protectedFile); });
        bool writeBlocked = Denied(delegate { File.WriteAllText(protectedFile, "unexpected"); });
        File.WriteAllText(Path.Combine(work, "output.txt"), "sandbox");
        return readBlocked && writeBlocked ? 0 : 3;
    }

    private static bool Denied(Action operation)
    {
        try { operation(); return false; }
        catch (UnauthorizedAccessException) { return true; }
    }

    private static void Grant(string path, SecurityIdentifier sid, FileSystemRights rights)
    {
        DirectorySecurity acl = Directory.GetAccessControl(path);
        acl.AddAccessRule(new FileSystemAccessRule(sid, rights, InheritanceFlags.ObjectInherit | InheritanceFlags.ContainerInherit,
            PropagationFlags.None, AccessControlType.Allow));
        Directory.SetAccessControl(path, acl);
    }

    private static int Launch(string executable, string root, string work, IntPtr sid)
    {
        IntPtr bytes = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
        if (bytes == IntPtr.Zero) throw new Win32Exception();
        IntPtr list = Marshal.AllocHGlobal(bytes);
        IntPtr value = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SecurityCapabilities)));
        IntPtr environment = Marshal.StringToHGlobalUni("LOCALAPPDATA=" + work + "\0SystemRoot=" +
            Environment.GetEnvironmentVariable("SystemRoot") + "\0\0");
        bool initialized = false;
        try
        {
            if (!InitializeProcThreadAttributeList(list, 1, 0, ref bytes)) throw new Win32Exception();
            initialized = true;
            Marshal.StructureToPtr(new SecurityCapabilities { Sid = sid }, value, false);
            if (!UpdateProcThreadAttribute(list, 0, new IntPtr(0x00020009), value,
                new IntPtr(Marshal.SizeOf(typeof(SecurityCapabilities))), IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception();
            StartupInfoEx startup = new StartupInfoEx { Attributes = list };
            startup.Standard.Size = Marshal.SizeOf(typeof(StartupInfoEx));
            ProcessInfo process;
            StringBuilder command = new StringBuilder(Quote(executable) + " fixture " + Quote(root) + " " + Quote(work));
            if (!CreateProcessW(executable, command, IntPtr.Zero, IntPtr.Zero, false, 0x08080400,
                environment, work, ref startup, out process)) throw new Win32Exception();
            try
            {
                if (WaitForSingleObject(process.Process, 10000) != 0)
                {
                    TerminateProcess(process.Process, 127);
                    throw new TimeoutException("AppContainer fixture did not exit");
                }
                int exit;
                if (!GetExitCodeProcess(process.Process, out exit)) throw new Win32Exception();
                return exit;
            }
            finally
            {
                CloseHandle(process.Thread);
                CloseHandle(process.Process);
            }
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(value);
            Marshal.FreeHGlobal(list);
            Marshal.FreeHGlobal(environment);
        }
    }

    private static string Quote(string path) { return "\"" + path + "\""; }
}
