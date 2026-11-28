import { RaceSound } from "./sound.js";

const $ = (id) => document.getElementById(id);

const TYRES = {
  SOFT: { letter: "S", color: "#ff5a52" },
  MEDIUM: { letter: "M", color: "#ffd100" },
  HARD: { letter: "H", color: "#f6f4ee" },
  INTERMEDIATE: { letter: "I", color: "#45d07a" },
  WET: { letter: "W", color: "#5aa9ff" },
  UNKNOWN: { letter: "?", color: "#a3a6a9" },
};

const FILTERS = [
  { id: "key", label: "Key", empty: "No key moments in this race.", match: (m) => m.major },
  { id: "strategy", label: "Strategy", empty: "No undercuts or overcuts passed the checks in this race.", match: (m) => m.kind === "undercut" || m.kind === "overcut" },
  { id: "pass", label: "Passes", empty: "No on-track passes passed the checks in this race.", match: (m) => m.kind === "pass" },
  { id: "radio", label: "Radio", empty: "No team radio is available for this race.", match: (m) => m.kind === "radio" },
  { id: "all", label: "All", empty: "No moments found in this race.", match: () => true },
];

const STATUS_LABELS = { SC: "Safety car", VSC: "Virtual safety car", RED: "Red flag" };
const STATUS_STARTS = { SC: "Safety car deployed", VSC: "Virtual safety car deployed", RED: "Red flag, session suspended" };
const COLUMNS_WIDE = ["x", "y", "spd"];
const COLUMNS_NARROW = ["thr", "brk", "gear", "drs"];

const INK = "#ffffff";
const ASPHALT = "#11131a";
const TRACK_EDGE = "#ffffff";
const TRACK_SURFACE = "#3a3e4d";
const FLAG = "#ffd100";
const LAMP = "#ff2018";
const DARK_INK = "#0d0e12";
const FONT = "Saira, system-ui, sans-serif";

const PANEL_TICK_MS = 150;
const MOMENT_LEAD_IN = 8;
const MAX_FRAME_SECONDS = 0.25;
const LAMP_GAP_MS = 1000;
const MIN_HOLD_MS = 200;
const MAX_HOLD_MS = 3000;
const REACTION_WINDOW_MS = 1500;
const REACTION_SHOWN_MS = 5000;
const CAMERAS = ["overview", "chase", "onboard", "trackside", "helicopter"];
const ENGINE_MAX_SPEED = 2;
const OVERLAY_WIDTH = 900;
const CAPTION_MS = 4500;
const RACE_CONTROL_MS = 5000;
const POSITION_FLASH_MS = 2400;
const ROW_SLIDE_MS = 420;
const REDUCED_MOTION = window.matchMedia("(prefers-reduced-motion: reduce)");
const MULTIVIEW_WIDTH = window.matchMedia("(min-width: 1100px)");
const BATTLE_TREND_SECONDS = 20;
const BATTLE_TREND_MIN = 0.15;
const FASTEST_LAP_FLOOR = 0.85;
const DEFAULT_PIT_LANE = 24;
const PIT_CAPTION_POSITIONS = 10;
// Early laps set a new best almost every time round, so those stay quiet.
const FASTEST_LAP_QUIET_LAPS = 3;

const state = {
  races: [],
  race: null,
  t: 0,
  playing: false,
  speed: 4,
  selected: [],
  filter: "key",
  gapMode: "interval",
  showAllLabels: true,
  view: "3d",
  multiview: false,
  camera: "chase",
  storyOpen: false,
  lastFrame: 0,
  lastPanels: 0,
  start: null,
};

let trackView = null;
let gapSeries = null;
let loadToken = 0;
let view3d = null;
let lastStatus = null;
const sound = new RaceSound();

// Picks black or white text, whichever reads better on a team colour.
function inkOn(hex) {
  const value = parseInt(hex.slice(1), 16);
  const channel = (shift) => {
    const c = ((value >> shift) & 255) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0);
  return light > 0.27 ? DARK_INK : "#ffffff";
}

function formatClock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const pad = (n) => String(n).padStart(2, "0");
  return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}

