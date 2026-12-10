// Beacon dot: a tiny separate always-on-top window the user places next to the guest's video.
// Calm when everything is fine (steady dot), flashing when the app needs attention.
// The size never changes by itself (only with the slider in settings): a growing dot could cover parts of the
// screen that are being recorded.
// Drag = move, click = bring the main window to the front. Size: slider in ⚙ settings only.
const { BrowserWindow, ipcMain, screen } = require('electron')
const path = require('path')

const MIN_SIZE = 14
const MAX_SIZE = 96

function createBeacon({ getSettings, saveSettings, layoutKey, log, diag, onClick, onSizeChanged }) {
  let bw = null
  let level = null
  let drag = null // { startCursor, startPos, moved, timer }

  const size = () => Math.max(MIN_SIZE, Math.min(MAX_SIZE, Number(getSettings().beaconSize) || 28))

  // saved centre point for the current monitor setup, if it is on a connected screen
  function savedCenter() {
    const c = (getSettings().beaconByLayout || {})[layoutKey()]
    if (!c) return null
    const ok = screen.getAllDisplays().some((d) => {
      const a = d.bounds
      return c.x >= a.x && c.x < a.x + a.width && c.y >= a.y && c.y < a.y + a.height
    })
    return ok ? c : null
  }
  function defaultCenter() {
    const a = screen.getPrimaryDisplay().workArea
    return { x: a.x + Math.round(a.width / 2), y: a.y + 60 }
  }
  function center() {
    const b = bw.getBounds()
    return { x: b.x + Math.round(b.width / 2), y: b.y + Math.round(b.height / 2) }
  }
  // The dot is only ever moved by the user: dragging, changing its size, or a monitor being plugged
  // in / out. Nothing else touches its position (an automatic "size correction" used to shift it a few
  // pixels on monitors with different scaling). Any move we didn't make is written to the log.
  let selfMove = false
  function setBoundsSelf(b) {
    selfMove = true
    bw.setBounds(b)
    setTimeout(() => (selfMove = false), 300)
  }
  function place(c) {
    const s = size()
    setBoundsSelf({ x: Math.round(c.x - s / 2), y: Math.round(c.y - s / 2), width: s, height: s })
  }
  function saveCenter() {
    getSettings().beaconByLayout = getSettings().beaconByLayout || {}
    delete getSettings().beaconByLayout[layoutKey()]
    getSettings().beaconByLayout[layoutKey()] = center()
    const keys = Object.keys(getSettings().beaconByLayout)
    for (const k of keys.slice(0, Math.max(0, keys.length - 10))) delete getSettings().beaconByLayout[k]
    saveSettings()
  }

  function open(keepCenter) {
    if (bw && !bw.isDestroyed()) return
    const s = size()
    const c = keepCenter || savedCenter() || defaultCenter()
    bw = new BrowserWindow({
      x: Math.round(c.x - s / 2),
      y: Math.round(c.y - s / 2),
      width: s,
      height: s,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      movable: false, // we move it ourselves (so a click still works)
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false, // never takes keyboard focus away from Zoom
      alwaysOnTop: true,
      show: false,
      title: 'Recording Monitor beacon',
      acceptFirstMouse: true,
      webPreferences: {
        preload: path.join(__dirname, 'beacon-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    })
    bw.setAlwaysOnTop(true, 'screen-saver') // above Zoom, also above its full-screen window
    if (process.platform === 'darwin') bw.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    bw.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    bw.webContents.on('will-navigate', (e) => e.preventDefault())
    bw.loadFile(path.join(__dirname, 'renderer', 'beacon.html'))
    // Windows converts the start position with the main monitor's scaling, so on a monitor with
    // different scaling a new window lands a few pixels off - put it exactly where it belongs first
    bw.once('ready-to-show', () => {
      place(c)
      bw.showInactive()
    })
    bw.webContents.on('did-finish-load', () => level && bw.webContents.send('beacon', { level }))
    // some systems drop "always on top" after other windows go full screen - re-assert it now and then
    const keepOnTop = setInterval(() => {
      if (!bw || bw.isDestroyed()) return clearInterval(keepOnTop)
      if (!bw.isAlwaysOnTop()) {
        log('APP', 'Beacon dot had lost "always on top" - set again')
        bw.setAlwaysOnTop(true, 'screen-saver')
      }
      bw.moveTop() // only the stacking order, never the position
    }, 5000)
    bw.on('move', () => {
      if (!drag && !selfMove) log('APP', 'Beacon dot was moved by the system to ' + JSON.stringify(bw.getBounds()))
    })
    // Self-healing: if the dot's page crashes or stops answering, it is reloaded / re-created
    // (an unresponsive page can't receive mouse clicks, so the dot could no longer be moved)
    const myBw = bw
    let lastPong = Date.now()
    myBw.webContents.on('ipc-message', (_e, ch) => {
      if (ch === 'beacon:pong') lastPong = Date.now()
    })
    const health = setInterval(() => {
      if (myBw.isDestroyed()) return clearInterval(health)
      if (Date.now() - lastPong > 45000) {
        log('ERROR', `Beacon dot not responding for ${Math.round((Date.now() - lastPong) / 1000)} s - replacing it with a new one`)
        clearInterval(health)
        // a frozen page can't even reload, so the window is replaced (same place, same size)
        if (myBw === bw) {
          close()
          open()
        }
      } else myBw.webContents.send('beacon:ping')
    }, 15000)
    myBw.webContents.on('render-process-gone', (_e, d) => {
      log('ERROR', 'Beacon dot page gone: ' + d.reason + ' - re-creating it')
      endDrag(false)
      setTimeout(() => {
        if (myBw === bw) {
          close()
          open()
        }
      }, 1000)
    })
    // --- diagnostics for "the dot can't be moved" (Windows, overnight) ---
    for (const ev of ['show', 'hide', 'minimize', 'restore']) myBw.on(ev, () => diag() && log('APP', 'Beacon dot window: ' + ev))
    // what Chromium hands to the dot's page (separates "click never arrived" from "page ignored it")
    let lastHeldMove = 0
    myBw.webContents.on('input-event', (_e, ie) => {
      if (!diag()) return
      if (ie.type === 'mouseDown' || ie.type === 'mouseUp') {
        log('APP', `Dot input (Chromium): ${ie.type} button=${ie.button} clicks=${ie.clickCount} mods=${(ie.modifiers || []).join('+') || 'none'}`)
      } else if (ie.type === 'mouseMove' && !drag && (ie.modifiers || []).includes('leftbuttondown') && Date.now() - lastHeldMove > 60000) {
        lastHeldMove = Date.now()
        log('APP', 'Dot input (Chromium): mouse move with the left button held, but no drag is running')
      }
    })
    myBw.webContents.on('ipc-message', (_e, ch, st) => {
      if (ch !== 'beacon:state') return
      const all = { ...st, drag: !!drag, visible: myBw.isVisible(), onTop: myBw.isAlwaysOnTop() }
      const key = JSON.stringify({ ...all, lastDown: undefined, lastUp: undefined })
      if (key !== lastStateKey || stateWhy !== 'every 10 min' || Date.now() - lastStateLog > 3600000) {
        log('APP', `Beacon dot state (${stateWhy}): ` + JSON.stringify(all))
        lastStateKey = key
        lastStateLog = Date.now()
      }
    })
    const stateTimer = setInterval(() => {
      if (myBw.isDestroyed()) return clearInterval(stateTimer)
      requestState('every 10 min')
    }, 10 * 60 * 1000)
    myBw.webContents.on('unresponsive', () => log('ERROR', 'Beacon dot page not responding'))
    myBw.webContents.on('responsive', () => log('APP', 'Beacon dot page responding again'))
    bw.on('closed', () => {
      clearInterval(keepOnTop)
      clearInterval(health)
      if (bw === myBw) bw = null
    })
    log('APP', 'Beacon dot shown')
  }

  function close() {
    endDrag(false)
    if (bw && !bw.isDestroyed()) bw.destroy()
    bw = null
  }

  function update(newLevel) {
    if (newLevel === level) return
    level = newLevel
    if (!bw || bw.isDestroyed()) return
    bw.webContents.send('beacon', { level })
  }

  // --- mouse: drag to move, click to show the app ---
  const fromBeacon = (e) => bw && !bw.isDestroyed() && e.sender === bw.webContents
  let lastStateKey = null
  let repairAfterDrag = false
  let lastStateLog = 0
  let stateWhy = ''
  // ask the dot's page for its state; logged when it changed (or always, for a named reason)
  function requestState(why) {
    if (!diag() || !bw || bw.isDestroyed()) return
    stateWhy = why
    bw.webContents.send('beacon:state?')
  }
  ipcMain.on('beacon:diag', (e, text) => {
    if (fromBeacon(e) && diag()) log('APP', 'Dot page: ' + text)
  })
  ipcMain.on('beacon:dump', (e, why, history, st) => {
    if (!fromBeacon(e) || !diag()) return
    log('APP', `Beacon dot history (${why}): state ${JSON.stringify({ ...st, drag: !!drag })} | last events: ${history || '(none)'}`)
  })
  // write the dot's history to the log, then close it (dot switched off in settings)
  function dumpThenClose() {
    if (!bw || bw.isDestroyed()) return close()
    const w = bw
    w.webContents.send('beacon:dump?', 'dot switched off')
    setTimeout(() => {
      if (w === bw) close()
    }, 300)
  }
  // offX/offY: where inside the dot the mouse was pressed. While dragging, the dot is placed at
  // "mouse position minus that offset" - no reading back of the window position, so no drift or jumps.
  ipcMain.on('beacon:down', (e, offX, offY, via, history) => {
    if (!fromBeacon(e)) return
    if (via && via !== 'pointerdown') {
      log('ERROR', `Beacon dot press arrived only as "${via}" - pointerdown missing (the dot is moved anyway, and gets a fresh window afterwards).${diag() ? ' Last events: ' + (history || '(none)') : ''}`)
      repairAfterDrag = true
    } else log('APP', 'Beacon dot pressed')
    endDrag(false) // a previous drag whose "button released" never arrived
    const ox = Math.round(Number(offX) || 0), oy = Math.round(Number(offY) || 0)
    drag = { startCursor: screen.getCursorScreenPoint(), off: { x: ox, y: oy }, moved: false, started: Date.now() }
    // follow the mouse while the button is held (polling works even when the mouse is outside the dot)
    drag.timer = setInterval(() => {
      if (!drag || !bw || bw.isDestroyed()) return
      // safety: a drag can't last forever (if the release got lost, the dot would follow the mouse)
      if (Date.now() - drag.started > 30000) {
        log('APP', 'Beacon drag ended after 30 s (mouse release not received)')
        return endDrag(true)
      }
      const p = screen.getCursorScreenPoint()
      const dx = p.x - drag.startCursor.x, dy = p.y - drag.startCursor.y
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return
      drag.moved = true
      // always give the size too: Windows rescales a window that crosses to a monitor with a
      // different scaling (125 %, 150 % ...), which made the dot grow on every crossing
      bw.setBounds({ x: p.x - drag.off.x, y: p.y - drag.off.y, width: size(), height: size() })
    }, 16)
  })
  ipcMain.on('beacon:up', (e) => {
    if (!fromBeacon(e) || !drag) return
    const moved = drag.moved
    endDrag(true)
    if (!moved) {
      log('APP', 'Beacon dot clicked (not moved)')
      onClick()
    }
    // the press came in the unusual way (Windows lost it, e.g. after the screen saver): a fresh dot
    // window (same place, same size) makes the next clicks work normally again
    if (repairAfterDrag) {
      repairAfterDrag = false
      setTimeout(() => renew('press was lost by Windows'), 200)
    }
  })
  // diagnostics: does the mouse reach the dot at all? (logged at most once a minute)
  let lastHoverLog = 0
  ipcMain.on('beacon:hover', (e, buttons) => {
    if (!fromBeacon(e) || !diag() || Date.now() - lastHoverLog < 60000) return
    lastHoverLog = Date.now()
    log('APP', `Mouse over the beacon dot (buttons=${buttons})`)
  })
  // stop following the mouse; save the new place if the dot was moved
  function endDrag(save) {
    if (!drag) return
    clearInterval(drag.timer)
    const moved = drag.moved
    drag = null
    if (save && moved && bw && !bw.isDestroyed()) {
      saveCenter()
      log('APP', 'Beacon dot moved to ' + JSON.stringify(center()))
    }
  }
  // new size - only from the slider in settings (no mouse wheel: it could change by accident);
  // the dot keeps its centre
  function setSize(n) {
    n = Math.max(MIN_SIZE, Math.min(MAX_SIZE, Math.round(Number(n) || 28)))
    if (n === size()) return
    getSettings().beaconSize = n
    if (bw && !bw.isDestroyed()) place(center())
    saveSettings()
    if (onSizeChanged) onSizeChanged()
  }

  // Replace the dot's window with a fresh one at exactly the same place and size. Used after the
  // computer wakes up / is unlocked / a monitor comes or goes, and during idle housekeeping: on Windows
  // the dot could stay visible but stop receiving mouse clicks after a long time.
  function renew(reason) {
    if (!bw || bw.isDestroyed() || drag) return false
    const c = center()
    const visible = screen.getAllDisplays().some((d) => {
      const a = d.bounds
      return c.x >= a.x && c.x < a.x + a.width && c.y >= a.y && c.y < a.y + a.height
    })
    log('APP', 'Beacon dot renewed (' + reason + ')')
    close()
    open(visible ? c : null)
    return true
  }

  // monitor setup changed: move to the position saved for the new setup
  function onDisplaysChanged() {
    if (!bw || bw.isDestroyed()) return
    setTimeout(() => {
      if (!bw || bw.isDestroyed()) return
      const c = savedCenter()
      if (c) place(c)
      else {
        const cur = center()
        const visible = screen.getAllDisplays().some((d) => {
          const a = d.bounds
          return cur.x >= a.x && cur.x < a.x + a.width && cur.y >= a.y && cur.y < a.y + a.height
        })
        if (!visible) place(defaultCenter())
      }
    }, 1200)
  }

  return { pid: () => (bw && !bw.isDestroyed() ? bw.webContents.getOSProcessId() : -1), bounds: () => (bw && !bw.isDestroyed() ? bw.getBounds() : null),
    // the dot's native window id (for the Windows dot check), as a decimal string
    hwnd: () => {
      if (!bw || bw.isDestroyed()) return null
      const b = bw.getNativeWindowHandle()
      return b.length >= 8 ? b.readBigUInt64LE(0).toString() : String(b.readUInt32LE(0))
    },
    dragging: () => !!drag,
    requestState,
    dumpThenClose,
    open, close, renew, update, setSize, onDisplaysChanged, isOpen: () => !!(bw && !bw.isDestroyed()) }
}

module.exports = { createBeacon }
