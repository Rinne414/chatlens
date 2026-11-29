param([Parameter(Mandatory = $true)][string]$JobFile)

# Makes the running QQ download a group's older messages by scrolling that
# group's chat upward (src/server/qq_fill_ops.js starts this and reads its
# lines).
#
# It never uses the real mouse or keyboard and never takes the focus: the
# group is opened with a double-click MESSAGE posted to QQ's own window, the
# chat window that opens is parked past the right edge of the screens, and
# the scrolling is wheel MESSAGES posted to it. How far back it has got is
# read from QQ's accessibility tree (reading does not focus anything). It
# only ever opens, scrolls and closes; it never types and never sends.
#
# A wheel message is only ever posted to a window that is parked off screen:
# Chromium hands a wheel over to whatever window lies under the message's
# screen point, so on screen it would scroll the program the user is in.
#
# Job file (UTF-8 JSON): { groupName, stopFile, maxSeconds }.
# The caller ends the run by creating stopFile. Output lines:
#   progress={"oldest":"昨天 16:48","step":120}
#   result={"status":"stopped"|"stalled"|"timeout"|"qq-not-running"|"no-main-window"|"group-not-found"|"chat-open"|"could-not-open", ...}

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public class QqWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  public struct RECT { public int L, T, R, B; }
  public static string ClassOf(IntPtr h) { var s = new StringBuilder(128); GetClassName(h, s, 128); return s.ToString(); }
  public static string TitleOf(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }
  // Visible or minimized top-level Chromium windows of the given processes.
  public static List<IntPtr> Tops(HashSet<uint> pids) {
    var found = new List<IntPtr>();
    EnumWindows((h, l) => { uint pid; GetWindowThreadProcessId(h, out pid);
      if (pids.Contains(pid) && IsWindowVisible(h) && ClassOf(h) == "Chrome_WidgetWin_1") { found.Add(h); }
      return true; }, IntPtr.Zero);
    return found; }
  public static IntPtr Render(IntPtr top) { IntPtr found = IntPtr.Zero;
    EnumChildWindows(top, (h, l) => { if (ClassOf(h) == "Chrome_RenderWidgetHostHWND") { found = h; return false; } return true; }, IntPtr.Zero);
    return found; }
}
'@

# Per-monitor DPI aware, so every coordinate below is in real pixels, the
# unit the posted mouse messages use.
[void][QqWin]::SetProcessDpiAwarenessContext([IntPtr](-4))

$WM_CLOSE = 0x0010; $WM_MOUSEMOVE = 0x0200; $WM_LBUTTONDOWN = 0x0201; $WM_LBUTTONUP = 0x0202; $WM_LBUTTONDBLCLK = 0x0203; $WM_MOUSEWHEEL = 0x020A
$SW_SHOWNOACTIVATE = 4; $SW_SHOWMINNOACTIVE = 7
$HWND_BOTTOM = [IntPtr]1
$SWP_MOVE_QUIET = 0x0011   # no resize, no activation
$SWP_MOVE_KEEP_ORDER = 0x0015   # the same, and it stays where it is among the windows
$WHEEL_NOTCHES = 30
$STEP_MS = 250
$REPORT_EVERY = 8
$STALL_SECONDS = 25
$LIST_SEARCH_STEPS = 80

$AE = [System.Windows.Automation.AutomationElement]
$Scope = [System.Windows.Automation.TreeScope]
$Walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$TextCondition = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)