function lastIndexAtOrBefore(values, t) {
  let low = 0;
  let high = values.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (values[mid] <= t) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

function positionAt(driver, t) {
  const index = lastIndexAtOrBefore(driver.posTimes, t);
  return index >= 0 ? driver.pos[index][1] : 99;
}

function lapAt(driver, t) {
  return Math.max(lastIndexAtOrBefore(driver.laps, t) + 1, 1);
}

// Any one driver can have gaps in their lap data, so the race lap is the furthest anyone has reached.
function raceLap(t) {
  return Math.max(...state.race.drivers.map((driver) => lapAt(driver, t)));
}

function tyreAt(driver, t) {
  const lap = lapAt(driver, t);
  let current = null;
  for (const stint of driver.stints) {
    if (stint.from <= lap) current = stint;
  }
  if (!current) return { ...TYRES.UNKNOWN, compound: "UNKNOWN", age: 0, name: "unknown" };
  const tyre = TYRES[current.compound] ?? TYRES.UNKNOWN;
  return { ...tyre, compound: current.compound, age: current.age + lap - current.from, name: current.compound.toLowerCase() };
}

function gapAt(driver, t) {
  return driver.gaps[Math.floor(t / state.race.gapStep)] ?? null;
}

function isOut(driver, t) {
  return driver.retired_at !== null && t >= driver.retired_at;
}

function inPit(driver, t) {
  return driver.pits.some((stop) => t >= stop.t && t <= stop.t + (stop.lane ?? DEFAULT_PIT_LANE));
}

function statusAt(t) {
  return state.race.status.find((period) => t >= period.start && t <= period.end) ?? null;
}

// Catmull-Rom through the 1 Hz samples, so cars flow through corners instead of cutting straight lines.
function curve(values, index, last, blend) {
  const p0 = values[Math.max(index - 1, 0)];
  const p1 = values[index];
  const p2 = values[Math.min(index + 1, last)];
  const p3 = values[Math.min(index + 2, last)];
  const a = 2 * p1;
  const b = p2 - p0;
  const c = 2 * p0 - 5 * p1 + 4 * p2 - p3;
  const d = 3 * p1 - p0 - 3 * p2 + p3;
  return {
    value: 0.5 * (a + b * blend + c * blend * blend + d * blend * blend * blend),
    slope: 0.5 * (b + 2 * c * blend + 3 * d * blend * blend),
  };
}

function carAt(driver, t) {
  const last = driver.x.length - 1;
  const exact = Math.max(t / state.race.step, 0);
  const index = Math.min(Math.floor(exact), last);
  const blend = exact - index;
  const x = curve(driver.x, index, last, blend);
  const y = curve(driver.y, index, last, blend);
  return { x: x.value, y: y.value, dx: x.slope, dy: y.slope, index };
}

function resizeCanvas(canvas) {
  const ratio = window.devicePixelRatio || 1;
  const { width, height } = canvas.getBoundingClientRect();
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  const context = canvas.getContext("2d");
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  return { context, width, height };
}

function computeTrackView() {
  const { width, height } = resizeCanvas($("track"));
  const { x, y } = state.race.track;
  const [minX, maxX] = [Math.min(...x), Math.max(...x)];
  const [minY, maxY] = [Math.min(...y), Math.max(...y)];
  // The full map keeps clear of the overlays, and the minimap only needs a small margin.
  const overlaid = state.view === "map" && window.innerWidth >= OVERLAY_WIDTH;
  const inset = state.view === "3d" ? { left: 14, right: 14, top: 14, bottom: 14 }
    : overlaid ? { left: 270, right: 40, top: 80, bottom: 130 } : { left: 44, right: 44, top: 60, bottom: 44 };
  const scale = Math.min((width - inset.left - inset.right) / (maxX - minX), (height - inset.top - inset.bottom) / (maxY - minY));
  const offsetX = inset.left + (width - inset.left - inset.right - (maxX - minX) * scale) / 2;
  const offsetY = inset.bottom + (height - inset.top - inset.bottom - (maxY - minY) * scale) / 2;
  const project = (px, py) => [offsetX + (px - minX) * scale, height - offsetY - (py - minY) * scale];
  const path = new Path2D();
  x.forEach((px, index) => {
    const [cx, cy] = project(px, y[index]);
    if (index) path.lineTo(cx, cy);
    else path.moveTo(cx, cy);
  });
  path.closePath();
  const [startX, startY] = project(x[0], y[0]);
  const [nextX, nextY] = project(x[2], y[2]);
  trackView = { width, height, project, path, start: [startX, startY, Math.atan2(nextY - startY, nextX - startX)] };
}

function focusDriver() {
  return selectedDrivers()[0] ?? runningOrder(state.t)[0];
}

function drawTrack() {
  const mini = state.view === "3d";
  if (mini) view3d?.render(state.t, state.selected, statusAt(state.t), state.showAllLabels);
  if (!trackView) return;
  const context = $("track").getContext("2d");
  const { width, height, path, start } = trackView;
  context.clearRect(0, 0, width, height);
  context.lineJoin = "round";
  context.lineCap = "round";
  context.strokeStyle = TRACK_EDGE;
  context.lineWidth = mini ? 4 : 12;
  context.stroke(path);
  context.strokeStyle = TRACK_SURFACE;
  context.lineWidth = mini ? 2 : 8;
  context.stroke(path);

  const status = statusAt(state.t);
  if (status) {
    context.strokeStyle = status.kind === "RED" ? LAMP : FLAG;
    context.lineWidth = mini ? 2 : 3;
    context.stroke(path);
  }

  context.save();
  context.translate(start[0], start[1]);
  context.rotate(start[2]);
  context.fillStyle = INK;
  context.fillRect(-2, mini ? -5 : -9, mini ? 3 : 4, mini ? 10 : 18);
  context.restore();

  const cars = state.race.drivers
    .filter((driver) => !isOut(driver, state.t))
    .map((driver) => ({ driver, position: positionAt(driver, state.t), selected: state.selected.includes(driver.num) }))
    .sort((a, b) => Number(a.selected) - Number(b.selected) || b.position - a.position);

  const labels = [];
  for (const { driver, selected, position } of cars) {
    const car = carAt(driver, state.t);
    const [cx, cy] = trackView.project(car.x, car.y);
    const faded = state.selected.length > 0 && !selected;
    if (!mini && (selected || (state.showAllLabels && !faded) || position <= 3)) {
      labels.push({ text: driver.code, cx, cy, faded });
    }
    context.globalAlpha = faded ? 0.5 : 1;
    context.beginPath();
    context.arc(cx, cy, mini ? (selected ? 5 : 3.5) : selected ? 9 : 7, 0, Math.PI * 2);
    context.fillStyle = driver.color;
    context.fill();
    context.lineWidth = mini ? 1 : 2;
    context.strokeStyle = selected ? INK : ASPHALT;
    context.stroke();
    context.globalAlpha = 1;
  }
  drawLabels(context, labels.reverse());
}

// Labels arrive most important first, and any that would overlap a placed label are skipped.
function drawLabels(context, labels) {
  context.font = `700 13px ${FONT}`;
  context.textBaseline = "middle";
  const placed = [];
  for (const { text, cx, cy, faded } of labels) {
    const box = { x: cx + 9, y: cy - 17, w: 30, h: 15 };
    const clashes = placed.some((other) => box.x < other.x + other.w && other.x < box.x + box.w
      && box.y < other.y + other.h && other.y < box.y + box.h);
    if (clashes) continue;
    placed.push(box);
    context.globalAlpha = faded ? 0.7 : 1;
    context.lineWidth = 3;
    context.strokeStyle = ASPHALT;
    context.strokeText(text, cx + 9, cy - 9);
    context.fillStyle = INK;
    context.fillText(text, cx + 9, cy - 9);
  }
  context.globalAlpha = 1;
}

function runningOrder(t) {
  return [...state.race.drivers].sort((a, b) => {
    const outA = isOut(a, t);
    const outB = isOut(b, t);
    if (outA !== outB) return outA ? 1 : -1;
    return positionAt(a, t) - positionAt(b, t);
  });
}

function buildLeaderboard() {
  const list = $("leaderboard");
  list.replaceChildren();
  for (const driver of state.race.drivers) {
    const item = document.createElement("li");
    const row = document.createElement("button");
    row.type = "button";
    row.className = "row";
    row.innerHTML = `<span class="pos"></span><span class="bar"></span><span class="code"></span><span class="gap"></span><span class="tyre"></span>`;
    row.style.setProperty("--team", driver.color);
    row.style.setProperty("--on-team", inkOn(driver.color));
    row.querySelector(".code").textContent = driver.code;
    row.setAttribute("aria-label", driver.name);
    row.addEventListener("click", () => toggleDriver(driver.num));
    item.append(row);
    driver.row = row;
    driver.shownPosition = null;
    list.append(item);
  }
}

// A place gained or lost flashes the position green or red for a moment, as TV towers do.
// Only during playback, so dragging the timeline doesn't light up the whole tower.
function flashPosition(driver, position, out) {
  const before = driver.shownPosition;
  driver.shownPosition = out ? null : position;
  if (!state.playing || before === null || out || before === position) return;
  const row = driver.row;
  const kind = position < before ? "gained" : "lost";
  row.classList.remove("gained", "lost");
  void row.offsetWidth;
  row.classList.add(kind);
  clearTimeout(row.flashTimer);
  row.flashTimer = setTimeout(() => row.classList.remove(kind), POSITION_FLASH_MS);
}

// Laps down is measured at the line, as timing screens do: how far the leader had got when this
// driver started their current lap. Comparing current laps instead counts one too many just after
// the leader crosses the line.
function lapsDown(driver, leader, t) {
  const lap = lapAt(driver, t);
  const crossed = driver.laps[lap - 1] ?? 0;
  return Math.max(0, lapAt(leader, crossed) - lap);
}

// What the tower shows on the right: the interval to the car ahead, or the gap to the leader.
function gapLabel(driver, ahead, leader, index, t) {
  if (index === 0) return "Leader";
  const gap = gapAt(driver, t);
  if (gap === null) {
    const down = lapsDown(driver, leader, t);
    return down > 0 ? `+${down} ${down === 1 ? "Lap" : "Laps"}` : "";
  }
  if (state.gapMode === "interval" && ahead && !isOut(ahead, t)) {
    const aheadGap = gapAt(ahead, t);
    if (aheadGap !== null) return `+${Math.max(0, gap - aheadGap).toFixed(1)}`;
  }
  return `+${gap.toFixed(1)}`;
}

function setGapMode(mode) {
  state.gapMode = mode;
  pressSwitch($("gap-mode"), $("gap-mode").querySelector(`[data-gap="${mode}"]`));
  if (state.race) updateLeaderboard();
}

function updateLeaderboard() {
  const t = state.t;
  const list = $("leaderboard");
  const order = runningOrder(t);
  const fastest = fastestLapAt(t);
  const moved = order.some((driver, index) => list.children[index] !== driver.row.parentElement);
  const before = moved && state.playing && !REDUCED_MOTION.matches
    ? new Map(order.map((driver) => [driver, driver.row.parentElement.getBoundingClientRect().top]))
    : null;
  order.forEach((driver, index) => {
    const row = driver.row;
    const out = isOut(driver, t);
    row.classList.toggle("fastest", !out && fastest?.driver === driver);
    const tyre = tyreAt(driver, t);
    const selected = state.selected.includes(driver.num);
    row.classList.toggle("out", out);
    row.classList.toggle("selected", selected);
    row.setAttribute("aria-pressed", String(selected));
    row.querySelector(".pos").textContent = out ? "" : index + 1;
    flashPosition(driver, index + 1, out);
    const badge = row.querySelector(".tyre");
    badge.textContent = out ? "" : tyre.letter;
    row.style.setProperty("--tyre", tyre.color);
    badge.title = out ? "" : `${tyre.name} tyre, ${tyre.age} laps old`;
    const pitting = !out && inPit(driver, t);
    let label = "";
    if (out) label = "Out";
    else if (pitting) label = "In pit";
    else label = gapLabel(driver, order[index - 1], order[0], index, t);
    const gapCell = row.querySelector(".gap");
    gapCell.textContent = label;
    gapCell.classList.toggle("pit", pitting);
    if (list.children[index] !== row.parentElement) list.insertBefore(row.parentElement, list.children[index]);
  });
  if (before) slideRows(order, before);
}

// Rows that changed place slide from where they were to where they are now, as on a TV tower,
// instead of jumping. Measuring once before and once after the reorder keeps it to two layouts.
function slideRows(order, before) {
  for (const driver of order) {
    const item = driver.row.parentElement;
    const shift = before.get(driver) - item.getBoundingClientRect().top;
    if (Math.abs(shift) < 1) continue;
    item.animate([{ transform: `translateY(${shift}px)` }, { transform: "translateY(0)" }],
      { duration: ROW_SLIDE_MS, easing: "cubic-bezier(.2, .8, .2, 1)" });
  }
}

function buildFilters() {
  const holder = $("filters");
  holder.replaceChildren();
  for (const filter of FILTERS) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = filter.label;
    button.setAttribute("aria-pressed", String(filter.id === state.filter));
    button.addEventListener("click", () => {
      state.filter = filter.id;
      holder.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === button)));
      buildMoments();
    });
    holder.append(button);
  }
}

