// Windows diagnostics for the beacon dot: "if someone clicked the middle of the dot right now, which
// window would get the click?" Asked every minute, without clicking. When the answer is not the dot,
// the log gets the exact time and which program / window is in the way (and again when it is fixed).
// Uses one small PowerShell process that stays running (Windows' own WindowFromPoint function).
const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class RmDot {
  [StructLayout(LayoutKind.Sequential)] public struct PT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(PT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint f);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public static string Title(IntPtr h) { var s = new StringBuilder(256); GetWindowText(h, s, 256); return s.ToString(); }
  public static string Cls(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
  public static uint Pid(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p; }
}
"@
# physical pixels on every monitor (same as the numbers the app sends)
[void][RmDot]::SetThreadDpiAwarenessContext([IntPtr]::new(-4))
[Console]::Out.WriteLine('{"ready":true}'); [Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null) { break }
  try {
    $a = $line.Split(' ')
    $p = New-Object RmDot+PT
    $p.X = [int]$a[0]; $p.Y = [int]$a[1]
    $dot = [IntPtr]::new([Int64]$a[2])
    $h = [RmDot]::WindowFromPoint($p)
    $root = [RmDot]::GetAncestor($h, 2)
    $r = [ordered]@{ ok = ($root -eq $dot); dotEx = [RmDot]::GetWindowLong($dot, -20); dotVisible = [RmDot]::IsWindowVisible($dot) }
    if (-not $r.ok) {
      $procId = [RmDot]::Pid($root)
      $name = ''
      try { $name = (Get-Process -Id $procId).ProcessName } catch {}
      $r.hit = $root.ToInt64(); $r.title = [RmDot]::Title($root); $r.cls = [RmDot]::Cls($root)
      $r.proc = $name; $r.pid = $procId; $r.ex = [RmDot]::GetWindowLong($root, -20)
    }
    [Console]::Out.WriteLine(($r | ConvertTo-Json -Compress))
  } catch {
    [Console]::Out.WriteLine((@{ err = $_.Exception.Message } | ConvertTo-Json -Compress))
  }
  [Console]::Out.Flush()
}
`

// extended window style flags worth naming in the log
function exFlags(ex) {
  const f = []
  if (ex & 0x8) f.push('topmost')
  if (ex & 0x20) f.push('click-through')
  if (ex & 0x80000) f.push('layered')
  if (ex & 0x8000000) f.push('no-activate')
  return (f.join(',') || 'none') + ' (0x' + (ex >>> 0).toString(16) + ')'
}

// target(): { hwnd: '1234', x, y } in physical pixels, or null to skip this time (dot closed, dragging)
function createBeaconCheck({ log, dir, target, everyMs = 60000 }) {
  if (process.platform !== 'win32') return { stop() {} }
  let ps = null
  let buf = ''
  let pending = false
  let lastKey = null
  let lastOkLog = 0
  let lastDotEx = null
  let restarts = 0
  let stopped = false

  function start() {
    try {
      const file = path.join(dir, 'dot-check.ps1')
      fs.writeFileSync(file, PS_SCRIPT)
      ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { windowsHide: true })
    } catch (e) {
      log('ERROR', 'Dot check could not start: ' + e.message)
      ps = null
      return
    }
    buf = ''
    pending = false
    ps.stdout.setEncoding('utf8')
    ps.stdout.on('data', (d) => {
      buf += d
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (line) onLine(line)
      }
    })
    let errText = ''
    ps.stderr.setEncoding('utf8')
    ps.stderr.on('data', (d) => (errText += d).length > 2000 && (errText = errText.slice(-2000)))
    ps.on('error', (e) => log('ERROR', 'Dot check: ' + e.message))
    ps.on('exit', (code) => {
      ps = null
      if (stopped) return
      log('ERROR', `Dot check stopped (code ${code}) ${errText.trim().slice(0, 300)}`)
      if (++restarts <= 5) setTimeout(start, 30000)
    })
  }

  function onLine(line) {
    let r
    try {
      r = JSON.parse(line)
    } catch {
      return
    }
    if (r.ready) return log('APP', 'Dot check running (every ' + Math.round(everyMs / 1000) + ' s: which window gets a click on the dot)')
    pending = false
    if (r.err) {
      const key = 'err:' + r.err
      if (key !== lastKey) log('ERROR', 'Dot check failed: ' + r.err)
      lastKey = key
      return
    }
    if (lastDotEx !== null && r.dotEx !== lastDotEx) {
      log('APP', `Dot check: the dot's window style changed from ${exFlags(lastDotEx)} to ${exFlags(r.dotEx)}`)
    }
    lastDotEx = r.dotEx
    const key = r.ok ? 'ok' : `${r.hit}|${r.proc}|${r.title}|${r.cls}`
    if (key === lastKey) {
      // once an hour, so a missing line means "the check isn't running" rather than "all fine"
      if (r.ok && Date.now() - lastOkLog > 3600000) {
        lastOkLog = Date.now()
        log('APP', 'Dot check: still OK')
      }
      return
    }
    if (r.ok) lastOkLog = Date.now()
    if (r.ok) {
      log('APP', `Dot check: OK - a click on the dot reaches the dot (dot style ${exFlags(r.dotEx)}, visible ${r.dotVisible})`)
    } else {
      log(
        'ERROR',
        `Dot check: a click on the dot would NOT reach it - it would go to program "${r.proc}" (pid ${r.pid}), ` +
          `window "${r.title}", class "${r.cls}", style ${exFlags(r.ex)}. ` +
          `Dot: style ${exFlags(r.dotEx)}, visible ${r.dotVisible}`,
      )
    }
    lastKey = key
  }

  function check() {
    if (stopped) return
    if (!ps) return
    if (pending) return // previous answer still missing (PowerShell busy) - try next time
    const t = target()
    if (!t) return
    pending = true
    ps.stdin.write(`${Math.round(t.x)} ${Math.round(t.y)} ${t.hwnd}\n`)
  }

  start()
  const timer = setInterval(check, everyMs)
  setTimeout(check, 15000)
  return {
    stop() {
      stopped = true
      clearInterval(timer)
      if (ps) ps.kill()
    },
  }
}

module.exports = { createBeaconCheck, exFlags }
