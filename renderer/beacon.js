// Beacon dot page: show the status colour, pass mouse actions to the main process.
// Also keeps a short history of mouse events and reports anything unusual, so the log can show why
// the dot might stop reacting to clicks (seen on Windows after a night).
window.beacon.onStatus((s) => {
  document.body.className = s.level
})
window.beacon.onPing()

// --- history of the last 60 mouse events (written to the log on right-click / dot switched off) ---
const hist = []
function rec(e) {
  const t = new Date().toTimeString().slice(0, 8)
  hist.push(`${t} ${e.type} button=${e.button} buttons=${e.buttons}${e.pointerId != null ? ' id=' + e.pointerId : ''}`)
  if (hist.length > 60) hist.shift()
}
let lastButtons = 0
let lastPointerId = null
let dragging = false
let lastDownAt = 0
let lastUpAt = 0

// --- press: start a drag. Normally from pointerdown; mousedown is a backup (Chromium can stop sending
// pointerdown if it believes a button is still held). Whichever comes first wins. ---
let lastDown = 0
function down(e, via) {
  if (via !== 'pointermove' && e.button !== 0) return // a mouse move has no button number
  if (Date.now() - lastDown < 300) return // pointerdown and mousedown come for the same press
  lastDown = Date.now()
  lastDownAt = Date.now()
  dragging = true
  if (e.pointerId != null) {
    try {
      document.body.setPointerCapture(e.pointerId) // "released" arrives even outside the dot
    } catch {}
  }
  window.beacon.down(e.clientX, e.clientY, via, via === 'pointerdown' ? '' : hist.join(' | '))
}
let lastUp = 0
function up() {
  // pointerup, mouseup and lostpointercapture all come for one release - send it once
  if (Date.now() - lastUp < 100) return
  lastUp = Date.now()
  lastUpAt = Date.now()
  dragging = false
  window.beacon.up()
}

function onPress(e) {
  rec(e)
  lastButtons = e.buttons
  if (e.pointerId != null) lastPointerId = e.pointerId
  window.beacon.diag(`${e.type} button=${e.button} buttons=${e.buttons}`)
}
document.addEventListener('pointerdown', (e) => {
  onPress(e)
  down(e, 'pointerdown')
})
document.addEventListener('mousedown', (e) => {
  onPress(e)
  down(e, 'mousedown')
})
for (const type of ['pointerup', 'mouseup']) {
  document.addEventListener(type, (e) => {
    onPress(e)
    if (e.button === 0) up()
  })
}
for (const type of ['pointercancel', 'lostpointercapture']) {
  document.addEventListener(type, (e) => {
    onPress(e)
    up()
  })
}
document.addEventListener('gotpointercapture', rec)

// right-click: write the history and the current state to the log (diagnostics, no menu)
document.addEventListener('contextmenu', (e) => {
  e.preventDefault()
  rec(e)
  window.beacon.dump('right-click', hist.join(' | '), state())
})

// --- mouse over the dot: reported at most every 10 s (the app logs it at most once a minute) ---
let lastHover = 0
let lastHeld = 0
// buttons seen on the previous mouse move inside the dot (null = mouse just came in)
let prevMoveButtons = null
function move(e) {
  // Windows, after the screen saver: the "button pressed" event can get lost, while mouse moves
  // still say the left button is held. A change from "not held" to "held" while the mouse is over
  // the dot is then the press. (Coming in from outside with the button already held - e.g. dragging
  // another window across the dot - does NOT count: prevMoveButtons is null then.)
  if (e.type === 'pointermove' && !dragging && e.buttons & 1 && prevMoveButtons === 0) {
    rec(e)
    down(e, 'pointermove')
  }
  // a move without the button while we think a drag runs: the release got lost - end it
  if (e.type === 'pointermove' && dragging && !(e.buttons & 1) && Date.now() - lastDownAt > 300) {
    rec(e)
    up()
  }
  prevMoveButtons = e.buttons
  lastButtons = e.buttons
  if (e.type === 'pointermove' && Math.random() < 0.2) rec(e) // a sample is enough for the history
  // left button "held" while no drag is running: the state that can block new presses
  if (e.buttons & 1 && !dragging && Date.now() - lastHeld > 60000) {
    lastHeld = Date.now()
    rec(e)
    window.beacon.diag(`mouse moves over the dot with the left button held (buttons=${e.buttons}) but no drag is running`)
  }
  if (Date.now() - lastHover < 10000) return
  lastHover = Date.now()
  window.beacon.hover(e.buttons)
}
document.addEventListener('pointerenter', move, true)
document.addEventListener('pointermove', move)
document.addEventListener('pointerleave', () => (prevMoveButtons = null), true)
document.addEventListener('mouseleave', () => (prevMoveButtons = null))

// --- state for the app's 10-minute check / visibility and focus changes ---
function state() {
  let capture = false
  try {
    capture = lastPointerId != null && document.body.hasPointerCapture(lastPointerId)
  } catch {}
  return {
    visibility: document.visibilityState,
    focus: document.hasFocus(),
    buttons: lastButtons,
    capture,
    dragging,
    lastDown: lastDownAt ? new Date(lastDownAt).toTimeString().slice(0, 8) : '-',
    lastUp: lastUpAt ? new Date(lastUpAt).toTimeString().slice(0, 8) : '-',
  }
}
window.beacon.onStateRequest(state)
window.beacon.onDumpRequest((why) => window.beacon.dump(why, hist.join(' | '), state()))
document.addEventListener('visibilitychange', () => window.beacon.diag('page visibility: ' + document.visibilityState))