function activeFilter() {
  return FILTERS.find((candidate) => candidate.id === state.filter);
}

function visibleMoments() {
  return state.race.moments.filter(activeFilter().match);
}

function buildMoments() {
  const list = $("moments");
  list.replaceChildren();
  const moments = visibleMoments();
  if (!moments.length) {
    const item = document.createElement("li");
    item.className = "empty";
    item.textContent = activeFilter().empty;
    list.append(item);
  }
  for (const moment of moments) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "moment";
    button.dataset.kind = moment.kind;
    button.innerHTML = `<span class="when"></span><span><span class="name"></span><span class="detail"></span></span>`;
    button.querySelector(".when").textContent = `Lap ${raceLap(moment.t)}`;
    button.querySelector(".name").textContent = moment.title;
    button.querySelector(".detail").textContent = moment.detail;
    button.addEventListener("click", () => jumpToMoment(moment));
    moment.element = button;
    item.append(button);
    list.append(item);
  }
  updateMoments(true);
}

function updateMoments(force = false) {
  let current = null;
  for (const moment of visibleMoments()) {
    const past = moment.t <= state.t;
    moment.element?.classList.toggle("past", past);
    moment.element?.classList.remove("current");
    if (past) current = moment;
  }
  announce(current);
  if (!current?.element) return;
  current.element.classList.add("current");
  if (force || state.playing) {
    // scrollIntoView would also move the page on a phone, so only the list scrolls.
    const list = $("moments");
    const top = current.element.offsetTop;
    if (top < list.scrollTop || top + current.element.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = top - list.clientHeight / 2;
    }
  }
}

// During playback, new moments appear as a caption over the race, like a TV graphic.
function announce(moment) {
  if (moment === state.announced) return;
  const wasPlaying = state.announced !== undefined && state.playing;
  state.announced = moment;
  if (!moment || !wasPlaying) return;
  showCaption(moment.kind, moment.title, moment.detail);
}

// A colour, such as a team's, replaces the one the kind of caption normally has.
function showCaption(kind, title, detail, color = null) {
  $("lower-title").textContent = title;
  $("lower-detail").textContent = detail;
  $("lower-third").dataset.kind = kind;
  const caption = $("lower-third");
  if (color) {
    caption.style.setProperty("--kind", color);
    caption.style.setProperty("--kind-ink", inkOn(color));
  } else {
    caption.style.removeProperty("--kind");
    caption.style.removeProperty("--kind-ink");
  }
  $("lower-third").hidden = false;
  clearTimeout(showCaption.timer);
  showCaption.timer = setTimeout(() => { $("lower-third").hidden = true; }, CAPTION_MS);
}

// Official times show to the millisecond. Times worked out from lap starts are only good to a
// tenth, so they show one decimal rather than pretend to more.
// A race control message drops in at the top of the screen, with the flag it relates to.
function showRaceControl(flag, message) {
  const banner = $("race-control");
  banner.dataset.flag = flag;
  $("rc-message").textContent = message;
  banner.hidden = false;
  clearTimeout(showRaceControl.timer);
  showRaceControl.timer = setTimeout(() => { banner.hidden = true; }, RACE_CONTROL_MS);
}

function formatLapTime(seconds, official = true) {
  const digits = official ? 3 : 1;
  return `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(digits).padStart(digits + 3, "0")}`;
}

// Each lap runs from its start for its official duration. Races built before durations were
// recorded fall back to the time between lap starts, which can't measure the final lap and
// skips lap 1, the standing start. Anything far quicker than the median is a timing glitch.
function findFastestLaps(race) {
  const laps = [];
  for (const driver of race.drivers) {
    driver.laps.forEach((start, index) => {
      const official = driver.times?.[index];
      if (official) {
        laps.push({ driver, lap: index + 1, time: official, end: start + official, official: true });
      } else if (index >= 1 && index + 1 < driver.laps.length) {
        const next = driver.laps[index + 1];
        laps.push({ driver, lap: index + 1, time: next - start, end: next, official: false });
      }
    });
  }
  if (!laps.length) {
    race.personalLaps = new Map();
    return [];
  }
  const times = laps.map((lap) => lap.time).sort((a, b) => a - b);
  const floor = times[times.length >> 1] * FASTEST_LAP_FLOOR;
  const valid = laps.filter((candidate) => candidate.time >= floor).sort((a, b) => a.end - b.end);
  race.personalLaps = new Map(race.drivers.map((driver) => [driver, valid.filter((lap) => lap.driver === driver)]));
  const records = [];
  let best = Infinity;
  for (const lap of valid) {
    if (lap.time < best) {
      best = lap.time;
      records.push(lap);
    }
  }
  return records;
}

// The moment the winner took the chequered flag: the start of their final lap plus its time.
function findFinish(race) {
  const winner = race.drivers.find((driver) => driver.result?.position === 1);
  const index = race.meta.laps - 1;
  if (!winner || index < 1 || winner.laps.length <= index) return null;
  const time = winner.times?.[index] || winner.laps[index] - winner.laps[index - 1];
  return { winner, t: winner.laps[index] + time };
}

function fastestLapAt(t) {
  const records = state.race.fastestLaps;
  return records[lastIndexAtOrBefore(records.map((record) => record.end), t)] ?? null;
}

// Graphics that fire when playback crosses a moment in time, such as a new fastest lap.
function updateBroadcastEvents() {
  const previous = state.lastEventCheck;
  state.lastEventCheck = state.t;
  if (!state.playing || previous === undefined || state.t <= previous) return;
  const crossed = (at) => at > previous && at <= state.t;
  for (const period of state.race.status) {
    if (crossed(period.start)) showRaceControl(period.kind.toLowerCase(), STATUS_STARTS[period.kind]);
    else if (crossed(period.end) && period.end < state.race.duration) showRaceControl("green", "Track clear");
  }
  const record = state.race.fastestLaps.find((lap) => crossed(lap.end));
  if (record && raceLap(record.end) > FASTEST_LAP_QUIET_LAPS) {
    showCaption("fastest", "Fastest lap", `${record.driver.name} ${formatLapTime(record.time, record.official)}, lap ${record.lap}`);
  }
  const finish = state.race.finish;
  if (finish && crossed(finish.t)) {
    showRaceControl("chequered", "Chequered flag");
    showCaption("winner", "Race winner", `${finish.winner.name}, ${finish.winner.team}`, finish.winner.color);
    return;
  }
  const stop = pitStopLeaving(crossed);
  if (stop) {
    const { driver, seconds, exit } = stop;
    const tyre = tyreAt(driver, exit + 1);
    const onto = tyre.compound === "UNKNOWN" ? "" : `, on ${tyre.name} tyres`;
    showCaption("pit", "Pit stop", `${driver.name} ${seconds.toFixed(1)}s${onto}`, driver.color);
  }
}

