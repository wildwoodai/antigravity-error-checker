<#
.SYNOPSIS
    master-qa-loop Windows UIA3 Driver, Real SendInput HID Controller, Signal Collector & Capture Wrapper.
.DESCRIPTION
    Self-contained PowerShell + embedded C# (Add-Type) driver binding native COM UI Automation 3
    (CUIAutomation8 / IUIAutomation) -- avoiding legacy WPF UIA2 deadlocks
    on WinUI 3, XAML Islands, WPF, and Electron apps.

    Capabilities:
      - preflight   : Verifies Per-Monitor-V2 DPI, COM CUIAutomation8 (UIA3), DWM, UIPI integrity level, and FFmpeg filters.
      - inspect     : Extracts UIA3 tree with DWMWA_EXTENDED_FRAME_BOUNDS invisible-border stripping,
                      GetDpiForWindow epx normalization, TextPattern font/COLORREF extraction, and Plan-1B Measurement JSON.
      - input       : Executes real Win32 SendInput HID gestures (click, drag, hover_sweep, hover_dwell, key, text, scroll).
      - signals     : Collects Windows Event Log crashes/hangs/.NET/GPU-TDR (Application 1000/1002/1026, System 4101) + WER dumps.
      - sentinel    : Runs 40 Hz EnumWindows / IsHungAppWindow / EnumDisplaySettingsW / unexpected-modal telemetry loop.
      - record      : Wraps FFmpeg ddagrab (DXGI Desktop Duplication) / gfxcapture (Windows Graphics Capture) / gdigrab fallback.
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory = $false)]
    [ValidateSet('preflight', 'inspect', 'input', 'signals', 'sentinel', 'record')]
    [string]$Command = 'preflight',

    [string]$ProcessName = '',
    [string]$WindowTitle = '',
    [int]$TargetPid = 0,
    [long]$Hwnd = 0,

    [string]$Screen = 'main',
    [string]$Variant = 'light',
    [string]$EvidencePath = '',
    [string]$OutFile = '',

    [string]$ActionJson = '',
    [string]$SinceIso = '',
    [string[]]$DumpDirs = @(),

    [double]$DurationSec = 10.0,
    [double]$Hz = 40.0,
    [int]$Fps = 60,
    [ValidateSet('window', 'fullscreen')]
    [string]$CaptureMode = 'window',
    [ValidateSet('auto', 'ddagrab', 'gfxcapture', 'gdigrab')]
    [string]$CaptureBackend = 'auto',
    [int]$Margin = 8,
    [string]$FfmpegPath = '',
    [string]$OutVideo = '',
    [int]$MaxDepth = 16,
    [int]$MaxNodes = 1200
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Embedded C# native bridge: COM UIA3 (CUIAutomation8), DWMWA_EXTENDED_FRAME_BOUNDS,
# GetDpiForWindow, Per-Monitor-V2 DPI, UIPI Integrity Level, SendInput HID, and Win32 Sentinel.
$MqaWindowsCSharp = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace MqaWindowsDriver
{
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
        public int Width { get { return Right - Left; } }
        public int Height { get { return Bottom - Top; } }
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct TagRect
    {
        public int left;
        public int top;
        public int right;
        public int bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct TagPoint
    {
        public int x;
        public int y;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct DEVMODEW
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string dmDeviceName;
        public ushort dmSpecVersion;
        public ushort dmDriverVersion;
        public ushort dmSize;
        public ushort dmDriverExtra;
        public uint dmFields;
        public int dmPositionX;
        public int dmPositionY;
        public uint dmDisplayOrientation;
        public uint dmDisplayFixedOutput;
        public short dmColor;
        public short dmDuplex;
        public short dmYResolution;
        public short dmTTOption;
        public short dmCollate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string dmFormName;
        public ushort dmLogPixels;
        public uint dmBitsPerPel;
        public uint dmPelsWidth;
        public uint dmPelsHeight;
        public uint dmDisplayFlags;
        public uint dmDisplayFrequency;
        public uint dmICMMethod;
        public uint dmICMIntent;
        public uint dmMediaType;
        public uint dmDitherType;
        public uint dmReserved1;
        public uint dmReserved2;
        public uint dmPanningWidth;
        public uint dmPanningHeight;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT
    {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT
    {
        public uint type;
        public INPUTUNION U;
    }

    // Native COM UI Automation 3 (UIA3) interfaces -- never legacy managed UIA2!
    [ComImport]
    [Guid("E22AD333-B25F-460C-83D0-0581107395C9")]
    public class CUIAutomation8
    {
    }

    [ComImport]
    [Guid("352FFBA8-0973-437C-A61F-F64CAFD81DF9")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IUIAutomationCondition
    {
    }

    [ComImport]
    [Guid("14314595-B4BC-4055-95F2-58F2E42C9855")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IUIAutomationElementArray
    {
        int Length { get; }
        IUIAutomationElement GetElement(int index);
    }

    [ComImport]
    [Guid("A543CC6A-F4AE-494B-8239-C814481187A8")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IUIAutomationTextRange
    {
        IUIAutomationTextRange Clone();
        int Compare(IUIAutomationTextRange range);
        int CompareEndpoints(int srcEndPoint, IUIAutomationTextRange range, int targetEndPoint);
        void ExpandToEnclosingUnit(int textUnit);
        IUIAutomationTextRange FindAttribute(int attr, [MarshalAs(UnmanagedType.Struct)] object val, int backward);
        IUIAutomationTextRange FindText([MarshalAs(UnmanagedType.BStr)] string text, int backward, int ignoreCase);
        [return: MarshalAs(UnmanagedType.Struct)]
        object GetAttributeValue(int attr);
        [return: MarshalAs(UnmanagedType.SafeArray, SafeArraySubType = VarEnum.VT_R8)]
        double[] GetBoundingRectangles();
        IUIAutomationElement GetEnclosingElement();
        [return: MarshalAs(UnmanagedType.BStr)]
        string GetText(int maxLength);
    }

    [ComImport]
    [Guid("32EBA289-3583-42C9-9C59-3B6D9A1E9B6A")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IUIAutomationTextPattern
    {
        IUIAutomationTextRange RangeFromPoint(TagPoint pt);
        IUIAutomationTextRange RangeFromChild(IUIAutomationElement child);
        IntPtr GetSelection();
        IntPtr GetVisibleRanges();
        IUIAutomationTextRange DocumentRange { get; }
        int SupportedTextSelection { get; }
    }

    [ComImport]
    [Guid("D22108AA-8AC5-49A5-837B-37BBB3D7591E")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IUIAutomationElement
    {
        void SetFocus();
        IntPtr GetRuntimeId();
        IUIAutomationElement FindFirst(int scope, IUIAutomationCondition condition);
        IUIAutomationElementArray FindAll(int scope, IUIAutomationCondition condition);
        IUIAutomationElement FindFirstBuildCache(int scope, IUIAutomationCondition condition, IntPtr cacheRequest);
        IUIAutomationElementArray FindAllBuildCache(int scope, IUIAutomationCondition condition, IntPtr cacheRequest);
        IUIAutomationElement BuildUpdatedCache(IntPtr cacheRequest);
        [return: MarshalAs(UnmanagedType.Struct)]
        object GetCurrentPropertyValue(int propertyId);
        [return: MarshalAs(UnmanagedType.Struct)]
        object GetCurrentPropertyValueEx(int propertyId, int ignoreDefaultValue);
        [return: MarshalAs(UnmanagedType.Struct)]
        object GetCachedPropertyValue(int propertyId);
        [return: MarshalAs(UnmanagedType.Struct)]
        object GetCachedPropertyValueEx(int propertyId, int ignoreDefaultValue);
        IntPtr GetCurrentPatternAs(int patternId, ref Guid riid);
        IntPtr GetCachedPatternAs(int patternId, ref Guid riid);
        [return: MarshalAs(UnmanagedType.IUnknown)]
        object GetCurrentPattern(int patternId);
        [return: MarshalAs(UnmanagedType.IUnknown)]
        object GetCachedPattern(int patternId);
        IUIAutomationElement GetCachedParent();
        IUIAutomationElementArray GetCachedChildren();
        int CurrentProcessId { get; }
        int CurrentControlType { get; }
        string CurrentLocalizedControlType { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CurrentName { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CurrentAcceleratorKey { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CurrentAccessKey { [return: MarshalAs(UnmanagedType.BStr)] get; }
        int CurrentHasKeyboardFocus { get; }
        int CurrentIsKeyboardFocusable { get; }
        int CurrentIsEnabled { get; }
        string CurrentAutomationId { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CurrentClassName { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CurrentHelpText { [return: MarshalAs(UnmanagedType.BStr)] get; }
        int CurrentCulture { get; }
        int CurrentIsControlElement { get; }
        int CurrentIsContentElement { get; }
        int CurrentIsPassword { get; }
        IntPtr CurrentNativeWindowHandle { get; }
        string CurrentItemType { [return: MarshalAs(UnmanagedType.BStr)] get; }
        int CurrentIsOffscreen { get; }
        int CurrentOrientation { get; }
        string CurrentFrameworkId { [return: MarshalAs(UnmanagedType.BStr)] get; }
        int CurrentIsRequiredForForm { get; }
        string CurrentItemStatus { [return: MarshalAs(UnmanagedType.BStr)] get; }
        TagRect CurrentBoundingRectangle { get; }
    }

    [ComImport]
    [Guid("4042C624-389C-4AFC-A630-9DF854A541FC")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IUIAutomationTreeWalker
    {
        IUIAutomationElement GetParentElement(IUIAutomationElement element);
        IUIAutomationElement GetFirstChildElement(IUIAutomationElement element);
        IUIAutomationElement GetLastChildElement(IUIAutomationElement element);
        IUIAutomationElement GetNextSiblingElement(IUIAutomationElement element);
        IUIAutomationElement GetPreviousSiblingElement(IUIAutomationElement element);
        IUIAutomationElement NormalizeElement(IUIAutomationElement element);
    }

    [ComImport]
    [Guid("30CBE57D-D9D0-452A-AB13-7AC5AC4825EE")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IUIAutomation
    {
        int CompareElements(IUIAutomationElement el1, IUIAutomationElement el2);
        int CompareRuntimeIds(IntPtr runtimeId1, IntPtr runtimeId2);
        IUIAutomationElement GetRootElement();
        IUIAutomationElement ElementFromHandle(IntPtr hwnd);
        IUIAutomationElement ElementFromPoint(TagPoint pt);
        IUIAutomationElement GetFocusedElement();
        IUIAutomationElement GetRootElementBuildCache(IntPtr cacheRequest);
        IUIAutomationElement ElementFromHandleBuildCache(IntPtr hwnd, IntPtr cacheRequest);
        IUIAutomationElement ElementFromPointBuildCache(TagPoint pt, IntPtr cacheRequest);
        IUIAutomationElement GetFocusedElementBuildCache(IntPtr cacheRequest);
        IUIAutomationTreeWalker CreateTreeWalker(IUIAutomationCondition pCondition);
        IUIAutomationTreeWalker ControlViewWalker { get; }
        IUIAutomationTreeWalker ContentViewWalker { get; }
        IUIAutomationTreeWalker RawViewWalker { get; }
    }

    public sealed class WindowSnapshotInfo
    {
        public long Hwnd;
        public int Pid;
        public string ProcessName;
        public string Title;
        public uint Dpi;
        public double ScaleFactor;
        public RECT RawRect;
        public RECT ExtendedFrameBounds;
        public int BorderLeft;
        public int BorderTop;
        public int BorderRight;
        public int BorderBottom;
        public bool IsHung;
    }

    public sealed class UiaNodeRecord
    {
        public string AutomationId;
        public string Name;
        public string ClassName;
        public string FrameworkId;
        public int ControlTypeId;
        public bool IsEnabled;
        public bool IsOffscreen;
        public int ParentIndex;
        public int X;
        public int Y;
        public int W;
        public int H;
        public string FontFamily;
        public double FontSize;
        public int FontWeight;
        public string ForegroundHex;
        public string BackgroundHex;
    }

    public static class NativeBridge
    {
        public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
        public const int UIA_TextPatternId = 10014;
        public const int UIA_BackgroundColorAttributeId = 40000;
        public const int UIA_FontNameAttributeId = 40005;
        public const int UIA_FontSizeAttributeId = 40006;
        public const int UIA_FontWeightAttributeId = 40007;
        public const int UIA_ForegroundColorAttributeId = 40008;

        public const uint INPUT_MOUSE = 0;
        public const uint INPUT_KEYBOARD = 1;
        public const uint MOUSEEVENTF_MOVE = 0x0001;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;
        public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
        public const uint KEYEVENTF_KEYUP = 0x0002;
        public const uint KEYEVENTF_UNICODE = 0x0004;

        private const uint ENUM_CURRENT_SETTINGS = 0xFFFFFFFF;
        private const int SM_XVIRTUALSCREEN = 76;
        private const int SM_YVIRTUALSCREEN = 77;
        private const int SM_CXVIRTUALSCREEN = 78;
        private const int SM_CYVIRTUALSCREEN = 79;
        private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        private const uint TOKEN_QUERY = 0x0008;
        private const int TokenIntegrityLevel = 25;

        public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint GetDpiForWindow(IntPtr hwnd);

        [DllImport("dwmapi.dll")]
        public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool GetWindowRect(IntPtr hwnd, out RECT lpRect);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hwnd);

        [DllImport("user32.dll")]
        public static extern bool IsHungAppWindow(IntPtr hwnd);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowTextLengthW(IntPtr hwnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowTextW(IntPtr hwnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hwnd);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hwnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern bool EnumDisplaySettingsW(string deviceName, uint modeNum, ref DEVMODEW devMode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, IntPtr TokenInformation, uint TokenInformationLength, out uint ReturnLength);

        [DllImport("advapi32.dll")]
        private static extern IntPtr GetSidSubAuthorityCount(IntPtr pSid);

        [DllImport("advapi32.dll")]
        private static extern IntPtr GetSidSubAuthority(IntPtr pSid, uint nSubAuthority);

        public static bool EnablePerMonitorV2DpiAwareness()
        {
            try
            {
                // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (HANDLE)-4
                return SetProcessDpiAwarenessContext(new IntPtr(-4));
            }
            catch
            {
                return false;
            }
        }

        public static bool TestCUIAutomation8Available()
        {
            try
            {
                IUIAutomation uia = (IUIAutomation)new CUIAutomation8();
                return uia != null && uia.ControlViewWalker != null;
            }
            catch
            {
                return false;
            }
        }

        public static string GetProcessIntegrityLevel(uint pid)
        {
            IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (hProc == IntPtr.Zero) return "unknown";
            IntPtr hToken = IntPtr.Zero;
            IntPtr buffer = IntPtr.Zero;
            try
            {
                if (!OpenProcessToken(hProc, TOKEN_QUERY, out hToken)) return "unknown";
                uint length = 0;
                GetTokenInformation(hToken, TokenIntegrityLevel, IntPtr.Zero, 0, out length);
                if (length == 0) return "unknown";
                buffer = Marshal.AllocHGlobal((int)length);
                if (!GetTokenInformation(hToken, TokenIntegrityLevel, buffer, length, out length)) return "unknown";
                IntPtr pSid = Marshal.ReadIntPtr(buffer);
                byte count = Marshal.ReadByte(GetSidSubAuthorityCount(pSid));
                uint rid = (uint)Marshal.ReadInt32(GetSidSubAuthority(pSid, (uint)(count - 1)));
                if (rid >= 0x4000) return "system";
                if (rid >= 0x3000) return "high";
                if (rid >= 0x2000) return "medium";
                return "low";
            }
            catch
            {
                return "unknown";
            }
            finally
            {
                if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
                if (hToken != IntPtr.Zero) CloseHandle(hToken);
                CloseHandle(hProc);
            }
        }

        public static string GetProcessBaseName(uint pid)
        {
            IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (h == IntPtr.Zero) return "";
            try
            {
                StringBuilder sb = new StringBuilder(512);
                uint size = (uint)sb.Capacity;
                if (QueryFullProcessImageNameW(h, 0, sb, ref size))
                {
                    return System.IO.Path.GetFileName(sb.ToString());
                }
                return "";
            }
            finally
            {
                CloseHandle(h);
            }
        }

        public static string ColorRefToHex(object attrVal)
        {
            if (attrVal == null) return null;
            int colorRef;
            try
            {
                colorRef = Convert.ToInt32(attrVal);
            }
            catch
            {
                return null;
            }
            if (colorRef < 0) return null;
            // Win32 COLORREF is 0x00BBGGRR (BGR byte order!)
            int r = colorRef & 0xFF;
            int g = (colorRef >> 8) & 0xFF;
            int b = (colorRef >> 16) & 0xFF;
            return string.Format("#{0:X2}{1:X2}{2:X2}", r, g, b);
        }

        public static WindowSnapshotInfo GetWindowInfo(IntPtr hwnd)
        {
            RECT rawRect;
            GetWindowRect(hwnd, out rawRect);
            RECT extRect;
            int hr = DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out extRect, Marshal.SizeOf(typeof(RECT)));
            if (hr != 0) extRect = rawRect;

            uint dpi = 96;
            try
            {
                uint d = GetDpiForWindow(hwnd);
                if (d > 0) dpi = d;
            }
            catch { dpi = 96; }

            uint pid = 0;
            GetWindowThreadProcessId(hwnd, out pid);
            int len = GetWindowTextLengthW(hwnd);
            StringBuilder titleBuf = new StringBuilder(len + 1);
            GetWindowTextW(hwnd, titleBuf, titleBuf.Capacity);

            return new WindowSnapshotInfo
            {
                Hwnd = hwnd.ToInt64(),
                Pid = (int)pid,
                ProcessName = GetProcessBaseName(pid),
                Title = titleBuf.ToString(),
                Dpi = dpi,
                ScaleFactor = dpi / 96.0,
                RawRect = rawRect,
                ExtendedFrameBounds = extRect,
                BorderLeft = extRect.Left - rawRect.Left,
                BorderTop = extRect.Top - rawRect.Top,
                BorderRight = rawRect.Right - extRect.Right,
                BorderBottom = rawRect.Bottom - extRect.Bottom,
                IsHung = IsHungAppWindow(hwnd),
            };
        }

        public static List<WindowSnapshotInfo> FindWindows(string processQuery, string titleQuery, int targetPid)
        {
            List<WindowSnapshotInfo> found = new List<WindowSnapshotInfo>();
            string pq = (processQuery ?? "").ToLowerInvariant();
            string tq = (titleQuery ?? "").ToLowerInvariant();

            EnumWindows((hwnd, lParam) =>
            {
                if (!IsWindowVisible(hwnd)) return true;
                WindowSnapshotInfo info = GetWindowInfo(hwnd);
                if (info.ExtendedFrameBounds.Width < 40 || info.ExtendedFrameBounds.Height < 40) return true;
                bool match = true;
                if (targetPid > 0 && info.Pid != targetPid) match = false;
                if (match && !string.IsNullOrEmpty(pq) && !info.ProcessName.ToLowerInvariant().Contains(pq)) match = false;
                if (match && !string.IsNullOrEmpty(tq) && !info.Title.ToLowerInvariant().Contains(tq)) match = false;
                if (match) found.Add(info);
                return true;
            }, IntPtr.Zero);

            found.Sort((a, b) => (b.ExtendedFrameBounds.Width * b.ExtendedFrameBounds.Height)
                .CompareTo(a.ExtendedFrameBounds.Width * a.ExtendedFrameBounds.Height));
            return found;
        }

        public static DEVMODEW GetCurrentDisplayMode()
        {
            DEVMODEW dm = new DEVMODEW();
            dm.dmSize = (ushort)Marshal.SizeOf(typeof(DEVMODEW));
            EnumDisplaySettingsW(null, ENUM_CURRENT_SETTINGS, ref dm);
            return dm;
        }

        public static List<UiaNodeRecord> WalkUia3Tree(IntPtr hwnd, int maxDepth, int maxNodes)
        {
            IUIAutomation uia = (IUIAutomation)new CUIAutomation8();
            IUIAutomationElement root = uia.ElementFromHandle(hwnd);
            IUIAutomationTreeWalker walker = uia.ControlViewWalker;
            List<UiaNodeRecord> records = new List<UiaNodeRecord>();
            if (root == null || walker == null) return records;

            WalkRecursive(walker, root, -1, 0, maxDepth, maxNodes, records);
            return records;
        }

        private static void WalkRecursive(
            IUIAutomationTreeWalker walker,
            IUIAutomationElement el,
            int parentIdx,
            int depth,
            int maxDepth,
            int maxNodes,
            List<UiaNodeRecord> records)
        {
            if (el == null || depth > maxDepth || records.Count >= maxNodes) return;

            UiaNodeRecord rec = new UiaNodeRecord();
            rec.ParentIndex = parentIdx;
            try { rec.AutomationId = el.CurrentAutomationId ?? ""; } catch { rec.AutomationId = ""; }
            try { rec.Name = el.CurrentName ?? ""; } catch { rec.Name = ""; }
            try { rec.ClassName = el.CurrentClassName ?? ""; } catch { rec.ClassName = ""; }
            try { rec.FrameworkId = el.CurrentFrameworkId ?? ""; } catch { rec.FrameworkId = ""; }
            try { rec.ControlTypeId = el.CurrentControlType; } catch { rec.ControlTypeId = 0; }
            try { rec.IsEnabled = el.CurrentIsEnabled != 0; } catch { rec.IsEnabled = true; }
            try { rec.IsOffscreen = el.CurrentIsOffscreen != 0; } catch { rec.IsOffscreen = false; }
            try
            {
                TagRect r = el.CurrentBoundingRectangle;
                rec.X = r.left;
                rec.Y = r.top;
                rec.W = Math.Max(0, r.right - r.left);
                rec.H = Math.Max(0, r.bottom - r.top);
            }
            catch { }

            try
            {
                object patObj = el.GetCurrentPattern(UIA_TextPatternId);
                IUIAutomationTextPattern textPat = patObj as IUIAutomationTextPattern;
                if (textPat != null && textPat.DocumentRange != null)
                {
                    IUIAutomationTextRange range = textPat.DocumentRange;
                    object fn = range.GetAttributeValue(UIA_FontNameAttributeId);
                    if (fn is string) rec.FontFamily = (string)fn;
                    object fs = range.GetAttributeValue(UIA_FontSizeAttributeId);
                    if (fs != null && !(fs is System.DBNull))
                    {
                        double fsVal;
                        if (double.TryParse(fs.ToString(), out fsVal) && fsVal > 0) rec.FontSize = fsVal;
                    }
                    object fw = range.GetAttributeValue(UIA_FontWeightAttributeId);
                    if (fw != null && !(fw is System.DBNull))
                    {
                        int fwVal;
                        if (int.TryParse(fw.ToString(), out fwVal) && fwVal > 0) rec.FontWeight = fwVal;
                    }
                    rec.ForegroundHex = ColorRefToHex(range.GetAttributeValue(UIA_ForegroundColorAttributeId));
                    rec.BackgroundHex = ColorRefToHex(range.GetAttributeValue(UIA_BackgroundColorAttributeId));
                }
            }
            catch { }

            int myIndex = records.Count;
            records.Add(rec);

            IUIAutomationElement child = null;
            try { child = walker.GetFirstChildElement(el); } catch { child = null; }
            while (child != null && records.Count < maxNodes)
            {
                WalkRecursive(walker, child, myIndex, depth + 1, maxDepth, maxNodes, records);
                try { child = walker.GetNextSiblingElement(child); } catch { child = null; }
            }
        }

        private static void ToAbsoluteCoords(double x, double y, out int ax, out int ay)
        {
            int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
            int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
            ax = (int)Math.Round((x - vx) * 65535.0 / Math.Max(1, vw - 1));
            ay = (int)Math.Round((y - vy) * 65535.0 / Math.Max(1, vh - 1));
            ax = Math.Max(0, Math.Min(65535, ax));
            ay = Math.Max(0, Math.Min(65535, ay));
        }

        public static uint SendMouse(uint flags, double x, double y, uint mouseData)
        {
            int ax, ay;
            ToAbsoluteCoords(x, y, out ax, out ay);
            INPUT[] inputs = new INPUT[1];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].U.mi.dx = ax;
            inputs[0].U.mi.dy = ay;
            inputs[0].U.mi.mouseData = mouseData;
            inputs[0].U.mi.dwFlags = flags | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
            inputs[0].U.mi.time = 0;
            inputs[0].U.mi.dwExtraInfo = IntPtr.Zero;
            return SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        public static uint SendKey(ushort vk, bool keyUp)
        {
            INPUT[] inputs = new INPUT[1];
            inputs[0].type = INPUT_KEYBOARD;
            inputs[0].U.ki.wVk = vk;
            inputs[0].U.ki.wScan = 0;
            inputs[0].U.ki.dwFlags = keyUp ? KEYEVENTF_KEYUP : 0;
            inputs[0].U.ki.time = 0;
            inputs[0].U.ki.dwExtraInfo = IntPtr.Zero;
            return SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        public static void SendUnicodeText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            foreach (char ch in text)
            {
                INPUT[] inputs = new INPUT[2];
                inputs[0].type = INPUT_KEYBOARD;
                inputs[0].U.ki.wVk = 0;
                inputs[0].U.ki.wScan = (ushort)ch;
                inputs[0].U.ki.dwFlags = KEYEVENTF_UNICODE;
                inputs[1].type = INPUT_KEYBOARD;
                inputs[1].U.ki.wVk = 0;
                inputs[1].U.ki.wScan = (ushort)ch;
                inputs[1].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
                Thread.Sleep(8);
            }
        }
    }
}
'@

function Get-PropValue {
    param(
        [object]$Obj,
        [string]$Name,
        [object]$Default = $null
    )
    if ($null -eq $Obj) { return $Default }
    $prop = $Obj.PSObject.Properties[$Name]
    if ($null -ne $prop -and $null -ne $prop.Value) {
        return $prop.Value
    }
    return $Default
}

function Ensure-MqaNativeBridge {
    if (-not ('MqaWindowsDriver.NativeBridge' -as [type])) {
        Add-Type -TypeDefinition $MqaWindowsCSharp -Language CSharp
    }
    [void][MqaWindowsDriver.NativeBridge]::EnablePerMonitorV2DpiAwareness()
}

function Convert-ControlTypeIdToRole {
    param([int]$ControlTypeId)
    switch ($ControlTypeId) {
        50000 { return 'button' }
        50002 { return 'toggle' }
        50003 { return 'input' }
        50004 { return 'input' }
        50005 { return 'link' }
        50006 { return 'image' }
        50007 { return 'list-item' }
        50008 { return 'list' }
        50009 { return 'menu' }
        50010 { return 'menu' }
        50011 { return 'menu-item' }
        50012 { return 'indicator' }
        50013 { return 'toggle' }
        50014 { return 'scroll' }
        50015 { return 'slider' }
        50016 { return 'stepper' }
        50017 { return 'status-bar' }
        50018 { return 'tabbar' }
        50019 { return 'tab' }
        50020 { return 'text' }
        50021 { return 'toolbar' }
        50022 { return 'tooltip' }
        50023 { return 'list' }
        50024 { return 'list-item' }
        50026 { return 'group' }
        50030 { return 'text' }
        50032 { return 'window' }
        50033 { return 'group' }
        50035 { return 'navigation' }
        default { return 'group' }
    }
}

function Resolve-FfmpegBinary {
    param([string]$ExplicitPath)
    $candidates = @()
    if ($ExplicitPath) { $candidates += $ExplicitPath }
    if ($env:MQA_FFMPEG) { $candidates += $env:MQA_FFMPEG }
    if ($env:FFMPEG_PATH) { $candidates += $env:FFMPEG_PATH }
    $cmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
    if ($cmd) { $candidates += $cmd.Source }
    $candidates += 'C:\ffmpeg\bin\ffmpeg.exe'
    $candidates += 'C:\Program Files\ffmpeg\bin\ffmpeg.exe'
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) {
            return $c
        }
    }
    return $null
}

function Test-FfmpegCapability {
    param([string]$FfmpegExe, [string]$Flag, [string]$Needle)
    if (-not $FfmpegExe) { return $false }
    try {
        $out = & $FfmpegExe -hide_banner $Flag 2>$null | Out-String
        return $out -match [regex]::Escape($Needle)
    } catch {
        return $false
    }
}

function Resolve-TargetWindow {
    if ($Hwnd -gt 0) {
        return [MqaWindowsDriver.NativeBridge]::GetWindowInfo([IntPtr]$Hwnd)
    }
    $wins = [MqaWindowsDriver.NativeBridge]::FindWindows($ProcessName, $WindowTitle, $TargetPid)
    if ($wins.Count -eq 0) {
        throw "No visible Windows application window matched (ProcessName='$ProcessName', WindowTitle='$WindowTitle', Pid=$TargetPid)."
    }
    return $wins[0]
}

function Write-MqaJsonOutput {
    param([object]$Data)
    $json = $Data | ConvertTo-Json -Depth 12
    if ($OutFile) {
        $parent = Split-Path -Parent $OutFile
        if ($parent -and -not (Test-Path -LiteralPath $parent)) {
            New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }
        Set-Content -LiteralPath $OutFile -Value $json -Encoding UTF8
    }
    Write-Output $json
}

function Invoke-MqaPreflight {
    Ensure-MqaNativeBridge
    $uia3Ok = [MqaWindowsDriver.NativeBridge]::TestCUIAutomation8Available()
    $selfIntegrity = [MqaWindowsDriver.NativeBridge]::GetProcessIntegrityLevel([uint32]$PID)
    $dm = [MqaWindowsDriver.NativeBridge]::GetCurrentDisplayMode()
    $ff = Resolve-FfmpegBinary -ExplicitPath $FfmpegPath
    $winapp = Get-Command winapp -ErrorAction SilentlyContinue

    $result = [ordered]@{
        ok              = [bool]$uia3Ok
        platform        = 'win32'
        os_version      = [System.Environment]::OSVersion.VersionString
        powershell      = $PSVersionTable.PSVersion.ToString()
        uia_version     = 'UIA3-CUIAutomation8'
        uia3_available  = [bool]$uia3Ok
        dpi_awareness   = 'PerMonitorV2'
        uipi_integrity  = $selfIntegrity
        display_mode    = [ordered]@{
            width        = [int]$dm.dmPelsWidth
            height       = [int]$dm.dmPelsHeight
            refresh_hz   = [int]$dm.dmDisplayFrequency
            bits_per_pel = [int]$dm.dmBitsPerPel
        }
        ffmpeg          = [ordered]@{
            path       = $ff
            available  = [bool]$ff
            ddagrab    = (Test-FfmpegCapability -FfmpegExe $ff -Flag '-filters' -Needle 'ddagrab')
            gfxcapture = (Test-FfmpegCapability -FfmpegExe $ff -Flag '-filters' -Needle 'gfxcapture')
            gdigrab    = (Test-FfmpegCapability -FfmpegExe $ff -Flag '-devices' -Needle 'gdigrab')
            h264_nvenc = (Test-FfmpegCapability -FfmpegExe $ff -Flag '-encoders' -Needle 'h264_nvenc')
            libx264    = (Test-FfmpegCapability -FfmpegExe $ff -Flag '-encoders' -Needle 'libx264')
        }
        winapp_cli      = [ordered]@{
            available = [bool]$winapp
            path      = if ($winapp) { $winapp.Source } else { $null }
        }
    }
    Write-MqaJsonOutput -Data $result
}

function Invoke-MqaInspect {
    Ensure-MqaNativeBridge
    $win = Resolve-TargetWindow
    $scale = if ($win.ScaleFactor -gt 0) { $win.ScaleFactor } else { 1.0 }
    $ext = $win.ExtendedFrameBounds
    $nodes = [MqaWindowsDriver.NativeBridge]::WalkUia3Tree([IntPtr]$win.Hwnd, $MaxDepth, $MaxNodes)

    $usedIds = @{}
    $idByIndex = @{}
    $elements = New-Object System.Collections.Generic.List[object]

    for ($i = 0; $i -lt $nodes.Count; $i++) {
        $n = $nodes[$i]
        $role = Convert-ControlTypeIdToRole -ControlTypeId $n.ControlTypeId
        $rawIdent = ($n.AutomationId -replace '[^A-Za-z0-9._-]+', '-').Trim('-')
        $rawName = ($n.Name -replace '[^A-Za-z0-9._-]+', '-').Trim('-')
        if ($rawIdent.Length -gt 48) { $rawIdent = $rawIdent.Substring(0, 48) }
        if ($rawName.Length -gt 48) { $rawName = $rawName.Substring(0, 48) }

        if ($rawIdent -and -not $usedIds.ContainsKey($rawIdent)) {
            $baseId = $rawIdent
        } elseif ($rawIdent) {
            $baseId = "${role}:${rawIdent}:${i}"
        } elseif ($rawName) {
            $baseId = "${role}:${rawName}:${i}"
        } else {
            $baseId = "${role}:${i}"
        }

        $uniqueId = $baseId
        $suffix = 2
        while ($usedIds.ContainsKey($uniqueId)) {
            $uniqueId = "${baseId}-${suffix}"
            $suffix++
        }
        $usedIds[$uniqueId] = $true
        $idByIndex[$i] = $uniqueId

        # Strip DWMWA_EXTENDED_FRAME_BOUNDS origin and normalize physical px -> Fluent epx via GetDpiForWindow
        $frameX = [Math]::Round(($n.X - $ext.Left) / $scale, 2)
        $frameY = [Math]::Round(($n.Y - $ext.Top) / $scale, 2)
        $frameW = [Math]::Round($n.W / $scale, 2)
        $frameH = [Math]::Round($n.H / $scale, 2)

        $el = [ordered]@{
            id    = $uniqueId
            role  = $role
            frame = [ordered]@{ x = $frameX; y = $frameY; w = $frameW; h = $frameH }
        }
        if ($n.Name) { $el['label'] = $n.Name }
        if ($n.ParentIndex -ge 0 -and $idByIndex.ContainsKey($n.ParentIndex)) {
            $el['parent'] = $idByIndex[$n.ParentIndex]
        }

        $props = [ordered]@{}
        if ($n.FontFamily) { $props['font_family'] = [ordered]@{ value = $n.FontFamily; how = 'ax' } }
        if ($n.FontSize -gt 0) { $props['font_size'] = [ordered]@{ value = [Math]::Round($n.FontSize, 2); how = 'ax' } }
        if ($n.FontWeight -gt 0) { $props['font_weight'] = [ordered]@{ value = $n.FontWeight; how = 'ax' } }
        if ($n.ForegroundHex) { $props['text_colour'] = [ordered]@{ value = $n.ForegroundHex; how = 'ax' } }
        if ($n.BackgroundHex) { $props['fill'] = [ordered]@{ value = $n.BackgroundHex; how = 'ax' } }
        if ($props.Count -gt 0) { $el['props'] = $props }

        $elements.Add($el)
    }

    $evidenceList = @()
    if ($EvidencePath) { $evidenceList += $EvidencePath }

    $output = [ordered]@{
        measurement = [ordered]@{
            screen      = $Screen
            variant     = $Variant
            captured_at = (Get-Date).ToUniversalTime().ToString('o')
            elements    = $elements
            evidence    = $evidenceList
        }
        meta        = [ordered]@{
            platform              = 'windows'
            uia_version           = 'UIA3-CUIAutomation8'
            hwnd                  = $win.Hwnd
            pid                   = $win.Pid
            process_name          = $win.ProcessName
            window_title          = $win.Title
            dpi                   = [int]$win.Dpi
            scale_factor          = [Math]::Round($scale, 4)
            coordinate_unit       = 'epx'
            raw_window_rect       = [ordered]@{ left = $win.RawRect.Left; top = $win.RawRect.Top; right = $win.RawRect.Right; bottom = $win.RawRect.Bottom }
            extended_frame_bounds = [ordered]@{ left = $ext.Left; top = $ext.Top; right = $ext.Right; bottom = $ext.Bottom; width = $ext.Width; height = $ext.Height }
            stripped_border_px    = [ordered]@{ left = $win.BorderLeft; top = $win.BorderTop; right = $win.BorderRight; bottom = $win.BorderBottom }
        }
    }
    Write-MqaJsonOutput -Data $output
}

function Invoke-MqaInput {
    Ensure-MqaNativeBridge
    if (-not $ActionJson) {
        throw '-ActionJson is required for -Command input.'
    }
    $steps = $ActionJson | ConvertFrom-Json
    if ($steps -isnot [System.Collections.IEnumerable] -or $steps -is [string]) {
        $steps = @($steps)
    }

    $win = $null
    if ($Hwnd -gt 0 -or $TargetPid -gt 0 -or $ProcessName -or $WindowTitle) {
        $win = Resolve-TargetWindow
        # UIPI Integrity Check: SendInput silently drops events from medium -> high integrity!
        $selfLevel = [MqaWindowsDriver.NativeBridge]::GetProcessIntegrityLevel([uint32]$PID)
        $targetLevel = [MqaWindowsDriver.NativeBridge]::GetProcessIntegrityLevel([uint32]$win.Pid)
        if ($selfLevel -eq 'medium' -and ($targetLevel -eq 'high' -or $targetLevel -eq 'system')) {
            throw "UIPI integrity mismatch: driver is '$selfLevel' while target '$($win.ProcessName)' (PID $($win.Pid)) is '$targetLevel'. SendInput would be silently dropped."
        }
        [void][MqaWindowsDriver.NativeBridge]::ShowWindow([IntPtr]$win.Hwnd, 9)
        [void][MqaWindowsDriver.NativeBridge]::SetForegroundWindow([IntPtr]$win.Hwnd)
        Start-Sleep -Milliseconds 60
    }

    $executed = New-Object System.Collections.Generic.List[object]
    $sw = [System.Diagnostics.Stopwatch]::StartNew()

    foreach ($step in $steps) {
        $kind = [string]$step.type
        $t0 = [Math]::Round($sw.Elapsed.TotalSeconds, 3)

        $resolveXY = {
            param($pt)
            if ($win -and $pt[0] -le 1.0 -and $pt[1] -le 1.0 -and $pt[0] -ge 0.0 -and $pt[1] -ge 0.0) {
                $eb = $win.ExtendedFrameBounds
                return @($eb.Left + ($eb.Width * [double]$pt[0]), $eb.Top + ($eb.Height * [double]$pt[1]))
            }
            return @([double]$pt[0], [double]$pt[1])
        }

        switch ($kind) {
            'wait' {
                Start-Sleep -Milliseconds ([int](Get-PropValue $step 'ms' 250))
            }
            'click' {
                $xy = & $resolveXY (Get-PropValue $step 'pos' @(0.5, 0.5))
                [void][MqaWindowsDriver.NativeBridge]::SendMouse([MqaWindowsDriver.NativeBridge]::MOUSEEVENTF_MOVE, $xy[0], $xy[1], 0)
                Start-Sleep -Milliseconds 45
                [void][MqaWindowsDriver.NativeBridge]::SendMouse([MqaWindowsDriver.NativeBridge]::MOUSEEVENTF_LEFTDOWN, $xy[0], $xy[1], 0)
                Start-Sleep -Milliseconds 40
                [void][MqaWindowsDriver.NativeBridge]::SendMouse([MqaWindowsDriver.NativeBridge]::MOUSEEVENTF_LEFTUP, $xy[0], $xy[1], 0)
            }
            'double_click' {
                $xy = & $resolveXY (Get-PropValue $step 'pos' @(0.5, 0.5))
                [void][MqaWindowsDriver.NativeBridge]::SendMouse([MqaWindowsDriver.NativeBridge]::MOUSEEVENTF_MOVE, $xy[0], $xy[1], 0)
                Start-Sleep -Milliseconds 35
                for ($c = 0; $c -lt 2; $c++) {
                    [void][MqaWindowsDriver.NativeBridge]::SendMouse([MqaWindowsDriver.NativeBridge]::MOUSEEVENTF_LEFTDOWN, $xy[0], $xy[1], 0)
                    Start-Sleep -Milliseconds 30
                    [void][MqaWindowsDriver.NativeBridge]::SendMouse([MqaWindowsDriver.NativeBridge]::MOUSEEVENTF_LEFTUP, $xy[0], $xy[1], 0)
                    if ($c -eq 0) { Start-Sleep -Milliseconds 50 }
                }
            }
            'hover_sweep' {
                $p0 = & $resolveXY (Get-PropValue $step 'from' @(0.2, 0.1))
                $p1 = & $resolveXY (Get-PropValue $step 'to' @(0.8, 0.1))
                $nSteps = [Math]::Max(4, [int](Get-PropValue $step 'steps' 20))
                $durMs = [Math]::Max(100, [int](Get-PropValue $step 'duration_ms' 800))
                for ($i = 0; $i -le $nSteps; $i++) {
                    $u = $i / [double]$nSteps
                    $px = $p0[0] + ($p1[0] - $p0[0]) * $u
                    $py = $p0[1] + ($p1[1] - $p0[1]) * $u
                    [void][MqaWindowsDriver.NativeBridge]::SendMouse([MqaWindowsDriver.NativeBridge]::MOUSEEVENTF_MOVE, $px, $py, 0)
                    Start-Sleep -Milliseconds ([Math]::Max(4, [int]($durMs / $nSteps)))
                }
            }
            'hover_dwell' {
                $xy = & $resolveXY (Get-PropValue $step 'pos' @(0.5, 0.5))
                $durMs = [Math]::Max(900, [int](Get-PropValue $step 'duration_ms' 1100))
                [void][MqaWindowsDriver.NativeBridge]::SendMouse([MqaWindowsDriver.NativeBridge]::MOUSEEVENTF_MOVE, $xy[0] - 4, $xy[1], 0)
                Start-Sleep -Milliseconds 40
                [void][MqaWindowsDriver.NativeBridge]::SendMouse([MqaWindowsDriver.NativeBridge]::MOUSEEVENTF_MOVE, $xy[0], $xy[1], 0)
                Start-Sleep -Milliseconds $durMs
            }
            'drag' {
                $p0 = & $resolveXY (Get-PropValue $step 'from' @(0.2, 0.5))
                $p1 = & $resolveXY (Get-PropValue $step 'to' @(0.8, 0.5))
                $nSteps = [Math]::Max(6, [int](Get-PropValue $step 'steps' 36))
                $durMs = [Math]::Max(150, [int](Get-PropValue $step 'duration_ms' 800))
                [void][MqaWindowsDriver.NativeBridge]::SendMouse([MqaWindowsDriver.NativeBridge]::MOUSEEVENTF_MOVE, $p0[0], $p0[1], 0)
                Start-Sleep -Milliseconds 60
                [void][MqaWindowsDriver.NativeBridge]::SendMouse([MqaWindowsDriver.NativeBridge]::MOUSEEVENTF_LEFTDOWN, $p0[0], $p0[1], 0)
                Start-Sleep -Milliseconds 80
                for ($i = 1; $i -le $nSteps; $i++) {
                    $u = $i / [double]$nSteps
                    $px = $p0[0] + ($p1[0] - $p0[0]) * $u
                    $py = $p0[1] + ($p1[1] - $p0[1]) * $u
                    [void][MqaWindowsDriver.NativeBridge]::SendMouse([MqaWindowsDriver.NativeBridge]::MOUSEEVENTF_MOVE, $px, $py, 0)
                    Start-Sleep -Milliseconds ([Math]::Max(8, [int]($durMs / $nSteps)))
                }
                Start-Sleep -Milliseconds 40
                [void][MqaWindowsDriver.NativeBridge]::SendMouse([MqaWindowsDriver.NativeBridge]::MOUSEEVENTF_LEFTUP, $p1[0], $p1[1], 0)
            }
            'key' {
                $vk = [uint16](Get-PropValue $step 'vk' 0x20)
                [void][MqaWindowsDriver.NativeBridge]::SendKey($vk, $false)
                Start-Sleep -Milliseconds 35
                [void][MqaWindowsDriver.NativeBridge]::SendKey($vk, $true)
            }
            'text' {
                [MqaWindowsDriver.NativeBridge]::SendUnicodeText([string](Get-PropValue $step 'text' ''))
            }
            'scroll' {
                $xy = & $resolveXY (Get-PropValue $step 'pos' @(0.5, 0.5))
                $delta = [int](Get-PropValue $step 'delta' -120)
                $wheelData = [uint32]([BitConverter]::ToUInt32([BitConverter]::GetBytes($delta), 0))
                [void][MqaWindowsDriver.NativeBridge]::SendMouse([MqaWindowsDriver.NativeBridge]::MOUSEEVENTF_MOVE, $xy[0], $xy[1], 0)
                Start-Sleep -Milliseconds 30
                [void][MqaWindowsDriver.NativeBridge]::SendMouse([MqaWindowsDriver.NativeBridge]::MOUSEEVENTF_WHEEL, $xy[0], $xy[1], $wheelData)
            }
            default {
                throw "Unsupported Windows SendInput action type '$kind'."
            }
        }

        $stepLabel = Get-PropValue $step 'label' $kind
        $executed.Add([ordered]@{
            type    = $kind
            label   = [string]$stepLabel
            t_start = $t0
            t_end   = [Math]::Round($sw.Elapsed.TotalSeconds, 3)
        })
    }

    Write-MqaJsonOutput -Data ([ordered]@{ ok = $true; executed = $executed })
}

function Invoke-MqaSignals {
    $sinceTime = if ($SinceIso) { [DateTime]::Parse($SinceIso).ToUniversalTime() } else { (Get-Date).ToUniversalTime().AddMinutes(-15) }
    $procNeedle = if ($ProcessName) { $ProcessName.ToLowerInvariant() } else { '' }

    $appEvents = @()
    try {
        $appEvents = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Id = 1000, 1002, 1026; StartTime = $sinceTime } -ErrorAction SilentlyContinue)
    } catch { $appEvents = @() }

    $sysEvents = @()
    try {
        $sysEvents = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; Id = 4101; StartTime = $sinceTime } -ErrorAction SilentlyContinue)
    } catch { $sysEvents = @() }

    $crashes = New-Object System.Collections.Generic.List[string]
    $hangs = New-Object System.Collections.Generic.List[string]
    $errors = New-Object System.Collections.Generic.List[string]
    $rawEventRecords = New-Object System.Collections.Generic.List[object]

    foreach ($ev in ($appEvents + $sysEvents)) {
        $msg = if ($null -ne $ev.Message) { [string]$ev.Message } else { '' }
        $id = [int]$ev.Id
        $logName = [string]$ev.LogName
        if ($id -ne 4101 -and $procNeedle -and ($msg.ToLowerInvariant() -notlike "*$procNeedle*")) {
            continue
        }
        $ts = $ev.TimeCreated.ToUniversalTime().ToString('o')
        $rec = [ordered]@{
            id           = $id
            log_name     = $logName
            provider     = [string]$ev.ProviderName
            time_created = $ts
            message      = $msg
        }
        $rawEventRecords.Add($rec)

        switch ($id) {
            1000 { $crashes.Add("Event 1000 (Application Error) @ $ts : $msg") }
            1002 { $hangs.Add("Event 1002 (Application Hang) @ $ts : $msg") }
            1026 { $crashes.Add("Event 1026 (.NET Runtime Crash) @ $ts : $msg") }
            4101 { $errors.Add("Event 4101 (GPU TDR Display Driver Reset) @ $ts : $msg") }
        }
    }

    $searchDirs = New-Object System.Collections.Generic.List[string]
    if ($DumpDirs.Count -gt 0) {
        foreach ($d in $DumpDirs) { if ($d) { $searchDirs.Add($d) } }
    } else {
        if ($env:LOCALAPPDATA) { $searchDirs.Add((Join-Path $env:LOCALAPPDATA 'CrashDumps')) }
        if ($env:ProgramData) {
            $searchDirs.Add((Join-Path $env:ProgramData 'Microsoft\Windows\WER\ReportQueue'))
            $searchDirs.Add((Join-Path $env:ProgramData 'Microsoft\Windows\WER\ReportArchive'))
        }
    }

    $werDumps = New-Object System.Collections.Generic.List[object]
    foreach ($dir in $searchDirs) {
        if (-not (Test-Path -LiteralPath $dir -PathType Container)) { continue }
        $files = Get-ChildItem -LiteralPath $dir -Recurse -File -ErrorAction SilentlyContinue |
            Where-Object { ($_.Extension -eq '.dmp' -or $_.Name -eq 'Report.wer') -and $_.LastWriteTimeUtc -ge $sinceTime }
        foreach ($f in $files) {
            if ($procNeedle -and ($f.FullName.ToLowerInvariant() -notlike "*$procNeedle*")) { continue }
            $werDumps.Add([ordered]@{
                path       = $f.FullName
                name       = $f.Name
                size_bytes = $f.Length
                mtime_utc  = $f.LastWriteTimeUtc.ToString('o')
            })
            $crashes.Add("WER crash artifact: $($f.Name) ($($f.LastWriteTimeUtc.ToString('o')))")
        }
    }

    $payload = [ordered]@{
        ok        = $true
        since_iso = $sinceTime.ToString('o')
        signals   = [ordered]@{
            crashes        = $crashes
            hangs          = $hangs
            errors         = $errors
            console_errors = @()
            http_errors    = @()
            dialogs        = @()
        }
        events    = $rawEventRecords
        wer_dumps = $werDumps
    }
    Write-MqaJsonOutput -Data $payload
}

function Invoke-MqaSentinel {
    Ensure-MqaNativeBridge
    $intervalMs = [Math]::Max(10, [int](1000.0 / [Math]::Max(1.0, $Hz)))
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $suspicious = @('credentialuibroker.exe', 'consent.exe', 'werfault.exe', 'wermgr.exe', 'smartscreen.exe')

    $ticks = 0
    $firstSeen = -1
    $zeroTicks = 0
    $modalTicks = 0
    $hungTicks = 0
    $modesets = 0
    $prevDm = $null
    $modalsFound = New-Object System.Collections.Generic.HashSet[string]

    while ($sw.Elapsed.TotalSeconds -lt $DurationSec -or $ticks -eq 0) {
        $wins = [MqaWindowsDriver.NativeBridge]::FindWindows($ProcessName, $WindowTitle, $TargetPid)
        if ($wins.Count -gt 0) {
            if ($firstSeen -lt 0) { $firstSeen = $ticks }
            if ($wins[0].IsHung) { $hungTicks++ }
        } elseif ($firstSeen -ge 0) {
            $zeroTicks++
        }

        $allWins = [MqaWindowsDriver.NativeBridge]::FindWindows('', '', 0)
        $modalHit = $false
        foreach ($w in $allWins) {
            if ($suspicious -contains $w.ProcessName.ToLowerInvariant()) {
                $modalHit = $true
                [void]$modalsFound.Add("$($w.ProcessName):$($w.Title)")
            }
        }
        if ($modalHit) { $modalTicks++ }

        $dm = [MqaWindowsDriver.NativeBridge]::GetCurrentDisplayMode()
        if ($null -ne $prevDm) {
            if ($dm.dmPelsWidth -ne $prevDm.dmPelsWidth -or $dm.dmPelsHeight -ne $prevDm.dmPelsHeight -or $dm.dmDisplayFrequency -ne $prevDm.dmDisplayFrequency) {
                $modesets++
            }
        }
        $prevDm = $dm
        $ticks++
        Start-Sleep -Milliseconds $intervalMs
    }

    Write-MqaJsonOutput -Data ([ordered]@{
        duration_sec           = [Math]::Round($sw.Elapsed.TotalSeconds, 3)
        hz                     = $Hz
        total_ticks            = $ticks
        first_seen_tick        = $firstSeen
        zero_window_ticks      = $zeroTicks
        unexpected_modal_ticks = $modalTicks
        hung_window_ticks      = $hungTicks
        display_modeset_count  = $modesets
        drag_miss_count        = 0
        unexpected_modals      = @($modalsFound)
    })
}

function Invoke-MqaRecord {
    Ensure-MqaNativeBridge
    $ff = Resolve-FfmpegBinary -ExplicitPath $FfmpegPath
    if (-not $ff) {
        throw 'ffmpeg.exe not found. Install FFmpeg or pass -FfmpegPath.'
    }
    if (-not $OutVideo) {
        throw '-OutVideo is required for -Command record.'
    }

    $hasDda = Test-FfmpegCapability -FfmpegExe $ff -Flag '-filters' -Needle 'ddagrab'
    $hasGfx = Test-FfmpegCapability -FfmpegExe $ff -Flag '-filters' -Needle 'gfxcapture'
    $hasNvenc = Test-FfmpegCapability -FfmpegExe $ff -Flag '-encoders' -Needle 'h264_nvenc'
    $hasX264 = Test-FfmpegCapability -FfmpegExe $ff -Flag '-encoders' -Needle 'libx264'

    $backend = $CaptureBackend
    if ($backend -eq 'auto') {
        if ($CaptureMode -eq 'window' -and $hasGfx) { $backend = 'gfxcapture' }
        elseif ($hasDda) { $backend = 'ddagrab' }
        else { $backend = 'gdigrab' }
    }

    $win = if ($CaptureMode -eq 'window') { Resolve-TargetWindow } else { $null }
    $rect = $null
    $args = New-Object System.Collections.Generic.List[string]
    $args.AddRange([string[]]@('-y', '-v', 'error', '-nostdin'))

    if ($backend -eq 'ddagrab') {
        if ($CaptureMode -eq 'window' -and $win) {
            $eb = $win.ExtendedFrameBounds
            $rx = [Math]::Max(0, $eb.Left - $Margin)
            $ry = [Math]::Max(0, $eb.Top - $Margin)
            $rw = $eb.Width + 2 * $Margin; if ($rw % 2 -ne 0) { $rw++ }
            $rh = $eb.Height + 2 * $Margin; if ($rh % 2 -ne 0) { $rh++ }
            $rect = @($rx, $ry, $rw, $rh)
            $dda = "ddagrab=framerate=${Fps}:offset_x=${rx}:offset_y=${ry}:video_size=${rw}x${rh}:draw_mouse=1"
        } else {
            $dda = "ddagrab=framerate=${Fps}:draw_mouse=1"
        }
        $args.AddRange([string[]]@('-f', 'lavfi', '-i', $dda, '-vf', 'hwdownload,format=bgra,format=yuv420p', '-color_range', 'pc'))
    } elseif ($backend -eq 'gfxcapture') {
        $src = if ($win -and $win.Hwnd -gt 0) {
            "gfxcapture=hwnd=$($win.Hwnd):max_framerate=${Fps}:capture_cursor=1"
        } else {
            "gfxcapture=monitor_idx=0:max_framerate=${Fps}:capture_cursor=1"
        }
        $args.AddRange([string[]]@('-f', 'lavfi', '-i', $src, '-vf', 'hwdownload,format=bgra,format=yuv420p', '-color_range', 'pc'))
    } else {
        $args.AddRange([string[]]@('-f', 'gdigrab', '-framerate', "$Fps", '-draw_mouse', '1'))
        if ($CaptureMode -eq 'window' -and $win) {
            $eb = $win.ExtendedFrameBounds
            $rx = [Math]::Max(0, $eb.Left - $Margin)
            $ry = [Math]::Max(0, $eb.Top - $Margin)
            $rw = $eb.Width + 2 * $Margin; if ($rw % 2 -ne 0) { $rw++ }
            $rh = $eb.Height + 2 * $Margin; if ($rh % 2 -ne 0) { $rh++ }
            $rect = @($rx, $ry, $rw, $rh)
            $args.AddRange([string[]]@('-offset_x', "$rx", '-offset_y', "$ry", '-video_size', "${rw}x${rh}"))
        }
        $args.AddRange([string[]]@('-i', 'desktop', '-pix_fmt', 'yuv420p', '-color_range', 'pc'))
    }

    if ($hasNvenc) {
        $args.AddRange([string[]]@('-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '18'))
    } elseif ($hasX264) {
        $args.AddRange([string[]]@('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18'))
    } else {
        $args.AddRange([string[]]@('-c:v', 'mpeg4', '-q:v', '3'))
    }
    $args.AddRange([string[]]@('-t', ("{0:F2}" -f $DurationSec), $OutVideo))

    $proc = Start-Process -FilePath $ff -ArgumentList $args -NoNewWindow -Wait -PassThru
    $meta = [ordered]@{
        ok                  = ($proc.ExitCode -eq 0 -and (Test-Path -LiteralPath $OutVideo))
        exit_code           = $proc.ExitCode
        backend             = $backend
        fps                 = $Fps
        vfr                 = ($backend -eq 'gfxcapture')
        pts_native_required = ($backend -eq 'gfxcapture')
        capture_rect        = $rect
        video_path          = $OutVideo
        dpi                 = if ($win) { [int]$win.Dpi } else { 96 }
        scale_factor        = if ($win) { [Math]::Round($win.ScaleFactor, 4) } else { 1.0 }
    }
    Set-Content -LiteralPath "$OutVideo.meta.json" -Value ($meta | ConvertTo-Json -Depth 6) -Encoding UTF8
    Write-MqaJsonOutput -Data $meta
}

switch ($Command) {
    'preflight' { Invoke-MqaPreflight }
    'inspect'   { Invoke-MqaInspect }
    'input'     { Invoke-MqaInput }
    'signals'   { Invoke-MqaSignals }
    'sentinel'  { Invoke-MqaSentinel }
    'record'    { Invoke-MqaRecord }
}
