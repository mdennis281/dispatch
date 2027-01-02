/**
 * The Windows process table through `NtQuerySystemInformation`, as C# compiled
 * once by the persistent PowerShell in `proc-table-reader.ts`.
 *
 * WHY NOT CIM. `Win32_Process` took ~1,400 ms for ~970 processes and cannot
 * report two things ownership and the Resources page need: private memory
 * (its working set counts every shared page once per process, about twice the
 * truth over a tree of node and claude processes) and the environment, where
 * the owner tags live (`owner-tags.ts`). This reads all of it in well under
 * 100 ms. Windows PowerShell compiles C# itself, so there is no native module
 * to build or ship.
 *
 * THE OFFSETS are those of the 64-bit structures, which is why a 32-bit worker
 * refuses. `SYSTEM_PROCESS_INFORMATION`: next entry 0, private working set 8,
 * create/user/kernel time 32/40/48, image name 56 (length) and 64 (pointer),
 * pid 80, parent pid 88, working set 144. PEB+0x20 is ProcessParameters, whose
 * CommandLine is at +0x70, Environment at +0x80, EnvironmentSize at +0x3F0.
 *
 * WINDOWS. A process has one when Windows shows it: visible, not cloaked, and
 * bigger than the tiny ones background programs keep to receive messages. Cloak
 * bit 2 does not count as hidden: the shell sets it on every window of a virtual
 * desktop you are not looking at, and a kill must not take an editor parked there.
 * Headless Chrome creates windows and never shows them, so it has none.
 *
 * WHAT IT CANNOT READ. Elevated and system processes refuse to open (about 200
 * of 970). They still get a row; they just have no command line and no tag.
 *
 * IT CHECKS ITSELF. Antivirus can let the table through and block the memory
 * reads, which would quietly lose every command line and tag. The server that
 * started the worker runs as the same user, so if even THAT cannot be read the
 * whole read throws, and the worker goes back to CIM.
 *
 * ENVIRONMENT BLOCKS HOLD SECRETS. The scan compares bytes in place and makes a
 * string only for a `DISPATCH_OWNER_*` name; the buffer is zeroed afterwards.
 */
import { OWNER_CHAT_ENV, OWNER_INSTANCE_ENV, OWNER_ORIGIN_ENV } from "./owner-tags.js";

/**
 * C# 5, the newest the compiler inside Windows PowerShell 5.1 accepts. No `//`
 * comments: it is flattened to one line, because a PowerShell reading commands
 * from stdin takes them a line at a time.
 *
 * Output is the CSV `parseProcCsv` already reads, one process per line.
 */