// The best placed car leaving the pits right now, if it is in the top ten or selected.
// Covering every stop would fill the screen with captions during a pit window.
function pitStopLeaving(crossed) {
  const stops = [];
  for (const driver of state.race.drivers) {
    for (const stop of driver.pits) {
      const exit = stop.t + (stop.lane ?? DEFAULT_PIT_LANE);
      if (!stop.stop || !crossed(exit) || isOut(driver, exit)) continue;
      const position = positionAt(driver, exit);
      if (position <= PIT_CAPTION_POSITIONS || state.selected.includes(driver.num)) {
        stops.push({ driver, seconds: stop.stop, exit, position });
      }
    }
  }
  return stops.sort((a, b) => a.position - b.position)[0] ?? null;
}

function jumpToMoment(moment) {
  cancelStart();
  if (moment.url) {
    state.selected = moment.drivers.slice(0, 1);
    seek(moment.t);
    onSelectionChanged();
    sound.playRadio(moment.url).then((played) => {
      if (!played) showReaction("This team radio clip is no longer available from Formula 1.");
    });
    return;
  }
  state.selected = moment.drivers.slice(0, 2);
  seek(Math.max(moment.t - MOMENT_LEAD_IN, 0));
  onSelectionChanged();
}

function stepMoment(direction) {
  const moments = visibleMoments();
  const target = direction > 0
    ? moments.find((moment) => moment.t - MOMENT_LEAD_IN > state.t + 1)
    : [...moments].reverse().find((moment) => moment.t - MOMENT_LEAD_IN < state.t - 1);
  if (target) jumpToMoment(target);
}

function buildTimeline() {
  const { duration, status, moments } = state.race;
  const bands = $("bands");
  bands.replaceChildren();
  for (const period of status) {
    const band = document.createElement("div");
    band.className = `band ${period.kind.toLowerCase()}`;
    band.style.left = `${(period.start / duration) * 100}%`;
    band.style.width = `${((period.end - period.start) / duration) * 100}%`;
    bands.append(band);
  }
  const ticks = $("ticks");
  ticks.replaceChildren();
  for (const moment of moments.filter((m) => m.major || m.kind === "undercut" || m.kind === "overcut")) {
    const tick = document.createElement("div");
    tick.className = `tick${moment.major ? " major" : ""}`;
    tick.style.left = `${(moment.t / duration) * 100}%`;
    ticks.append(tick);
  }
}

function toggleDriver(number) {
  if (state.selected.includes(number)) {
    state.selected = state.selected.filter((value) => value !== number);
  } else {
    state.selected = [...state.selected, number].slice(-2);
  }
  onSelectionChanged();
}

function onSelectionChanged() {
  $("replay").classList.toggle("no-compare", state.selected.length === 0);
  $("replay").classList.toggle("one-driver", state.selected.length === 1);
  buildGapSeries();
  updateCards();
  computeTrackView();
  view3d?.resize();
  layoutMultiview();
  updateLeaderboard();
  drawGapChart();
  drawTrack();
  syncUrl();
}

function selectedDrivers() {
  return state.selected.map((number) => state.race.drivers.find((d) => d.num === number)).filter(Boolean);
}

function updateCards() {
  const holder = $("driver-cards");
  const drivers = selectedDrivers();
  const title = $("focus-title");
  if (drivers.length === 0) {
    delete title.dataset.pair;
    title.textContent = "Compare two drivers";
    holder.innerHTML = `<p class="card-empty">Pick two drivers from the running order, or choose a moment from the race story.</p>`;
    return;
  }
  updateBattle(title, drivers);
  if (holder.children.length !== drivers.length || holder.querySelector(".card-empty")) {
    holder.replaceChildren(...drivers.map(() => {
      const card = document.createElement("div");
      card.className = "card";
      card.innerHTML = `<div class="card-head">
          <span class="card-num c-num"></span>
          <span class="card-name"><strong class="c-surname"></strong><small class="c-team"></small></span>
          <span class="card-pos c-pos"></span>
        </div>
        <div class="card-body">
          <p class="speed-value"><span class="c-speed"></span><small>km/h</small></p>
          <p class="gear"><small>Gear</small><span class="c-gear"></span></p>
          <div class="meters">
            <div class="meter thr"><span>Thr</span><div><i class="c-thr"></i></div></div>
            <div class="meter brk"><span>Brk</span><div><i class="c-brk"></i></div></div>
          </div>
        </div>
        <div class="card-foot">
          <span class="drs c-drs">DRS</span>
          <span class="card-tyre c-tyre"></span>
          <span class="card-best c-best"></span>
        </div>`;
      return card;
    }));
  }
  const overall = fastestLapAt(state.t);
  drivers.forEach((driver, position) => {
    const card = holder.children[position];
    const { index } = carAt(driver, state.t);
    const tyre = tyreAt(driver, state.t);
    const drsOpen = Boolean(driver.drs[index]);
    card.style.setProperty("--team", driver.color);
    card.style.setProperty("--on-team", inkOn(driver.color));
    card.style.setProperty("--tyre", tyre.color);
    card.querySelector(".c-num").textContent = driver.num;
    card.querySelector(".c-surname").textContent = surname(driver);
    card.querySelector(".c-team").textContent = driver.team;
    card.querySelector(".c-pos").textContent = isOut(driver, state.t) ? "Out" : `P${positionAt(driver, state.t)}`;
    card.querySelector(".c-speed").textContent = driver.spd[index];
    card.querySelector(".c-gear").textContent = driver.gear[index] || "N";
    card.querySelector(".c-thr").style.width = `${driver.thr[index]}%`;
    card.querySelector(".c-brk").style.width = `${driver.brk[index]}%`;
    const drs = card.querySelector(".c-drs");
    drs.classList.toggle("open", drsOpen);
    drs.title = drsOpen ? "DRS open" : "DRS closed";
    const tyreLabel = card.querySelector(".c-tyre");
    tyreLabel.dataset.letter = tyre.letter;
    tyreLabel.textContent = `${tyre.age} ${tyre.age === 1 ? "lap" : "laps"}`;
    tyreLabel.title = `${tyre.name} tyre, ${tyre.age} laps old`;
    const best = bestLapAt(driver, state.t);
    const bestLabel = card.querySelector(".c-best");
    bestLabel.textContent = best ? `Best ${formatLapTime(best.time, best.official)}` : "";
    bestLabel.classList.toggle("overall", Boolean(best && overall?.driver === driver));
  });
}

// Two drivers make a battle graphic: who is ahead, the gap and whether the car behind is closing.
function updateBattle(title, drivers) {
  if (drivers.length !== 2) {
    delete title.dataset.pair;
    title.textContent = drivers[0].name;
    return;
  }
  const t = state.t;
  const [ahead, behind] = [...drivers].sort((a, b) => positionAt(a, t) - positionAt(b, t));
  const pair = `${ahead.num}-${behind.num}`;
  if (title.dataset.pair !== pair) {
    title.dataset.pair = pair;
    title.innerHTML = `<span class="battle-label"></span><span class="battle">
      <b class="battle-code"></b><span class="battle-gap"></span><b class="battle-code"></b></span>
      <span class="battle-trend"></span>`;
    title.querySelectorAll(".battle-code").forEach((code, index) => {
      const driver = index ? behind : ahead;
      code.textContent = driver.code;
      code.style.setProperty("--team", driver.color);
      code.style.setProperty("--on-team", inkOn(driver.color));
    });
  }
  const [first, second] = [positionAt(ahead, t), positionAt(behind, t)];
  title.querySelector(".battle-label").textContent =
    second - first === 1 ? `Battle for P${first}` : `P${first} and P${second}`;
  const gapNow = pairGap(ahead, behind, t);
  const gapBefore = pairGap(ahead, behind, t - BATTLE_TREND_SECONDS);
  title.querySelector(".battle-gap").textContent = gapNow === null ? "–" : `${gapNow.toFixed(1)}s`;
  const trend = title.querySelector(".battle-trend");
  const change = gapNow === null || gapBefore === null ? 0 : gapNow - gapBefore;
  trend.dataset.trend = change <= -BATTLE_TREND_MIN ? "closing" : change >= BATTLE_TREND_MIN ? "away" : "";
  trend.textContent = trend.dataset.trend === "closing" ? `${behind.code} closing`
    : trend.dataset.trend === "away" ? `${ahead.code} pulling away` : "";
}

