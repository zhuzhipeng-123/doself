using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

internal static class AppContainerLauncher
{
    private const int OutputLimit = 65536;
    private const int ErrorInsufficientBuffer = 122;
    private const uint WaitObject = 0;
    private const uint WaitTimeout = 258;
    private const uint ExtendedStartupInfoPresent = 0x00080000;
    private const uint CreateUnicodeEnvironment = 0x00000400;
    private const uint CreateNoWindow = 0x08000000;
    private const uint LimitActiveProcess = 0x00000008;
    private const uint LimitProcessMemory = 0x00000100;
    private const uint LimitKillOnJobClose = 0x00002000;
    private const int JobObjectExtendedLimitInformation = 9;
    private static readonly IntPtr SecurityCapabilitiesAttribute = new IntPtr(0x00020009);
    private static readonly IntPtr JobListAttribute = new IntPtr(0x0002000D);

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
    private struct ProcessInfo { internal IntPtr Process, Thread; internal uint Pid, Tid; }

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityCapabilities { internal IntPtr Sid, Capabilities; internal uint Count, Reserved; }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobBasicLimits
    {
        internal long PerProcessUserTime, PerJobUserTime;
        internal uint Flags;
        internal UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        internal uint ActiveProcesses;
        internal UIntPtr Affinity;
        internal uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobIoCounts
    {
        internal ulong Reads, Writes, Other, BytesRead, BytesWritten, BytesOther;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobLimits
    {
        internal JobBasicLimits Basic;
        internal JobIoCounts Io;
        internal UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInformation
    {
        internal uint Attributes;
        internal System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        internal uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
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
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int informationClass, ref JobLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value,
        IntPtr bytes, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessW(string executable, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd,
        ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr handle, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation information);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private sealed class Result
    {
        internal uint ExitCode;
        internal bool TimedOut;
        internal byte[] Output;
    }

    private static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        try
        {
            uint timeout;
            if (args.Length != 2 || !UInt32.TryParse(args[1], NumberStyles.None, CultureInfo.InvariantCulture, out timeout)
                || timeout < 100 || timeout > 30000) throw new ArgumentException("Invalid sandbox request");
            string bundle = Path.GetFullPath(args[0]);
            CheckOrdinaryPath(bundle, true);
            CheckOrdinaryPath(Path.Combine(bundle, "node.exe"), false);
            CheckOrdinaryPath(Path.Combine(bundle, "worker.mjs"), false);
            CheckOrdinaryPath(Path.Combine(bundle, "input.json"), false);
            CheckOrdinaryPath(Path.Combine(bundle, "candidate.mjs"), false);
            Result result = RunIsolated(bundle, timeout);
            Console.WriteLine("DOSELF-SANDBOX-1 {0} {1} {2}", result.ExitCode,
                result.TimedOut ? "timeout" : "exited", Convert.ToBase64String(result.Output));
            return 0;
        }
        catch (Exception failure)
        {
            // Report only the Windows error code. Paths and candidate output are never diagnostics.
            Console.Error.WriteLine("DOSELF-SANDBOX-ERROR 0x{0:X8}", Marshal.GetHRForException(failure));
            return 2;
        }
    }

    private static Result RunIsolated(string bundle, uint timeout)
    {
        string profile = "DoSelf.Sandbox." + Guid.NewGuid().ToString("N");
        IntPtr sid;
        HResult(CreateAppContainerProfile(profile, profile, "DoSelf isolated candidate", IntPtr.Zero, 0, out sid));
        Result result;
        try
        {
            SecurityIdentifier identity = new SecurityIdentifier(sid);
            GrantReadAccess(bundle, identity);
            string workspace = GetWorkspace(identity);
            result = Launch(bundle, workspace, sid, timeout);
        }
        finally
        {
            FreeSid(sid);
            HResult(DeleteAppContainerProfile(profile));
        }
        return result;
    }

    private static void GrantReadAccess(string bundle, SecurityIdentifier identity)
    {
        SecurityIdentifier owner;
        using (WindowsIdentity processIdentity = WindowsIdentity.GetCurrent()) owner = processIdentity.User;
        var system = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
        var ownerRights = new SecurityIdentifier("S-1-3-4");
        var inherit = InheritanceFlags.ObjectInherit | InheritanceFlags.ContainerInherit;
        var acl = new DirectorySecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new FileSystemAccessRule(owner, FileSystemRights.FullControl, inherit, PropagationFlags.None, AccessControlType.Allow));
        acl.AddAccessRule(new FileSystemAccessRule(system, FileSystemRights.FullControl, inherit, PropagationFlags.None, AccessControlType.Allow));
        acl.AddAccessRule(new FileSystemAccessRule(ownerRights, FileSystemRights.ReadAndExecute, inherit, PropagationFlags.None, AccessControlType.Allow));
        acl.AddAccessRule(new FileSystemAccessRule(identity, FileSystemRights.ReadAndExecute,
            inherit, PropagationFlags.None, AccessControlType.Allow));
        foreach (string file in Directory.GetFiles(bundle))
        {
            CheckOrdinaryPath(file, false);
            var fileAcl = new FileSecurity();
            fileAcl.SetAccessRuleProtection(true, false);
            fileAcl.AddAccessRule(new FileSystemAccessRule(owner, FileSystemRights.FullControl, AccessControlType.Allow));
            fileAcl.AddAccessRule(new FileSystemAccessRule(system, FileSystemRights.FullControl, AccessControlType.Allow));
            fileAcl.AddAccessRule(new FileSystemAccessRule(ownerRights, FileSystemRights.ReadAndExecute, AccessControlType.Allow));
            fileAcl.AddAccessRule(new FileSystemAccessRule(identity, FileSystemRights.ReadAndExecute, AccessControlType.Allow));
            File.SetAccessControl(file, fileAcl);
        }
        Directory.SetAccessControl(bundle, acl);
    }

    private static string GetWorkspace(SecurityIdentifier identity)
    {
        IntPtr pointer;
        HResult(GetAppContainerFolderPath(identity.Value, out pointer));
        try
        {
            string work = Marshal.PtrToStringUni(pointer);
            CheckOrdinaryPath(work, true);
            return work;
        }
        finally { Marshal.FreeCoTaskMem(pointer); }
    }

    private static Result Launch(string bundle, string workspace, IntPtr sid, uint timeout)
    {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        IntPtr attributes = IntPtr.Zero, capabilities = IntPtr.Zero, jobList = IntPtr.Zero, environment = IntPtr.Zero;
        bool initialized = false;
        try
        {
            var limits = new JobLimits
            {
                Basic = new JobBasicLimits { Flags = LimitKillOnJobClose | LimitActiveProcess | LimitProcessMemory, ActiveProcesses = 1 },
                ProcessMemory = new UIntPtr(512 * 1024 * 1024u)
            };
            Win32(SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, (uint)Marshal.SizeOf(typeof(JobLimits))));

            IntPtr bytes = IntPtr.Zero;
            if (InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref bytes) || Marshal.GetLastWin32Error() != ErrorInsufficientBuffer
                || bytes == IntPtr.Zero) throw new Win32Exception();
            attributes = Marshal.AllocHGlobal(bytes);
            Win32(InitializeProcThreadAttributeList(attributes, 2, 0, ref bytes));
            initialized = true;
            int capabilitySize = Marshal.SizeOf(typeof(SecurityCapabilities));
            capabilities = Marshal.AllocHGlobal(capabilitySize);
            Marshal.StructureToPtr(new SecurityCapabilities { Sid = sid }, capabilities, false);
            SetAttribute(attributes, SecurityCapabilitiesAttribute, capabilities, capabilitySize);
            jobList = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobList, job);
            SetAttribute(attributes, JobListAttribute, jobList, IntPtr.Size);

            string executable = Path.Combine(bundle, "node.exe");
            string worker = Path.Combine(bundle, "worker.mjs");
            string input = Path.Combine(bundle, "input.json");
            string output = Path.Combine(workspace, "output.json");
            environment = BuildEnvironment(workspace);
            var startup = new StartupInfoEx { Attributes = attributes };
            startup.Standard.Size = Marshal.SizeOf(typeof(StartupInfoEx));
            // The validated bundle is readable, while unrestricted path resolution may stat a protected volume root.
            var command = new StringBuilder(Quote(executable) + " --preserve-symlinks --preserve-symlinks-main " +
                Quote(worker) + " " + Quote(input) + " " + Quote(output));
            ProcessInfo process;
            Win32(CreateProcessW(executable, command, IntPtr.Zero, IntPtr.Zero, false,
                ExtendedStartupInfoPresent | CreateUnicodeEnvironment | CreateNoWindow, environment, workspace, ref startup, out process));
            try
            {
                uint status = WaitForSingleObject(process.Process, timeout);
                if (status == WaitTimeout)
                {
                    Win32(TerminateJobObject(job, 124));
                    if (WaitForSingleObject(process.Process, 3000) != WaitObject) throw new Win32Exception();
                    return new Result { ExitCode = 124, TimedOut = true, Output = new byte[0] };
                }
                if (status != WaitObject) throw new Win32Exception();
                uint exitCode;
                Win32(GetExitCodeProcess(process.Process, out exitCode));
                byte[] value = exitCode == 0 ? ReadOutput(output) : new byte[0];
                return new Result { ExitCode = exitCode, Output = value };
            }
            finally
            {
                CloseHandle(process.Thread);
                CloseHandle(process.Process);
            }
        }
        finally
        {
            CloseHandle(job);
            if (initialized) DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(environment);
            Marshal.FreeHGlobal(jobList);
            Marshal.FreeHGlobal(capabilities);
            Marshal.FreeHGlobal(attributes);
        }
    }

    private static void SetAttribute(IntPtr attributes, IntPtr kind, IntPtr value, int length)
    {
        Win32(UpdateProcThreadAttribute(attributes, 0, kind, value, new IntPtr(length), IntPtr.Zero, IntPtr.Zero));
    }

    private static IntPtr BuildEnvironment(string workspace)
    {
        string systemRoot = Environment.GetEnvironmentVariable("SystemRoot");
        if (String.IsNullOrWhiteSpace(systemRoot)) throw new InvalidOperationException("SystemRoot unavailable");
        string temp = Path.Combine(workspace, "Temp");
        Directory.CreateDirectory(temp);
        var values = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            { "APPDATA", workspace }, { "LOCALAPPDATA", workspace }, { "PATH", Path.Combine(systemRoot, "System32") },
            { "SystemRoot", systemRoot }, { "TEMP", temp }, { "TMP", temp }, { "USERPROFILE", workspace }
        };
        var block = new StringBuilder();
        foreach (var pair in values) block.Append(pair.Key).Append('=').Append(pair.Value).Append('\0');
        return Marshal.StringToHGlobalUni(block.Append('\0').ToString());
    }

    private static byte[] ReadOutput(string output)
    {
        CheckOrdinaryPath(output, false);
        using (var stream = new FileStream(output, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            FileInformation information;
            Win32(GetFileInformationByHandle(stream.SafeFileHandle, out information));
            if (information.Links != 1) throw new IOException("Linked sandbox output rejected");
            if (stream.Length < 1 || stream.Length > OutputLimit) throw new IOException("Sandbox output size rejected");
            var data = new byte[(int)stream.Length];
            int offset = 0;
            while (offset < data.Length)
            {
                int count = stream.Read(data, offset, data.Length - offset);
                if (count == 0) throw new EndOfStreamException();
                offset += count;
            }
            return data;
        }
    }

    private static void CheckOrdinaryPath(string path, bool directory)
    {
        if (!Path.IsPathRooted(path) || path.StartsWith("\\\\", StringComparison.Ordinal)) throw new IOException("Expected a local path");
        var attributes = File.GetAttributes(path);
        if (((attributes & FileAttributes.Directory) != 0) != directory || (attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Unexpected Windows path type");
        for (string parent = Path.GetDirectoryName(path); !String.IsNullOrEmpty(parent); parent = Path.GetDirectoryName(parent))
        {
            if ((File.GetAttributes(parent) & FileAttributes.ReparsePoint) != 0) throw new IOException("Reparse path rejected");
        }
    }

    private static string Quote(string path)
    {
        if (path.Contains("\"") || path.IndexOf('\0') >= 0) throw new ArgumentException("Unexpected path quoting");
        return "\"" + path + "\"";
    }

    private static void Win32(bool ok) { if (!ok) throw new Win32Exception(); }
    private static void HResult(int code) { if (code < 0) Marshal.ThrowExceptionForHR(code); }
}