const SOURCE = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class DispatchProcTable {
  [DllImport("ntdll.dll")]
  static extern int NtQuerySystemInformation(int cls, IntPtr buf, int len, out int need);
  [DllImport("ntdll.dll")]
  static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr[] info, int len, out int need);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")]
  static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr read);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr h);

  delegate bool OnWindow(IntPtr w, IntPtr arg);
  [StructLayout(LayoutKind.Sequential)]
  struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")]
  static extern bool EnumWindows(OnWindow each, IntPtr arg);
  [DllImport("user32.dll")]
  static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32.dll")]
  static extern bool GetWindowRect(IntPtr w, out Rect r);
  [DllImport("user32.dll")]
  static extern int GetWindowThreadProcessId(IntPtr w, out int pid);
  [DllImport("dwmapi.dll")]
  static extern int DwmGetWindowAttribute(IntPtr w, int attribute, out int value, int size);

  const long Epoch = 116444736000000000L;
  const long SettledTicks = 100000000L;
  const string Prefix = "DISPATCH_OWNER_";

  class Info { public long Born; public bool Opened; public string Cmd, Chat, Instance, Origin; }

  static Dictionary<int, Info> cache = new Dictionary<int, Info>();
  static byte[] buf = new byte[65536];
  static int tableSize = 4 << 20;

  static bool Load(IntPtr h, long addr, int size) {
    if (addr == 0 || size <= 0 || size > (8 << 20)) return false;
    if (buf.Length < size) buf = new byte[size];
    IntPtr got;
    return ReadProcessMemory(h, new IntPtr(addr), buf, new IntPtr(size), out got) && got.ToInt64() == size;
  }

  static void Describe(int pid, Info info) {
    IntPtr h = OpenProcess(0x0410, false, pid);
    if (h == IntPtr.Zero) return;
    info.Opened = true;
    try {
      IntPtr[] basic = new IntPtr[6];
      int need;
      if (NtQueryInformationProcess(h, 0, basic, 48, out need) != 0) return;
      if (!Load(h, basic[1].ToInt64() + 0x20, 8)) return;
      if (!Load(h, BitConverter.ToInt64(buf, 0), 0x3F8)) return;
      int cmdLen = BitConverter.ToUInt16(buf, 0x70);
      long cmd = BitConverter.ToInt64(buf, 0x78);
      long env = BitConverter.ToInt64(buf, 0x80);
      long envLen = BitConverter.ToInt64(buf, 0x3F0);
      if (Load(h, cmd, cmdLen)) info.Cmd = Encoding.Unicode.GetString(buf, 0, cmdLen);
      if (envLen > 0 && envLen <= (8 << 20) && Load(h, env, (int)envLen)) {
        try { Tags((int)envLen, info); } finally { Array.Clear(buf, 0, (int)envLen); }
      }
    } finally { CloseHandle(h); }
  }

  static void Tags(int len, Info info) {
    int at = 0;
    while (at + 1 < len) {
      int end = at;
      while (end + 1 < len && (buf[end] != 0 || buf[end + 1] != 0)) end += 2;
      if (end == at) return;
      bool ours = end - at > Prefix.Length * 2;
      for (int i = 0; ours && i < Prefix.Length; i++)
        ours = buf[at + i * 2] == (byte)Prefix[i] && buf[at + i * 2 + 1] == 0;
      if (ours) {
        string pair = Encoding.Unicode.GetString(buf, at, end - at);
        int eq = pair.IndexOf('=');
        string name = eq < 0 ? "" : pair.Substring(0, eq);
        if (name == "${OWNER_CHAT_ENV}") info.Chat = pair.Substring(eq + 1);
        else if (name == "${OWNER_INSTANCE_ENV}") info.Instance = pair.Substring(eq + 1);
        else if (name == "${OWNER_ORIGIN_ENV}") info.Origin = pair.Substring(eq + 1);
      }
      at = end + 2;
    }
  }

  static void Cell(StringBuilder sb, string value) {
    sb.Append(',');
    if (string.IsNullOrEmpty(value)) return;
    sb.Append('"');
    foreach (char c in value) {
      if (c == '"') sb.Append("\\"\\"");
      else if (c == '\\r' || c == '\\n' || c == '\\0') sb.Append(' ');
      else sb.Append(c);
    }
    sb.Append('"');
  }

  static HashSet<int> Windowed() {
    HashSet<int> found = new HashSet<int>();
    EnumWindows(delegate(IntPtr w, IntPtr arg) {
      if (!IsWindowVisible(w)) return true;
      int cloaked = 0;
      DwmGetWindowAttribute(w, 14, out cloaked, 4);
      Rect r;
      if ((cloaked & ~2) != 0 || !GetWindowRect(w, out r)) return true;
      if (r.Right - r.Left <= 16 || r.Bottom - r.Top <= 16) return true;
      int pid;
      GetWindowThreadProcessId(w, out pid);
      found.Add(pid);
      return true;
    }, IntPtr.Zero);
    return found;
  }

  static IntPtr Table() {
    for (int tries = 0; tries < 8; tries++) {
      IntPtr p = Marshal.AllocHGlobal(tableSize);
      int need;
      int status = NtQuerySystemInformation(5, p, tableSize, out need);
      if (status == 0) return p;
      Marshal.FreeHGlobal(p);
      if (status != unchecked((int)0xC0000004)) throw new Exception("NtQuerySystemInformation 0x" + status.ToString("X8"));
      tableSize = Math.Max(tableSize * 2, need + (1 << 20));
    }
    throw new Exception("process table kept growing");
  }

  public static string Read(int serverPid) {
    if (IntPtr.Size != 8) throw new Exception("not a 64-bit PowerShell");
    IntPtr table = Table();
    try {
      long now = DateTime.UtcNow.ToFileTimeUtc();
      HashSet<int> windowed = Windowed();
      Dictionary<int, Info> live = new Dictionary<int, Info>();
      StringBuilder sb = new StringBuilder(1 << 19);
      sb.Append("ProcessId,ParentProcessId,WorkingSetSize,WorkingSetPrivate,KernelModeTime,UserModeTime,StartedAt,Name,CommandLine,OwnerChat,OwnerInstance,OwnerOrigin,Window\\n");
      IntPtr p = table;
      while (true) {
        int pid = (int)Marshal.ReadInt64(p, 80);
        long born = Marshal.ReadInt64(p, 32);
        if (pid > 0) {
          Info info;
          if (!cache.TryGetValue(pid, out info) || info.Born != born) {
            info = new Info();
            info.Born = born;
            Describe(pid, info);
          }
          if (info.Cmd != null || !info.Opened || now - born > SettledTicks) live[pid] = info;
          if (pid == serverPid && info.Cmd == null) throw new Exception("process memory is not readable");
          int nameLen = (ushort)Marshal.ReadInt16(p, 56);
          IntPtr name = Marshal.ReadIntPtr(p, 64);
          sb.Append(pid).Append(',').Append(Marshal.ReadInt64(p, 88));
          sb.Append(',').Append(Marshal.ReadInt64(p, 144)).Append(',').Append(Marshal.ReadInt64(p, 8));
          sb.Append(',').Append(Marshal.ReadInt64(p, 48)).Append(',').Append(Marshal.ReadInt64(p, 40));
          sb.Append(',');
          if (born > Epoch) sb.Append((born - Epoch + 5000) / 10000);
          Cell(sb, name == IntPtr.Zero ? null : Marshal.PtrToStringUni(name, nameLen / 2));
          Cell(sb, info.Cmd);
          Cell(sb, info.Chat);
          Cell(sb, info.Instance);
          Cell(sb, info.Origin);
          sb.Append(windowed.Contains(pid) ? ",1\\n" : ",0\\n");
        }
        int next = Marshal.ReadInt32(p, 0);
        if (next == 0) break;
        p = IntPtr.Add(p, next);
      }
      cache = live;
      return sb.ToString();
    } finally { Marshal.FreeHGlobal(table); }
  }
}`;

/**
 * Native reads in a row that may throw before a worker stops trying. More than
 * one, because a failed allocation under memory pressure is over by the next
 * read, and giving up costs the owner tags for as long as the worker lives.
 */
const MAX_NATIVE_ERRORS = 3;

/** Printed, with the reason, in place of a native table; CIM output follows. */
export const NATIVE_OFF = "__DISPATCH_NATIVE_OFF__";

/**
 * Sent once to a new worker. The flag starts false on a line of its own, so a
 * compile line that antivirus refuses to run at all still leaves a worker that
 * answers through CIM.
 */
export const NATIVE_SETUP =
  "$dispatchNative=$false; $dispatchNativeErrors=0; $dispatchNativeError='the compile step did not run'; " +
  // Redirected output is otherwise in the OEM code page, and read as UTF-8.
  "try{[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false}catch{}\n" +
  `try{Add-Type -TypeDefinition '${SOURCE.replace(/'/g, "''").replace(/\s*\n\s*/g, " ").trim()}';` +
  "$dispatchNative=$true}catch{$dispatchNativeError=$_.Exception.Message}\n";

/** One read: the native table, or the reason there is none and then `cim`. */
export function nativeRead(serverPid: number, cim: string): string {
  return (
    "$dispatchRead=$false; " +
    `if($dispatchNative){try{[Console]::Out.Write([DispatchProcTable]::Read(${serverPid}));` +
    "$dispatchRead=$true;$dispatchNativeErrors=0}" +
    "catch{$dispatchNativeError=$_.Exception.Message;$dispatchNativeErrors++;" +
    `if($dispatchNativeErrors -ge ${MAX_NATIVE_ERRORS}){$dispatchNative=$false}}}; ` +
    `if(-not $dispatchRead){Write-Output ('${NATIVE_OFF} '+($dispatchNativeError -replace '[\\r\\n]+',' ')); ${cim}}`
  );
}