function pairGap(ahead, behind, t) {
  if (t < 0) return null;
  const [a, b] = [gapAt(ahead, t), gapAt(behind, t)];
  return a === null || b === null ? null : Math.abs(b - a);
}

function surname(driver) {
  return driver.name.split(" ").at(-1) || driver.code;
}

// A driver's quickest lap completed by time t, from the same laps the fastest lap uses.
function bestLapAt(driver, t) {
  let best = null;
  for (const lap of state.race.personalLaps.get(driver) ?? []) {
    if (lap.end > t) break;
    if (!best || lap.time < best.time) best = lap;
  }
  return best;
}

// Positive means the first driver is ahead of the second one.
function buildGapSeries() {
  const drivers = selectedDrivers();
  $("gap-wrap").hidden = drivers.length !== 2;
  gapSeries = null;
  if (drivers.length !== 2) return;
  const [first, second] = drivers;
  const values = first.gaps.map((gap, index) => {
    const other = second.gaps[index];
    return gap === null || other === null ? null : other - gap;
  });
  gapSeries = { first, second, values };
  $("gap-title").textContent = `Seconds between them, above the line means ${first.code} is ahead`;
}

function drawGapChart() {
  if (!gapSeries) return;
  const { context, width, height } = resizeCanvas($("gap-chart"));
  const { values } = gapSeries;
  const known = values.filter((value) => value !== null);
  context.clearRect(0, 0, width, height);
  if (!known.length) return;
  const limit = Math.max(1, Math.min(60, Math.max(...known.map(Math.abs))));
  const left = 34;
  const right = 6;
  const top = 8;
  const bottom = 8;
  const xOf = (index) => left + (index / (values.length - 1)) * (width - left - right);
  const yOf = (value) => top + ((limit - Math.max(-limit, Math.min(limit, value))) / (2 * limit)) * (height - top - bottom);

  context.font = `500 13px ${FONT}`;
  context.textBaseline = "middle";
  context.textAlign = "right";
  context.fillStyle = "#c9cacb";
  context.strokeStyle = "#54585d";
  context.lineWidth = 1;
  for (const value of [limit, 0, -limit]) {
    const y = yOf(value);
    context.beginPath();
    context.moveTo(left, y);
    context.lineTo(width - right, y);
    context.stroke();
    context.fillText(`${value > 0 ? "+" : ""}${Math.round(value)}`, left - 6, y);
  }
  context.textAlign = "left";

  // The line takes the colour of whichever driver is ahead.
  context.lineWidth = 2.5;
  context.lineJoin = "round";
  for (const [driver, ahead] of [[gapSeries.first, (value) => value >= 0], [gapSeries.second, (value) => value < 0]]) {
    context.strokeStyle = gapSeries.first.color === gapSeries.second.color && driver === gapSeries.second ? INK : driver.color;
    context.beginPath();
    let drawing = false;
    values.forEach((value, index) => {
      if (value === null || !ahead(value)) {
        drawing = false;
        return;
      }
      if (drawing) context.lineTo(xOf(index), yOf(value));
      else context.moveTo(xOf(index), yOf(value));
      drawing = true;
    });
    context.stroke();
  }

  const nowX = xOf(Math.min(state.t / state.race.gapStep, values.length - 1));
  context.strokeStyle = LAMP;
  context.beginPath();
  context.moveTo(nowX, top);
  context.lineTo(nowX, height - bottom);
  context.stroke();
  gapSeries.hit = { left, right, width };
}

function gapIndexFromEvent(event) {
  const { left, right, width } = gapSeries.hit;
  const box = event.currentTarget.getBoundingClientRect();
  const ratio = (event.clientX - box.left - left) / (width - left - right);
  return Math.max(0, Math.min(gapSeries.values.length - 1, Math.round(ratio * (gapSeries.values.length - 1))));
}

function wireGapChart() {
  const canvas = $("gap-chart");
  const tooltip = $("gap-tooltip");
  canvas.addEventListener("pointermove", (event) => {
    if (!gapSeries?.hit) return;
    const index = gapIndexFromEvent(event);
    const value = gapSeries.values[index];
    const lap = lapAt(gapSeries.first, index * state.race.gapStep);
    tooltip.textContent = value === null
      ? `Lap ${lap}, no gap available`
      : `Lap ${lap}, ${value >= 0 ? gapSeries.first.code : gapSeries.second.code} ahead by ${Math.abs(value).toFixed(1)}s`;
    tooltip.hidden = false;
    const box = canvas.getBoundingClientRect();
    const x = event.clientX - box.left;
    tooltip.style.left = `${x > box.width - 210 ? x - 210 : x + 12}px`;
    tooltip.style.top = "24px";
  });
  canvas.addEventListener("pointerleave", () => { tooltip.hidden = true; });
  canvas.addEventListener("click", (event) => {
    if (gapSeries?.hit) seek(gapIndexFromEvent(event) * state.race.gapStep);
  });
}

function updateClock() {
  const t = state.t;
  const leader = runningOrder(t)[0];
  const total = state.race.meta.laps;
  if (state.leaderNum !== leader.num) {
    state.leaderNum = leader.num;
    const head = document.querySelector(".head");
    head.style.setProperty("--leader", leader.color);
    head.style.setProperty("--on-leader", inkOn(leader.color));
    $("leader-note").textContent = `${leader.name} leads, ${leader.team}`;
  }
  const lap = Math.min(raceLap(t), total || Infinity);
  $("lap-now").textContent = lap;
  $("lap-total").textContent = total ? `/${total}` : "";
  $("time-label").textContent = formatClock(t);
  const status = statusAt(t);
  const badge = $("status-badge");
  const finished = state.race.finish && t >= state.race.finish.t;
  const flag = finished ? "chequered" : status ? status.kind.toLowerCase() : "green";
  if (badge.dataset.flag !== flag) {
    badge.dataset.flag = flag;
    badge.textContent = finished ? "Chequered flag" : status ? STATUS_LABELS[status.kind] : "";
  }
  const percent = (t / state.race.duration) * 100;
  $("fill").style.width = `${percent}%`;
  $("head").style.left = `${percent}%`;
  $("timeline").setAttribute("aria-valuenow", String(Math.round(percent)));
  $("timeline").setAttribute("aria-valuetext", `Lap ${lap}, ${formatClock(t)}`);
}

function updateSound() {
  const status = statusAt(state.t)?.kind ?? null;
  if (status !== lastStatus) {
    if (status) sound.cheer();
    lastStatus = status;
  }
  if (!state.race) return;
  const driver = focusDriver();
  const { index, x } = carAt(driver, state.t);
  const out = isOut(driver, state.t);
  const close = state.view === "3d" && view3d ? view3d.presence() : 0.3;
  sound.update({
    running: state.playing && !out,
    speed: driver.spd[index],
    gear: driver.gear[index],
    throttle: driver.thr[index],
    pan: ((x - state.race.minX) / (state.race.maxX - state.race.minX || 1)) * 2 - 1,
    // Telemetry changes too quickly to follow at high replay speeds, so those fall back to trackside sound.
    presence: state.speed > ENGINE_MAX_SPEED ? 0 : close,
  });
  playDueRadio();
  if (state.t >= state.race.duration - 1) sound.finish();
}

// During playback, team radio plays at the moment it was sent.
function playDueRadio() {
  const previous = state.lastRadioCheck;
  state.lastRadioCheck = state.t;
  if (!sound.enabled || !state.playing || state.speed > ENGINE_MAX_SPEED || previous === undefined) return;
  const clip = state.race.moments.find((moment) => moment.url && moment.t > previous && moment.t <= state.t);
  if (clip) sound.playRadio(clip.url);
}