function Write-Line([string]$kind, $data) {
  [Console]::Out.WriteLine("$kind=" + ($data | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}

function Send-Result([string]$status, [hashtable]$extra = @{}) {
  Write-Line "result" (@{ status = $status } + $extra)
}

function Get-PointParam([int]$x, [int]$y) { [IntPtr]((($y -band 0xFFFF) -shl 16) -bor ($x -band 0xFFFF)) }

function Send-Wheel([IntPtr]$render, [int]$screenX, [int]$screenY, [int]$notches) {
  [void][QqWin]::PostMessage($render, $WM_MOUSEWHEEL, [IntPtr]((120 * $notches) -shl 16), (Get-PointParam $screenX $screenY))
}

# "萌萌人保护协…" (a title or a clipped row) against the full group name.
function Test-NameMatch([string]$shown, [string]$name) {
  $clean = $shown.Trim().TrimEnd([char]0x2026).Trim()
  if ($clean.Length -eq 0) { return $false }
  if ($clean -eq $name) { return $true }
  return ($clean.Length -ge 2 -and $name.StartsWith($clean))
}

# The row of the conversation list whose first text is the group's name, or $null.
function Find-GroupRow($list, [string]$name) {
  $row = $Walker.GetFirstChild($list)
  $partial = $null
  while ($null -ne $row) {
    if ($row.Current.ClassName -like "recent-contact-item*" -and -not $row.Current.IsOffscreen) {
      $first = $row.FindFirst($Scope::Descendants, $TextCondition)
      if ($null -ne $first) {
        $shown = [string]$first.Current.Name
        if ($shown -eq $name) { return $row }
        if ($null -eq $partial -and (Test-NameMatch $shown $name)) { $partial = $row }
      }
    }
    $row = $Walker.GetNextSibling($row)
  }
  return $partial
}

function Get-OldestStamp($messages) {
  $stamp = $messages.FindFirst($Scope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($AE::ClassNameProperty, "message__timestamp no-copy")))
  if ($null -eq $stamp) { return "" }
  $text = $stamp.FindFirst($Scope::Descendants, $TextCondition)
  if ($null -eq $text) { return "" }
  return [string]$text.Current.Name
}

$job = Get-Content -LiteralPath $JobFile -Raw -Encoding UTF8 | ConvertFrom-Json
$groupName = [string]$job.groupName
$stopFile = [string]$job.stopFile
$deadline = (Get-Date).AddSeconds([int]$job.maxSeconds)

$processes = @(Get-Process QQ -ErrorAction SilentlyContinue)
if ($processes.Count -eq 0) { Send-Result "qq-not-running"; exit 0 }
$pids = New-Object 'System.Collections.Generic.HashSet[uint32]'
$processes | ForEach-Object { [void]$pids.Add([uint32]$_.Id) }

# The main window holds the conversation list and no chat. A chat window
# (one group, or several merged as tabs) has a short conversation list of its
# own beside the messages, so the list alone does not tell them apart.
$main = [IntPtr]::Zero; $list = $null; $chatWindowOpen = $false
$tops = [QqWin]::Tops($pids)
$listCondition = New-Object System.Windows.Automation.PropertyCondition($AE::ClassNameProperty, "q-scroll-view scroll-view--memory scroll-view--show-scrollbar recent-contact-list recent-contact-default-theme-list")
$messagesCondition = New-Object System.Windows.Automation.PropertyCondition($AE::AutomationIdProperty, "ml-root")
foreach ($top in $tops) {
  $element = $AE::FromHandle($top)
  if ($null -ne $element.FindFirst($Scope::Descendants, $messagesCondition)) { $chatWindowOpen = $true; continue }
  $found = $element.FindFirst($Scope::Descendants, $listCondition)
  if ($null -ne $found -and $main -eq [IntPtr]::Zero) { $main = $top; $list = $found }
}
# A chat window the user has open is theirs. With one open, QQ may also put
# the group in it as a tab instead of a window of its own, which could not be
# parked off screen: leave everything as it is.
if ($chatWindowOpen) { Send-Result "chat-open"; exit 0 }
if ($main -eq [IntPtr]::Zero) { Send-Result "no-main-window"; exit 0 }

$offscreenX = [QqWin]::GetSystemMetrics(76) + [QqWin]::GetSystemMetrics(78) + 200
$mainWasMinimized = [QqWin]::IsIconic($main)
$mainParked = $false
$mainRect = New-Object QqWin+RECT
$chat = [IntPtr]::Zero
$scroll = $null; $listStartPercent = 0; $listX = 0; $listY = 0
$renderRect = New-Object QqWin+RECT
$listNotchesDown = 0
$status = "could-not-open"
$oldest = ""
$step = 0

try {
  $mainRender = [QqWin]::Render($main)
  $scroll = $list.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern)
  $listStartPercent = [math]::Max(0, $scroll.Current.VerticalScrollPercent)
  $row = if ($mainWasMinimized) { $null } else { Find-GroupRow $list $groupName }
  if ($null -eq $row) {
    # The list has to be scrolled (or the window is minimized): park the main
    # window off screen for these seconds, without the focus.
    if ($mainWasMinimized) { [void][QqWin]::ShowWindow($main, $SW_SHOWNOACTIVATE) }
    [void][QqWin]::GetWindowRect($main, [ref]$mainRect)
    [void][QqWin]::SetWindowPos($main, [IntPtr]::Zero, $offscreenX, 100, 0, 0, $SWP_MOVE_KEEP_ORDER)
    $mainParked = $true
    Start-Sleep -Milliseconds 600
    $row = Find-GroupRow $list $groupName
  }
  [void][QqWin]::GetWindowRect($mainRender, [ref]$renderRect)
  $listBox = $list.Current.BoundingRectangle
  $listX = [int]($listBox.X + $listBox.Width / 2); $listY = [int]($listBox.Y + $listBox.Height / 2)
  $listHover = Get-PointParam ($listX - $renderRect.L) ($listY - $renderRect.T)
  while ($null -eq $row -and $listNotchesDown -lt $LIST_SEARCH_STEPS * 3 -and $scroll.Current.VerticalScrollPercent -lt 99.5) {
    [void][QqWin]::PostMessage($mainRender, $WM_MOUSEMOVE, [IntPtr]0, $listHover)
    Send-Wheel $mainRender $listX $listY (-3)
    $listNotchesDown += 3
    Start-Sleep -Milliseconds 250
    $row = Find-GroupRow $list $groupName
  }
  if ($null -eq $row) {
    $status = "group-not-found"
  } else {
    $before = New-Object 'System.Collections.Generic.HashSet[IntPtr]'
    [QqWin]::Tops($pids) | ForEach-Object { [void]$before.Add($_) }
    $box = $row.Current.BoundingRectangle
    $point = Get-PointParam ([int]($box.X + $box.Width / 2) - $renderRect.L) ([int]($box.Y + $box.Height / 2) - $renderRect.T)
    [void][QqWin]::PostMessage($mainRender, $WM_MOUSEMOVE, [IntPtr]0, $point)
    [void][QqWin]::PostMessage($mainRender, $WM_LBUTTONDOWN, [IntPtr]1, $point)
    [void][QqWin]::PostMessage($mainRender, $WM_LBUTTONUP, [IntPtr]0, $point)
    [void][QqWin]::PostMessage($mainRender, $WM_LBUTTONDBLCLK, [IntPtr]1, $point)
    [void][QqWin]::PostMessage($mainRender, $WM_LBUTTONUP, [IntPtr]0, $point)
    # The chat window: park it the moment it shows.
    for ($wait = 0; $wait -lt 80 -and $chat -eq [IntPtr]::Zero; $wait += 1) {
      Start-Sleep -Milliseconds 75
      foreach ($top in [QqWin]::Tops($pids)) { if (-not $before.Contains($top)) { $chat = $top; break } }
    }
    if ($chat -ne [IntPtr]::Zero) {
      [void][QqWin]::SetWindowPos($chat, $HWND_BOTTOM, $offscreenX, 100, 0, 0, $SWP_MOVE_QUIET)
      $messages = $null
      for ($wait = 0; $wait -lt 40 -and $null -eq $messages; $wait += 1) {
        Start-Sleep -Milliseconds 250
        $messages = $AE::FromHandle($chat).FindFirst($Scope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($AE::AutomationIdProperty, "ml-root")))
      }
      if ($null -ne $messages) {
        $chatRender = [QqWin]::Render($chat)
        $chatRect = New-Object QqWin+RECT
        [void][QqWin]::GetWindowRect($chat, [ref]$chatRect)
        $chatX = [int](($chatRect.L + $chatRect.R) / 2); $chatY = [int](($chatRect.T + $chatRect.B) / 2)
        # Chromium sends a wheel to what it believes the pointer is over: tell it.
        $hover = Get-PointParam ([int](($chatRect.R - $chatRect.L) / 2)) ([int](($chatRect.B - $chatRect.T) / 2))
        $lastChange = Get-Date
        $status = ""
        while ($status -eq "") {
          if (Test-Path -LiteralPath $stopFile) { $status = "stopped"; break }
          if ((Get-Date) -gt $deadline) { $status = "timeout"; break }
          if (-not [QqWin]::IsWindow($chat)) { $status = "window-closed"; break }
          # Again before every wheel: with the real pointer elsewhere, QQ forgets it.
          [void][QqWin]::PostMessage($chatRender, $WM_MOUSEMOVE, [IntPtr]0, $hover)
          Send-Wheel $chatRender $chatX $chatY $WHEEL_NOTCHES
          $step += 1
          Start-Sleep -Milliseconds $STEP_MS
          if ($step % $REPORT_EVERY -eq 0) {
            $now = Get-OldestStamp $messages
            if ($now -ne $oldest) { $oldest = $now; $lastChange = Get-Date }
            Write-Line "progress" @{ oldest = $oldest; step = $step }
            if (((Get-Date) - $lastChange).TotalSeconds -gt $STALL_SECONDS) { $status = "stalled" }
          }
        }
      }
    }
  }
} finally {
  if ($chat -ne [IntPtr]::Zero -and [QqWin]::IsWindow($chat)) { [void][QqWin]::PostMessage($chat, $WM_CLOSE, [IntPtr]0, [IntPtr]0) }
  if ($mainParked) {
    # Put the conversation list back where the user had it, then the window.
    $render = [QqWin]::Render($main)
    $listHover = Get-PointParam ($listX - $renderRect.L) ($listY - $renderRect.T)
    for ($back = 0; $back -lt 80 -and $listNotchesDown -gt 0 -and $scroll.Current.VerticalScrollPercent -gt $listStartPercent + 0.2; $back += 1) {
      [void][QqWin]::PostMessage($render, $WM_MOUSEMOVE, [IntPtr]0, $listHover)
      Send-Wheel $render $listX $listY 6
      Start-Sleep -Milliseconds 120
    }
    [void][QqWin]::SetWindowPos($main, [IntPtr]::Zero, $mainRect.L, $mainRect.T, 0, 0, $SWP_MOVE_KEEP_ORDER)
    if ($mainWasMinimized) { [void][QqWin]::ShowWindow($main, $SW_SHOWMINNOACTIVE) }
  }
}
Send-Result $status @{ oldest = $oldest; step = $step }