function refresh() {
  drawTrack();
  updateClock();
  updateLeaderboard();
  updateMultiview();
  updateCards();
  updateMoments();
  drawGapChart();
}

function seek(t) {
  state.t = Math.max(0, Math.min(t, state.race.duration));
  state.lastEventCheck = undefined;
  refresh();
  syncUrl();
}

function setPlaying(playing) {
  const wasPlaying = state.playing;
  state.playing = playing;
  $("play").dataset.playing = String(playing);
  $("play").setAttribute("aria-label", playing ? "Pause" : "Play");
  state.lastFrame = performance.now();
  if (playing && !wasPlaying) requestAnimationFrame(tick);
  if (!playing) {
    if (state.race) syncUrl();
    sound.update({ running: false });
  }
}

// The loop only runs during playback, so a paused replay costs no CPU or battery.
function tick(now) {
  if (!state.race || !state.playing) return;
  state.t += Math.min((now - state.lastFrame) / 1000, MAX_FRAME_SECONDS) * state.speed;
  state.lastFrame = now;
  if (state.t >= state.race.duration) {
    state.t = state.race.duration;
    setPlaying(false);
  }
  drawTrack();
  updateClock();
  if (now - state.lastPanels > PANEL_TICK_MS) {
    state.lastPanels = now;
    updateSound();
    updateBroadcastEvents();
    updateLeaderboard();
    updateMultiview();
    updateMoments();
    updateCards();
    drawGapChart();
  }
  if (state.playing) requestAnimationFrame(tick);
}

function clearStartTimers() {
  state.start?.timers.forEach(clearTimeout);
}

function cancelStart() {
  clearStartTimers();
  state.start = null;
  $("gantry").hidden = true;
  view3d?.setLamps(0);
}

function showReaction(message) {
  const reaction = $("reaction");
  reaction.textContent = message;
  reaction.hidden = false;
  clearTimeout(showReaction.timer);
  showReaction.timer = setTimeout(() => { reaction.hidden = true; }, REACTION_SHOWN_MS);
}

// Five lamps, one a second, then a random hold, the same way a real grid start works.
function runStart() {
  const lamps = [...document.querySelectorAll("#gantry .lamps i")];
  lamps.forEach((lamp) => lamp.classList.remove("on"));
  $("gantry").hidden = false;
  $("gantry").classList.toggle("over-scene", state.view === "3d");
  $("gantry-note").textContent = "Press space or tap when the lights go out";
  $("skip-start").hidden = false;
  const start = { timers: [], outAt: null };
  state.start = start;
  lamps.forEach((lamp, index) => {
    start.timers.push(setTimeout(() => {
      lamp.classList.add("on");
      view3d?.setLamps(index + 1);
      sound.lamp();
      drawTrack();
    }, (index + 1) * LAMP_GAP_MS));
  });
  const hold = MIN_HOLD_MS + Math.random() * (MAX_HOLD_MS - MIN_HOLD_MS);
  start.timers.push(setTimeout(() => {
    lamps.forEach((lamp) => lamp.classList.remove("on"));
    start.outAt = performance.now();
    $("gantry").hidden = true;
    view3d?.setLamps(0);
    sound.lightsOut();
    setPlaying(true);
    start.timers.push(setTimeout(() => { if (state.start === start) state.start = null; }, REACTION_WINDOW_MS));
  }, lamps.length * LAMP_GAP_MS + hold));
}

// Returns true when the press was used by the start sequence.
function pressDuringStart() {
  const start = state.start;
  if (!start) return false;
  const pressed = performance.now();
  cancelStart();
  if (start.outAt === null) {
    showReaction("Jump start. Wait for every light to go out.");
    setPlaying(true);
  } else {
    const seconds = (pressed - start.outAt) / 1000;
    showReaction(`Your reaction: ${seconds.toFixed(3)}s. F1 drivers manage about 0.2s.`);
  }
  return true;
}

function togglePlay() {
  if (pressDuringStart()) return;
  if (!state.playing && state.t < 1) {
    runStart();
    return;
  }
  setPlaying(!state.playing);
}

function syncUrl() {
  if (state.race) history.replaceState({ race: state.race.meta.slug }, "", shareUrl());
}

function shareUrl() {
  const url = new URL(location.href);
  url.searchParams.set("race", state.race.meta.slug);
  url.searchParams.set("t", String(Math.round(state.t)));
  if (state.selected.length) url.searchParams.set("drivers", selectedDrivers().map((d) => d.code).join(","));
  else url.searchParams.delete("drivers");
  if (state.multiview && state.view === "3d") url.searchParams.set("layout", "multi");
  else url.searchParams.delete("layout");
  if (state.view === "3d") {
    url.searchParams.delete("view");
    url.searchParams.set("camera", state.camera);
  } else {
    url.searchParams.set("view", "map");
    url.searchParams.delete("camera");
  }
  return url;
}

function wireTimeline() {
  const timeline = $("timeline");
  const seekFromEvent = (event) => {
    const box = timeline.getBoundingClientRect();
    seek(((event.clientX - box.left) / box.width) * state.race.duration);
  };
  timeline.addEventListener("pointerdown", (event) => {
    cancelStart();
    timeline.setPointerCapture(event.pointerId);
    seekFromEvent(event);
  });
  timeline.addEventListener("pointermove", (event) => {
    if (timeline.hasPointerCapture(event.pointerId)) seekFromEvent(event);
  });
}

function pressSwitch(holder, active) {
  holder.querySelectorAll("button").forEach((button) => button.setAttribute("aria-pressed", String(button === active)));
}

function setCamera(camera) {
  state.camera = camera;
  pressSwitch($("camera-switch"), $("camera-switch").querySelector(`[data-camera="${camera}"]`));
  view3d?.setCamera(camera);
  drawTrack();
  syncUrl();
}

// Three.js only downloads the first time someone opens the 3D view.
async function setView(view) {
  if (view === "3d" && !view3d) {
    $("view-3d").textContent = "Loading";
    $("loading").hidden = false;
    $("loading").textContent = "Building the circuit";
    try {
      const { createView3D } = await import("./view3d.min.js");
      view3d = createView3D($("scene"), {
        carAt,
        isOut,
        positionAt,
        tyreAt,
        focus: focusDriver,
      });
    } catch {
      view = "map";
      showReaction("The 3D view needs WebGL, which this browser has turned off. The map still works.");
    }
    $("view-3d").textContent = "3D";
  }
  state.view = view;
  const is3d = view === "3d";
  $("replay").classList.toggle("in-3d", is3d);
  $("scene").hidden = !is3d;
  $("camera-switch").hidden = !is3d;
  $("height-note").hidden = !is3d;
  pressSwitch($("view-map").parentElement, !is3d ? $("view-map") : state.multiview ? $("view-multi") : $("view-3d"));
  if (state.race) {
    // Let the browser paint the loading message before the circuit is built.
    if (is3d) {
      await new Promise(requestAnimationFrame);
      view3d.setRace(state.race);
      view3d.setCamera(state.camera);
      pressSwitch($("camera-switch"), $("camera-switch").querySelector(`[data-camera="${state.camera}"]`));
    }
    computeTrackView();
    $("loading").hidden = true;
    layoutMultiview();
    drawTrack();
    syncUrl();
  }
}

function multiviewOn() {
  return state.view === "3d" && state.multiview && MULTIVIEW_WIDTH.matches;
}

async function setMultiview(on) {
  state.multiview = on;
  await setView("3d");
}

// The onboards follow the two selected drivers, or the selected driver and the car ahead,
// or failing that the top two.
function onboardDrivers() {
  const running = runningOrder(state.t).filter((driver) => !isOut(driver, state.t));
  const picked = selectedDrivers().filter((driver) => !isOut(driver, state.t));
  if (picked.length >= 2) return picked.slice(0, 2);
  if (picked.length === 1) {
    const place = running.indexOf(picked[0]);
    const partner = running[place > 0 ? place - 1 : place + 1];
    return partner ? [picked[0], partner] : picked;
  }
  return running.slice(0, 2);
}

// Tells the 3D view where the onboard frames sit, measured only when the layout or the drivers change.
function layoutMultiview() {
  const on = multiviewOn();
  $("replay").classList.toggle("multiview-on", on);
  $("multiview").hidden = !on;
  if (!view3d || !state.race) return;
  if (!on) {
    state.onboards = [];
    view3d.setInsets([], 0);
    return;
  }
  const drivers = onboardDrivers();
  state.onboards = drivers;
  const canvas = $("scene").getBoundingClientRect();
  const column = $("multiview").getBoundingClientRect();
  const frames = [...document.querySelectorAll("#multiview .onboard")];
  frames.forEach((frame, slot) => { frame.hidden = !drivers[slot]; });
  view3d.setInsets(drivers.map((driver, slot) => {
    const box = frames[slot].getBoundingClientRect();
    return { driver, rect: { x: box.left - canvas.left, y: box.top - canvas.top, width: box.width, height: box.height } };
  }), canvas.right - column.left + 10);
  // While paused nothing else redraws, and the onboards would stay where the frames used to be.
  drawTrack();
}

function buildTimingScreen() {
  $("timing-rows").replaceChildren(...state.race.drivers.map(() => {
    const row = document.createElement("tr");
    row.innerHTML = `<td class="t-pos"></td><td class="t-driver"><i></i><span></span></td><td class="t-gap"></td>
      <td class="t-int"></td><td class="t-last"></td><td class="t-best"></td><td class="t-tyre"><b></b><span></span></td><td class="t-pits"></td>`;
    return row;
  }));
}

// The most recent lap a driver has finished by time t, including slow ones such as pit laps.
function lastLapAt(driver, t) {
  for (let index = lapAt(driver, t) - 1; index >= 0; index -= 1) {
    const official = driver.times?.[index];
    const end = official ? driver.laps[index] + official : driver.laps[index + 1];
    if (end !== undefined && end <= t) {
      return { lap: index + 1, time: official || end - driver.laps[index], official: Boolean(official), end };
    }
  }
  return null;
}

// Purple for the fastest lap of the race so far, green for a driver's own best, as timing screens show.
function lapClass(driver, lap, overall, personal) {
  if (!lap) return "";
  if (overall?.driver === driver && overall.lap === lap.lap) return "overall";
  if (personal?.lap === lap.lap) return "personal";
  return "";
}

function updateMultiview() {
  if (!multiviewOn() || !state.race) return;
  const t = state.t;
  const order = runningOrder(t);
  const wanted = onboardDrivers();
  if (wanted.some((driver, slot) => driver !== state.onboards?.[slot]) || wanted.length !== state.onboards?.length) layoutMultiview();

  document.querySelectorAll("#multiview .onboard").forEach((frame, slot) => {
    const driver = state.onboards[slot];
    if (!driver) return;
    const { index } = carAt(driver, t);
    frame.style.setProperty("--team", driver.color);
    frame.style.setProperty("--on-team", inkOn(driver.color));
    frame.querySelector(".ob-pos").textContent = `P${order.indexOf(driver) + 1}`;
    frame.querySelector(".ob-num").textContent = driver.num;
    frame.querySelector(".ob-name").textContent = surname(driver);
    frame.querySelector(".ob-speed").textContent = `${driver.spd[index]} km/h`;
    frame.querySelector(".ob-gear").textContent = driver.gear[index] || "N";
  });

  const overall = fastestLapAt(t);
  const rows = $("timing-rows").children;
  order.forEach((driver, index) => {
    const cells = rows[index].children;
    const out = isOut(driver, t);
    const tyre = tyreAt(driver, t);
    const last = out ? null : lastLapAt(driver, t);
    const best = bestLapAt(driver, t);
    rows[index].classList.toggle("out", out);
    rows[index].classList.toggle("selected", state.selected.includes(driver.num));
    rows[index].style.setProperty("--team", driver.color);
    rows[index].style.setProperty("--tyre", tyre.color);
    cells[0].textContent = out ? "" : index + 1;
    cells[1].querySelector("span").textContent = driver.code;
    const gap = gapAt(driver, t);
    const pitting = !out && inPit(driver, t);
    cells[2].textContent = out ? "Out" : pitting ? "Pit" : index === 0 ? "Leader" : gap === null ? gapLabel(driver, order[index - 1], order[0], index, t) : `+${gap.toFixed(1)}`;
    const ahead = order[index - 1];
    const aheadGap = ahead ? gapAt(ahead, t) : null;
    cells[3].textContent = out || pitting || index === 0 || gap === null || aheadGap === null ? "" : `+${Math.max(0, gap - aheadGap).toFixed(1)}`;
    cells[4].textContent = last ? formatLapTime(last.time, last.official) : "";
    cells[4].className = `t-last ${lapClass(driver, last, overall, best)}`;
    cells[5].textContent = best ? formatLapTime(best.time, best.official) : "";
    cells[5].className = `t-best ${lapClass(driver, best, overall, best)}`;
    cells[6].querySelector("b").textContent = out ? "" : tyre.letter;
    cells[6].querySelector("span").textContent = out ? "" : tyre.age;
    cells[7].textContent = driver.pits.filter((stop) => stop.t <= t).length || "";
  });
}

async function toggleSound() {
  const on = !sound.enabled;
  const button = $("sound");
  button.textContent = on ? "Loading" : "Sound off";
  try {
    await sound.setEnabled(on);
  } catch {
    await sound.setEnabled(false);
    showReaction("The sound files did not load. Check your connection and try again.");
    button.textContent = "Sound off";
    return;
  }
  button.textContent = on ? "Sound on" : "Sound off";
  button.setAttribute("aria-pressed", String(on));
  $("volume-box").hidden = !on;
  if (on && state.speed > ENGINE_MAX_SPEED) showReaction("Trackside sound at this speed. Choose 1× or 2× to ride with the engine and hear team radio.");
  if (on && state.race) updateSound();
}

function setStoryOpen(open) {
  state.storyOpen = open;
  document.querySelector(".story").classList.toggle("open", open);
  $("story-toggle").setAttribute("aria-pressed", String(open));
}

function wireControls() {
  $("story-toggle").addEventListener("click", () => setStoryOpen(!state.storyOpen));
  // The header and the panels under the buttons are sized from the buttons' real size, which
  // changes with the view, the volume slider and wrapping.
  new ResizeObserver(([entry]) => {
    const replay = $("replay");
    const box = entry.target.getBoundingClientRect();
    replay.style.setProperty("--tools-width", `${Math.ceil(box.width)}px`);
    replay.style.setProperty("--below-tools", `${Math.ceil(box.height) + 18}px`);
    // The onboard frames move with the buttons, so the 3D view needs their new rectangles.
    if (state.race && !replay.hidden) layoutMultiview();
  }).observe(document.querySelector(".stage-tools"));
  $("gap-mode").addEventListener("click", (event) => {
    const mode = event.target.closest("button")?.dataset.gap;
    if (mode) setGapMode(mode);
  });
  $("clear-drivers").addEventListener("click", () => {
    state.selected = [];
    onSelectionChanged();
  });
  $("volume").addEventListener("input", (event) => sound.setVolume(Number(event.target.value)));
  $("view-map").addEventListener("click", () => setView("map"));
  $("view-3d").addEventListener("click", () => setMultiview(false));
  $("view-multi").addEventListener("click", () => setMultiview(true));
  MULTIVIEW_WIDTH.addEventListener("change", () => { if (state.race) setView(state.view); });
  $("sound").addEventListener("click", toggleSound);
  $("camera-switch").addEventListener("click", (event) => {
    const camera = event.target.closest("button")?.dataset.camera;
    if (camera) setCamera(camera);
  });
  $("play").addEventListener("click", togglePlay);
  $("back").addEventListener("click", () => seek(state.t - 10));
  $("forward").addEventListener("click", () => { cancelStart(); seek(state.t + 10); });
  $("prev-moment").addEventListener("click", () => stepMoment(-1));
  $("next-moment").addEventListener("click", () => stepMoment(1));
  $("speed").addEventListener("change", (event) => { state.speed = Number(event.target.value); });
  $("to-races").addEventListener("click", () => {
    history.pushState({}, "", location.pathname);
    showPicker();
  });
  $("gantry").addEventListener("pointerdown", (event) => {
    if (!event.target.closest("#skip-start")) pressDuringStart();
  });
  $("skip-start").addEventListener("click", () => {
    cancelStart();
    setPlaying(true);
  });
  $("share").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(shareUrl().href);
      button.textContent = "Link copied";
    } catch {
      button.textContent = "Copy it from the address bar";
    }
    setTimeout(() => { button.textContent = "Copy link"; }, 1800);
  });
  window.addEventListener("resize", () => {
    if (!state.race || $("replay").hidden) return;
    computeTrackView();
    view3d?.resize();
    layoutMultiview();
    refresh();
  });
  window.addEventListener("popstate", route);
  document.addEventListener("keydown", (event) => {
    if ($("replay").hidden || !state.race || event.target.matches("select, input")) return;
    if (event.code === "Space") {
      event.preventDefault();
      if (!event.repeat) togglePlay();
    } else if (event.key === "ArrowLeft") {
      seek(state.t - 10);
    } else if (event.key === "ArrowRight") {
      seek(state.t + 10);
    } else if (event.key === "n") {
      stepMoment(1);
    } else if (event.key === "p") {
      stepMoment(-1);
    } else if (event.key === "v") {
      setView(state.view === "3d" ? "map" : "3d");
    } else if (event.key === "c" && state.view === "3d") {
      setCamera(CAMERAS[(CAMERAS.indexOf(state.camera) + 1) % CAMERAS.length]);
    } else if (event.key === "m") {
      toggleSound();
    } else if (event.key === "s") {
      setStoryOpen(!state.storyOpen);
    } else if (event.key === "l") {
      state.showAllLabels = !state.showAllLabels;
      drawTrack();
    } else if (event.key === "w") {
      setMultiview(!multiviewOn());
    } else if (event.key === "i") {
      setGapMode(state.gapMode === "interval" ? "leader" : "interval");
    }
  });
}

// Each column holds one delta-encoded series per driver, see src/lightsout/pack.py.
async function loadFrames(slug, race) {
  const response = await fetch(`data/${slug}.frames.gz`);
  if (!response.ok) throw new Error(`frames returned ${response.status}`);
  let buffer = await response.arrayBuffer();
  const magic = new Uint8Array(buffer, 0, 2);
  if (magic[0] === 0x1f && magic[1] === 0x8b) {
    const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
    buffer = await new Response(stream).arrayBuffer();
  }
  let offset = 0;
  const readColumn = (Type, name) => {
    for (const driver of race.drivers) {
      const values = new Type(buffer, offset, race.frames);
      for (let index = 1; index < values.length; index += 1) values[index] += values[index - 1];
      driver[name] = values;
      offset += race.frames * Type.BYTES_PER_ELEMENT;
    }
  };
  COLUMNS_WIDE.forEach((name) => readColumn(Int16Array, name));
  COLUMNS_NARROW.forEach((name) => readColumn(Int8Array, name));
}

async function loadRace(slug, startAt = 0, driverCodes = [], view = state.view, camera = state.camera) {
  const token = ++loadToken;
  cancelStart();
  setPlaying(false);
  state.race = null;
  trackView = null;
  $("picker").hidden = true;
  $("replay").hidden = false;
  const loading = $("loading");
  loading.hidden = false;
  loading.textContent = "Loading race";
  try {
    const response = await fetch(`data/${slug}.json`);
    if (!response.ok) throw new Error(`race returned ${response.status}`);
    const race = await response.json();
    await loadFrames(slug, race);
    if (token !== loadToken) return;
    for (const driver of race.drivers) driver.posTimes = driver.pos.map((change) => change[0]);
    race.minX = Math.min(...race.track.x);
    race.maxX = Math.max(...race.track.x);
    race.fastestLaps = findFastestLaps(race);
    race.finish = findFinish(race);
    state.race = race;
  } catch (error) {
    if (token === loadToken) loading.textContent = `This race did not load (${error.message}). Check your connection and reload the page.`;
    return;
  }
  loading.hidden = true;
  state.t = Math.max(0, Math.min(startAt, state.race.duration));
  state.selected = state.race.drivers.filter((d) => driverCodes.includes(d.code)).map((d) => d.num);
  state.filter = "key";
  state.leaderNum = null;
  state.announced = undefined;
  $("lower-third").hidden = true;
  $("race-control").hidden = true;
  state.lastRadioCheck = undefined;
  state.lastEventCheck = undefined;
  const { name, year } = state.race.meta;
  document.title = `${year} ${name}, Lights Out`;
  const title = $("race-title");
  title.innerHTML = `<span class="race-name"></span><small></small>`;
  title.querySelector(".race-name").textContent = name;
  title.querySelector("small").textContent = [state.race.meta.circuit, year].filter(Boolean).join(" ");
  buildLeaderboard();
  buildTimingScreen();
  buildFilters();
  buildMoments();
  buildTimeline();
  state.camera = CAMERAS.includes(camera) ? camera : "overview";
  await setView(view);
  if (token !== loadToken) return;
  onSelectionChanged();
  refresh();
  lastStatus = statusAt(state.t)?.kind ?? null;
}

function formatDate(date) {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
}

function circuitCard(race) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "circuit";
  if (race.winnerColor) {
    button.style.setProperty("--team", race.winnerColor);
    button.style.setProperty("--on-team", inkOn(race.winnerColor));
  }
  const outline = race.outline
    ? `<svg viewBox="0 0 100 100" aria-hidden="true"><path class="base" d="${race.outline}"/><path class="lap" pathLength="1" d="${race.outline}"/></svg>`
    : "";
  button.innerHTML = `${outline}<strong></strong><span class="when"></span><span class="won"></span>`;
  button.querySelector("strong").textContent = race.name;
  button.querySelector(".when").textContent = formatDate(race.date);
  button.querySelector(".won").textContent = race.winner ? `Won by ${race.winner}` : "";
  button.addEventListener("click", () => {
    history.pushState({}, "", `?race=${race.slug}`);
    loadRace(race.slug);
  });
  return button;
}

function showPicker() {
  loadToken += 1;
  cancelStart();
  state.race = null;
  setPlaying(false);
  document.title = "Lights Out";
  $("replay").hidden = true;
  $("picker").hidden = false;
  window.scrollTo(0, 0);
}

function buildPicker() {
  const holder = $("seasons");
  const years = [...new Set(state.races.map((race) => race.year))];
  holder.replaceChildren(...years.map((year) => {
    const section = document.createElement("section");
    section.className = "season";
    const heading = document.createElement("h2");
    heading.textContent = year;
    const grid = document.createElement("div");
    grid.className = "circuits";
    grid.append(...state.races.filter((race) => race.year === year).map(circuitCard));
    section.append(heading, grid);
    return section;
  }));
}

function route() {
  const params = new URLSearchParams(location.search);
  const slug = params.get("race");
  if (state.races.some((race) => race.slug === slug)) {
    state.multiview = params.get("layout") === "multi";
    loadRace(slug, Number(params.get("t")) || 0, (params.get("drivers") ?? "").split(","),
      params.get("view") === "map" ? "map" : "3d", params.get("camera") ?? state.camera);
  } else {
    showPicker();
  }
}

async function start() {
  wireControls();
  wireTimeline();
  wireGapChart();
  try {
    const response = await fetch("data/index.json");
    if (!response.ok) throw new Error(`race list returned ${response.status}`);
    state.races = (await response.json()).races;
    buildPicker();
    route();
  } catch (error) {
    $("picker").hidden = false;
    const message = document.createElement("p");
    message.className = "picker-error";
    message.textContent = `The race list did not load (${error.message}). Check your connection and reload the page.`;
    $("seasons").replaceChildren(message);
  }
}

start();
