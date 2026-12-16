'use strict';

// Shared by the controller, task picker, and wrist input modes.
const $ = (id) => document.getElementById(id),
  all = (q) => Array.from(document.querySelectorAll(q));
const sides = ['left', 'right'],
  cn = { left: '左', right: '右' },
  axes = 'XYZRPW'.split('');
const text = (id, v) => ($(id).textContent = v),
  fmt = (n) => (Math.abs(n) < 0.05 ? '0.0' : n.toFixed(1));
let idSeq = 0;
function makeId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const b = new Uint8Array(16);
    crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (v) => v.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  return 'id-' + Date.now().toString(36) + '-' + (++idSeq).toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}
let tasks = [],
  selected = 'stack_blocks',
  episode = null,
  config = null,
  current = null,
  connected = false,
  busy = false,
  fatal = false,
  ws,
  waiting = null,
  occupied = false,
  replaced = false,
  previewMode = false,
  previewSeq = 0,
  previewWarned = false,
  everConnected = false,
  last = null,
  latest = 0,
  zoom = 0,
  pending = null;
const warnOperator = (msg) => logEvent(msg, 'warn');
let dojoAvailable = true,
  twinAvailable = false,
  rtcAvailable = false,
  benchmarks = {},
  rtcPc = null,
  rtcDc = null,
  rtcRaf = 0,
  rtcStarting = null;
const rtcVideos = [0, 1, 2].map(() => {
  const v = document.createElement('video');
  v.autoplay = true;
  v.muted = true;
  v.playsInline = true;
  return v;
});

function rtcConnected() {
  return !!rtcPc && !!rtcDc && rtcDc.readyState === 'open';
}

function stopRtc(notify = true) {
  if (rtcRaf) {
    cancelAnimationFrame(rtcRaf);
    rtcRaf = 0;
  }
  const had = !!rtcPc;
  if (rtcDc) {
    rtcDc.onmessage = rtcDc.onopen = rtcDc.onclose = null;
    try {
      rtcDc.close();
    } catch {}
    rtcDc = null;
  }
  if (rtcPc) {
    rtcPc.ontrack = rtcPc.onicecandidate = rtcPc.onconnectionstatechange = null;
    try {
      rtcPc.close();
    } catch {}
    rtcPc = null;
  }
  for (const v of rtcVideos) v.srcObject = null;
  if (notify && had && connected && ws?.readyState === 1) {
    ws.send(JSON.stringify({ id: makeId(), op: 'rtc_close', episode }));
  }
}

function renderRtcLoop() {
  if (!rtcConnected() || !current?.running) {
    rtcRaf = 0;
    return;
  }
  const canvases = all('.screens canvas');
  const count = (current.views || defaultViews).length;
  const nextRects = [];
  for (let i = 0; i < count; i++) {
    const v = rtcVideos[i];
    if (v.readyState >= 2 && v.videoWidth > 0) {
      nextRects[i] = drawView(canvases[i], v);
      if (i === zoom && $('zoom').open) zoomImage.getContext('2d').drawImage(canvases[i], 0, 0);
    } else if (viewRects[i]) {
      nextRects[i] = viewRects[i];
    }
  }
  if (nextRects.length) viewRects = nextRects;
  showGrid();
  rtcRaf = requestAnimationFrame(renderRtcLoop);
}

function startRtc() {
  if (rtcConnected()) return Promise.resolve(true);
  if (rtcStarting) return rtcStarting;
  if (!rtcAvailable || !window.RTCPeerConnection || !connected || !episode)
    return Promise.resolve(false);
  stopRtc(false);
  rtcStarting = new Promise(async (resolve) => {
    const socket = ws;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      rtcStarting = null;
      if (!ok) stopRtc(false);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 2500);
    try {
      const pc = (rtcPc = new RTCPeerConnection());
      let videoIdx = 0;
      pc.ontrack = (ev) => {
        const idx = videoIdx++;
        if (idx < rtcVideos.length) {
          rtcVideos[idx].srcObject = ev.streams[0] || new MediaStream([ev.track]);
          rtcVideos[idx].play().catch(() => {});
        }
      };
      pc.onicecandidate = (ev) => {
        if (ev.candidate && socket === ws && ws.readyState === 1) {
          ws.send(
            JSON.stringify({
              id: makeId(),
              op: 'rtc_ice',
              episode,
              candidate: ev.candidate.toJSON(),
            }),
          );
        }
      };
      pc.onconnectionstatechange = () => {
        if (pc !== rtcPc) return;
        if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) {
          if (!settled) {
            clearTimeout(timer);
            finish(false);
          } else {
            stopRtc(false);
          }
        }
      };
      for (let i = 0; i < 3; i++) pc.addTransceiver('video', { direction: 'recvonly' });
      const dc = (rtcDc = pc.createDataChannel('telemetry', { ordered: true }));
      dc.onopen = () => {
        if (pc !== rtcPc) return;
        clearTimeout(timer);
        finish(true);
      };
      dc.onclose = () => {
        if (pc === rtcPc && rtcRaf) {
          cancelAnimationFrame(rtcRaf);
          rtcRaf = 0;
        }
      };
      dc.onmessage = ({ data }) => {
        if (pc !== rtcPc || !connected) return;
        try {
          const msg = JSON.parse(data);
          if (msg.type === 'telemetry') applyTelemetry(msg);
        } catch {}
      };
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const offerId = makeId();
      pc._offerId = offerId;
      pc._onAnswer = async (ans) => {
        try {
          if (pc !== rtcPc) return;
          await pc.setRemoteDescription({ type: ans.sdpType || 'answer', sdp: ans.sdp });
        } catch {
          clearTimeout(timer);
          finish(false);
        }
      };
      if (socket !== ws || ws.readyState !== 1) {
        clearTimeout(timer);
        finish(false);
        return;
      }
      ws.send(
        JSON.stringify({
          id: offerId,
          op: 'rtc_offer',
          episode,
          sdp: pc.localDescription.sdp,
          sdpType: pc.localDescription.type,
        }),
      );
    } catch {
      clearTimeout(timer);
      finish(false);
    }
  });
  return rtcStarting;
}

async function startContinuous() {
  if (previewMode) {
    warnOperator('当前为静态前端预览，无法开启后台连续仿真；请本地部署后运行 bash console.sh start');
    $('clock').value = 'step';
    lock();
    return;
  }
  if (!connected || !current || busy || current.end) return;
  const ok = await startRtc();
  if (!connected || !current || busy || current.end) return;
  if (!ok && rtcAvailable) logEvent('WebRTC 不可用，已回退 WebSocket 连续传输', 'warn');
  send('run', { rtc: ok });
}
const activePlatform = () => config?.platform || 'dojo';
const isTwin = () => activePlatform() === 'twin';
const externalNames = {
  lab: 'RoboLab',
  robocoliseum: 'RoboColiseum',
  libero: 'LIBERO',
  liberopro: 'LIBERO-Pro 2.0',
};
const isExternal = (key = activePlatform()) => Object.hasOwn(externalNames, key);
const singleArm = (key = activePlatform()) => ['lab', 'libero', 'liberopro'].includes(key);
const binaryGrip = () => current?.binaryGrip ?? (activePlatform() === 'lab' && !!config?.standard);
const activeSides = () => (singleArm() ? ['left'] : sides);

// Picker state is independent of the live episode. Task IDs can occur in multiple suites.
function layoutCount(key, id) {
  if (previewMode) {
    if (key === 'dojo') return tasks.find((t) => t.id === id)?.layouts || 1;
    if (key === 'twin') return catalogs.get('twin')?.find((t) => t.id === id) ? 50 : 0;
    return catalogs.get(key)?.find((t) => t.id === id) ? 1 : 0;
  }
  if (key === 'dojo') return dojoAvailable ? tasks.find((t) => t.id === id)?.layouts || 0 : 0;
  if (key === 'twin') return twinAvailable ? 50 : 0;
  const count = isExternal(key) && benchmarks[key]?.tasks?.[id];
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}
const hasStandard = (key) =>
  previewMode
    ? ['dojo', 'twin', 'libero', 'liberopro', 'lab'].includes(key)
    : isExternal(key)
      ? benchmarks[key]?.standard === true
      : key === 'dojo' || key === 'twin';
const availableTask = (key, id) => connected && layoutCount(key, id) > 0;
const canLaunch = () => !!selected && availableTask(platformKey, selected);

function canReset() {
  if (!config) return false;
  const key = activePlatform();
  return (
    !isExternal(key) ||
    (config.seed < layoutCount(key, config.task) && (!config.standard || hasStandard(key)))
  );
}

function nameOf(id, key = activePlatform()) {
  if (key === 'dojo') return tasks.find((t) => t.id === id)?.name || id;
  const task = catalogs.get(key)?.find((t) => t.id === id);
  return (
    (locale === 'zh' && task?.nameZh) ||
    task?.name ||
    (key === activePlatform() && current?.task === id && current.instruction) ||
    id
  );
}

// Activity log and controls for the current episode.
let work = '',
  motionLog = null;

function logEvent(msg, tone = '', step = current?.step, details = []) {
  const line = document.createElement('div');
  const time = document.createElement('time');
  time.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const badge = document.createElement('span');
  badge.textContent = step == null ? '—' : '#' + step;
  const note = document.createElement(details.length ? 'details' : 'span');
  note.className = tone;
  if (details.length) {
    const title = document.createElement('summary'),
      body = document.createElement('div');
    title.textContent = msg;
    body.textContent = details.join('\n');
    note.append(title, body);
  } else note.textContent = msg;
  line.append(time, badge, note);
  $('events').prepend(line);
  while ($('events').childElementCount > 80) $('events').lastChild.remove();
  $('events').scrollTop = 0;
  return line;
}

function motionLabel(d) {
  const pieces = [];
  for (const s of sides) {
    const p = d.poses?.[s],
      g = d.grips?.[s],
      a = [];
    if (p && p === home[s]) a.push('HOME');
    else if (p && d.absolute) a.push('ABS');
    else if (p)
      p.forEach((v, i) => {
        if (v) a.push(axes[i] + (v > 0 ? '+' : '') + Number(v.toFixed(2)) + (i < 3 ? 'mm' : '°'));
      });
    else if (d.target?.[s]) a.push('XYZRPW');
    if (g != null) a.push('G' + g + '%');
    if (a.length) pieces.push((s === 'left' ? 'L' : 'R') + ' ' + a.join(' '));
  }
  return pieces.join(' · ') || 'MOVE';
}

function clearMotionLog() {
  motionLog?.line.remove();
  motionLog = null;
}
$('clearLog').onclick = () => $('events').replaceChildren();

function describe(d) {
  if (d.op === 'open')
    return (
      '正在加载 ' +
      nameOf(d.task || d.config?.task || config?.task, d.platform || d.config?.platform || 'dojo')
    );
  if (d.op === 'advance') return '推进仿真';
  if (d.op === 'pause') return '正在暂停';
  if (d.op === 'run') return '启动连续运行';
  const poses = d.poses || d.target || {},
    g = d.grips || {};
  const label = (a) => (Object.keys(a).length > 1 ? '双' : Object.hasOwn(a, 'left') ? '左' : '右');
  return Object.keys(poses).length
    ? label(poses) + '臂移动中' + (Object.keys(g).length ? ' · 同步夹爪' : '')
    : Object.keys(g).length
      ? label(g) + '夹爪调整中'
      : '执行中';
}

function indicator() {
  const error =
    !connected || fatal || last?.type === 'error' || (current?.end && current.end !== 'success');
  const moving = busy || waiting !== null || current?.running;
  const v = previewMode
    ? '静态预览'
    : !connected
      ? '连接中断'
      : fatal
      ? '仿真异常'
      : busy
        ? work || '执行中'
        : waiting !== null
          ? '同步画面中'
          : !current
            ? '等待选择任务'
            : current.end
              ? $('result').textContent
              : current.running
                ? '连续运行中'
                : last?.type === 'error'
                  ? '指令未执行'
                  : '等待指令';
  $('lamp').className =
    'lamp ' + (previewMode ? 'busy' : error && !busy ? 'bad' : moving || !current ? 'busy' : 'ready');
  text('lamp', v);
}

function status(msg, ok = false) {
  text('socket', msg);
  $('socket').classList.toggle('ok', ok);
  $('socket').classList.toggle('preview', previewMode);
}

function lock() {
  indicator();
  const playing = wrist.active();
  const ready = !!(
    connected &&
    !fatal &&
    !busy &&
    !playing &&
    current &&
    !current.end &&
    current.episode === episode &&
    waiting === null
  );
  const running = !!current?.running;
  const controls = $('controls');
  const locked = !ready;
  if (controls.disabled !== locked) controls.disabled = locked;
  controls.classList.toggle(
    'inFlight',
    !!(connected && current && !fatal && !current.end && (busy || waiting !== null)),
  );
  for (const tab of $('inputModes').children) tab.disabled = playing;
  $('pick').disabled = playing || busy || running || (waiting !== null && !fatal);
  $('open').disabled = !canLaunch() || busy || running;
  $('reset').disabled = !connected || playing || busy || running || !canReset();
  $('advance').disabled = !ready || running;
  $('clock').disabled = !ready;
  $('advance').hidden = $('clock').value === 'auto';
  $('pause').hidden = !playing && !running && $('clock').value !== 'auto' && !(busy && current);
  $('pause').disabled = !connected || !current || fatal || !!current.end;
  text('pause', playing || running || busy ? 'Ⅱ　暂停' : '▷　继续');
  if ($('pause').hidden !== keysPauseHidden || $('advance').hidden !== keysStepHidden)
    paintKeyHints(true);
}
let timing = null;

function updateElapsed() {
  if (timing) text('elapsed', ((performance.now() - timing.start) / 1000).toFixed(1) + ' s');
}

function stopElapsed(reset = true) {
  clearInterval(timing?.timer);
  if (reset) text('elapsed', '—');
  else updateElapsed();
  timing = null;
}

function finishElapsed() {
  if (timing && timing.id === last?.id && waiting === null) stopElapsed(false);
}

const previewImages = new Map();
function loadPreviewImage(url) {
  if (!previewImages.has(url)) {
    const img = new Image();
    img.src = url;
    previewImages.set(
      url,
      img.decode().then(() => img),
    );
  }
  return previewImages.get(url);
}

const defaultPreviewHome = (single) =>
  single
    ? { left: [320.0, 0.0, 980.0, 180.0, 0.0, 0.0] }
    : {
        left: [-237.8, -110.2, 1024.5, 0.0, 42.0, 90.0],
        right: [241.6, -108.5, 1024.5, 0.0, 42.0, 90.0],
      };

const defaultPreviewJoints = () => [0, 28, -42, 0, 14, 0];

async function renderPreviewViews(urls, views, d, first) {
  try {
    const imgs = await Promise.all(urls.map(loadPreviewImage));
    if (!previewMode || d.episode !== episode) return;
    if (
      first ||
      views.length !== (current?.views || defaultViews).length ||
      views.some((v, i) => v !== (current?.views || defaultViews)[i])
    ) {
      setViews(views);
      clearMeasure();
    }
    const canvases = all('.screens canvas');
    viewRects = imgs.map((im, i) => drawView(canvases[i], im));
    if ($('zoom').open) zoomImage.getContext('2d').drawImage(canvases[zoom], 0, 0);
    current = d;
    showGrid();
    applyState(d, first, views);
  } catch {}
}

function openPreviewTask(cfg, initial = false) {
  stopElapsed();
  const nextCfg = {
    platform: cfg.platform || 'dojo',
    task: cfg.task || 'stack_bowls_random',
    seed: Number.isFinite(cfg.seed) ? cfg.seed : 0,
    standard: !!cfg.standard,
  };
  if (nextCfg.platform === 'dojo') delete nextCfg.platform;
  config = nextCfg;
  episode = 'preview-' + ++previewSeq;
  fatal = false;
  busy = false;
  waiting = null;
  last = null;
  latest = 0;
  pending = null;
  clearEpisode();
  $('picker').close();
  const key = activePlatform();
  const single = singleArm(key);
  const homes = defaultPreviewHome(single);
  home = {};
  for (const s of activeSides()) home[s] = homes[s].slice();
  const taskObj = (key === 'dojo' ? tasks : catalogs.get(key) || []).find(
    (t) => t.id === config.task,
  );
  const taskStill =
    key === 'dojo'
      ? null
      : taskObj?.worldViews?.[0]?.poster || taskObj?.mainPoster || taskObj?.image || null;
  const urls = taskStill
    ? [taskStill]
    : ['preview/cam0.jpg', 'preview/cam1.jpg', 'preview/cam2.jpg'];
  const views = taskStill ? [nameOf(config.task, key)] : defaultViews.slice();
  const arms = {};
  for (const s of activeSides()) {
    arms[s] = { pose: homes[s].slice(), joints: defaultPreviewJoints(), grip: 100, opening: 100 };
  }
  const d = {
    episode,
    platform: key,
    task: config.task,
    seed: config.seed,
    standard: config.standard,
    step: 0,
    seq: 1,
    commands: 0,
    views,
    images: urls.map(() => ''),
    arms,
    instruction:
      taskObj?.instruction || nameOf(config.task, key),
    detail: '静态前端预览模式：当前展示默认预览画面与模拟面板状态，如需真实物理仿真请本地部署后启动 bash console.sh start。',
    judged: false,
  };
  loadHome(d);
  renderPreviewViews(urls, views, d, true);
  logEvent(
    initial
      ? '已进入静态前端预览模式（无后台模型服务），可点击切换视角、缩放测距、试用 1D/2D/6D 面板或浏览任务；如需真实仿真，请本地部署后端。'
      : '已切换预览任务：' + nameOf(config.task, key) + '（静态预览仅展示前端交互，真实仿真请本地部署后端）',
    initial ? 'warn' : '',
    0,
  );
}

function enterPreviewMode() {
  if (previewMode) return;
  previewMode = true;
  connected = true;
  everConnected = true;
  dojoAvailable = true;
  twinAvailable = true;
  preloading = false;
  rtcAvailable = false;
  occupied = false;
  replaced = false;
  $('previewNotice').hidden = false;
  status('静态预览 · 需本地部署', false);
  updatePlatforms();
  const pickTask =
    tasks.find((t) => t.id === 'stack_bowls_random')?.id ||
    tasks.find((t) => t.id === 'stack_blocks')?.id ||
    tasks[0]?.id ||
    'stack_bowls_random';
  openPreviewTask({ task: pickTask, seed: 0, standard: false }, true);
}

function previewMove(id, data) {
  if (!current) return;
  const arms = structuredClone(current.arms);
  const poses = data.poses || {};
  const grips = data.grips || {};
  const target = {};
  for (const s of activeSides()) {
    const a = arms[s];
    if (Array.isArray(poses[s]) && poses[s].length === 6) {
      if (data.absolute) {
        a.pose = poses[s].map((v, i) => (Number.isFinite(v) ? v : a.pose[i]));
      } else {
        a.pose = a.pose.map((v, i) => v + (Number(poses[s][i]) || 0));
      }
      target[s] = a.pose.slice();
    }
    if (grips[s] != null && Number.isFinite(Number(grips[s]))) {
      const g = Math.max(0, Math.min(100, Number(grips[s])));
      a.grip = g;
      a.opening = g;
    }
  }
  const nextStep = current.step + 1;
  const nextSeq = current.seq + 1;
  const next = {
    ...current,
    step: nextStep,
    seq: nextSeq,
    commands: (current.commands || 0) + 1,
    arms,
  };
  applyTelemetry(next);
  const reply = {
    id,
    type: 'done',
    op: 'move',
    episode,
    step: nextStep,
    frameSeq: nextSeq,
    used: 1,
    message: '执行完成',
    target,
    grips,
  };
  receipt(reply);
  wrist.onReply(reply);
  wrist.checkFrame();
  if (!previewWarned) {
    previewWarned = true;
    logEvent(
      '当前无后台模型服务，画面保持默认预览图；如需驱动真实机械臂仿真，请本地运行 bash console.sh start',
      'warn',
      nextStep,
    );
  }
}

function send(op, data = {}) {
  if (previewMode) {
    if (op === 'open') {
      openPreviewTask(data);
      return 'preview-open';
    }
    if (op === 'advance' || op === 'pause' || op === 'run') {
      logEvent('当前为静态前端预览（无后台仿真步进服务），请在本地运行 bash console.sh start', 'warn');
      lock();
      return null;
    }
    if (op === 'move') {
      const id = makeId();
      setTimeout(() => {
        if (previewMode) previewMove(id, data);
      }, 35);
      return id;
    }
    return null;
  }
  if (!connected || ws.readyState !== 1 || (busy && op !== 'pause')) return;
  if (
    op === 'move' &&
    singleArm() &&
    ((data.mode && data.mode !== 'single') ||
      data.poses?.right != null ||
      data.grips?.right != null)
  )
    return;
  const id = makeId();
  work = describe({ op, ...data });
  if (op === 'move' && data.poses && Object.keys(data.poses).length === 1) {
    followArm = Object.keys(data.poses)[0] || followArm;
    showGrid();
  }
  if (op === 'move') {
    const label = motionLabel(data);
    motionLog = { id, label, line: logEvent('… ' + label, 'working motion') };
  }
  if (op !== 'pause') {
    busy = true;
    pending = id;
  }
  lock();
  if (op === 'move' || op === 'advance') {
    stopElapsed();
    timing = { id, start: performance.now(), timer: setInterval(updateElapsed, 100) };
    updateElapsed();
  }
  ws.send(JSON.stringify({ id, op, episode, ...data }));
  return id;
}

// Build requests from the picker without changing the active episode.
let preloading = false,
  preloadTimer,
  loadTimer,
  loadStart;

function requested() {
  return {
    ...(platformKey === 'dojo' ? {} : { platform: platformKey }),
    task: selected,
    ...(platformKey === 'liberopro' && $('proCase').value && $('proCase').value !== 'BASE'
      ? { proCase: $('proCase').value }
      : {}),
    standard: hasStandard(platformKey) && $('standard').value === 'yes',
    seed: +$('seed').value,
  };
}

function schedulePreload() {
  clearTimeout(preloadTimer);
  text('opening', '');
  if (!preloading || platformKey !== 'dojo') return;
  preloadTimer = setTimeout(() => {
    if (
      !connected ||
      ws.readyState !== 1 ||
      busy ||
      platformKey !== 'dojo' ||
      !selected ||
      !$('picker').open
    )
      return;
    ws.send(JSON.stringify({ id: makeId(), op: 'preload', episode, ...requested() }));
  }, 300);
}

function loading(stage) {
  const labels = {
    prepare: '准备仿真环境',
    scene: '加载场景和物体',
    settle: '检查场景稳定性',
    camera: '同步相机',
  };
  const label = labels[stage] || '正在加载场景';
  if ($('loading').hidden) {
    $('loading').hidden = false;
    loadStart = performance.now();
    const update = () =>
      text('loadTime', ((performance.now() - loadStart) / 1000).toFixed(1) + ' s');
    update();
    loadTimer = setInterval(update, 200);
  }
  text('loadStage', label);
  if (stage) logEvent(label, 'working');
}

function stopLoading() {
  clearInterval(loadTimer);
  $('loading').hidden = true;
}

function modelName() {
  if (!isExternal()) return isTwin() ? 'RoboTwin 2.0　·　ALOHA AgileX' : 'RoboDojo　·　ARX X5 × 2';
  const suite = externalNames[activePlatform()];
  const detail =
    current?.detail || catalogs.get(activePlatform())?.find((t) => t.id === config.task)?.robot;
  if (!detail) return suite;
  return detail.includes(suite) ? detail : suite + ' · ' + detail;
}

function updateWorkspace() {
  $('gripleft').step = binaryGrip() ? '100' : '1';
  const title = singleArm() ? '单机械臂仿真控制台' : '双臂仿真控制台';
  text('workspaceTitle', title);
  document.title = 'RUAWeb · ' + translated(title);
  const model = document.querySelector('.model');
  model.textContent = model.title = modelName();
  text('task', config ? nameOf(config.task) : '等待选择');
  text('rule', config?.standard ? (isTwin() ? '官方步数上限' : '标准评测') : '自由练习');
  for (const s of sides) {
    const line = $('poseLine').querySelector('[data-side="' + s + '"]');
    line.hidden = singleArm() && s === 'right';
    const name = singleArm() ? '机械臂' : cn[s] + '臂';
    const n = current?.arms[s]?.joints?.length;
    line.querySelector('strong').textContent = name;
    document.querySelector('#both .panel.' + s + ' h3').textContent =
      name + (isExternal() && n ? ' · ' + n + labelFor(' axes', ' 轴') : '');
    $('home' + s).disabled = line.hidden || !home[s];
  }
}

const defaultViews = ['头部主视角', '左腕', '右腕'];

// The ruler and calibrated projection use a 640 × 480 surface. Keep the
// inverse fit for pixel measurements on uncalibrated, letterboxed feeds.
let viewRects = [];

function drawView(canvas, image) {
  const { width, height } = canvas;
  const iw = image.videoWidth || image.naturalWidth || width,
    ih = image.videoHeight || image.naturalHeight || height;
  const scale = Math.min(width / iw, height / ih);
  const w = iw * scale,
    h = ih * scale;
  const x = (width - w) / 2,
    y = (height - h) / 2;
  const ctx = canvas.getContext('2d');
  if (x > 0 || y > 0) {
    ctx.fillStyle = '#2d2926';
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(image, x, y, w, h);
  return { x, y, w, h, scale };
}

function setViews(views) {
  const n = views.length;
  screens.dataset.views = n;
  for (const [i, figure] of all('.screens figure').entries()) {
    figure.hidden = i >= n;
    if (figure.hidden) figure.querySelector('canvas').getContext('2d').clearRect(0, 0, 640, 480);
    figure.querySelector('figcaption').textContent = views[i]
      ? '0' + (i + 1) + '　' + views[i]
      : '';
  }
  if ($('zoom').open) {
    if (zoom >= n) $('zoom').close();
    else text('zoomName', views[zoom]);
  }
}

function clearEpisode() {
  current = null;
  home = {};
  viewRects = [];
  followArm = 'left';
  hoverPixel = null;
  document.body.classList.toggle('single-arm', singleArm());
  wrist.reset();
  heldKeys.clear();
  paintKeyHints();
  if ($('keys').open) {
    recording = null;
    keyGrid();
  }
  if ($('zoom').open) $('zoom').close();
  setViews(isExternal() ? [''] : defaultViews);
  const right = planeSelect.querySelector('[value=right]');
  right.hidden = right.disabled = singleArm();
  planeSelect.value = localStorage.getItem(planePreference) || 'auto';
  if (!planeSelect.value || (singleArm() && planeSelect.value === 'right'))
    planeSelect.value = 'auto';
  platformKey = activePlatform();
  selected = config?.task;
  if (platformKey !== 'dojo' && !catalogs.has(platformKey)) {
    const key = platformKey;
    ensureCatalog(key)
      .then(() => {
        if (activePlatform() === key) updateWorkspace();
      })
      .catch(() => {});
  }
  clearMotionLog();
  stopLoading();
  clearMeasure();
  showGrid();
  waiting = null;
  last = null;
  latest = 0;
  $('events').replaceChildren();
  for (const el of all('canvas')) el.getContext('2d').clearRect(0, 0, 640, 480);
  $('stageMetric').hidden = true;
  $('used').title = '';
  $('score').classList.remove('unjudged');
  $('score').removeAttribute('data-locale-title');
  $('score').title = '';
  stopElapsed();
  for (const id of ['score', 'used', 'count', 'result', 'stamp']) text(id, '—');
  updateWorkspace();
  $('clock').value = 'step';
  for (const s of sides) $('grip' + s).value = 100;
  for (const el of all('#states b')) el.textContent = '—';
  for (const slider of [$('distanceRange'), $('angleRange')]) slider.value = slider.defaultValue;
  syncSliders();
}

function receipt(d) {
  if (!d?.message) return;
  const warn =
    d.type === 'error' || (d.missed && !d.end) || d.stopped || (d.end && d.end !== 'success');
  const outcome = {
    success: '任务成功',
    failed: '任务失败',
    limit: '达到评测步数上限',
    unstable: '场景异常',
  }[d.end];
  const entry = motionLog && motionLog.id === d.id ? motionLog : null;
  if (!entry && d.op !== 'move') {
    logEvent(outcome || d.message, warn ? 'warn' : 'ok', d.step);
    return;
  }
  const label = entry?.label || motionLabel(d);
  if (entry) clearMotionLog();
  const info = [],
    errors = [];
  for (const s of sides) {
    const arm = s === 'left' ? 'L' : 'R',
      target = d.target?.[s],
      e = d.errors?.[s],
      g = d.grips?.[s];
    if (target) info.push(arm + ' XYZRPW [' + target.map(fmt).join(', ') + ']');
    if (g != null) info.push(arm + ' G ' + g + '%');
    if (e) errors.push('ε ' + e[0].toFixed(2) + 'mm / ' + e[1].toFixed(2) + '°');
  }
  if (d.used != null) info.push('Δstep ' + d.used);
  const issue = warn || (!outcome && d.message !== '执行完成');
  const code =
    { success: 'PASS', failed: 'FAIL', limit: 'LIMIT', unstable: 'UNSTABLE' }[d.end] ||
    (d.stopped
      ? 'STOP'
      : d.missed
        ? 'MISS'
        : /逆解/.test(d.message)
          ? 'IK'
          : /夹爪尚未到位/.test(d.message)
            ? 'GRIP'
            : issue
              ? 'ERR'
              : '');
  if (outcome || issue) info.unshift(outcome || d.message);
  const summary = [(issue ? '! ' : '✓ ') + label, code, ...errors].filter(Boolean).join(' · ');
  logEvent(summary, issue ? 'warn motion' : 'ok motion', d.step, info);
}

// Frames can finish decoding out of order or after a new socket takes over.
async function paint(d, socket) {
  try {
    if (
      d.episode !== episode ||
      d.seq <= latest ||
      (d.platform || 'dojo') !== activePlatform() ||
      d.task !== config?.task
    )
      return;
    latest = d.seq;
    const views = d.views ?? (isExternal() ? null : defaultViews);
    if (
      !Array.isArray(views) ||
      views.length < 1 ||
      views.length > 3 ||
      views.length !== d.images.length ||
      !views.every((v) => typeof v === 'string' && v.length) ||
      !activeSides().every((s) => d.arms?.[s]?.pose?.length === 6)
    )
      throw Error('画面不完整');
    const imgs = await Promise.all(
      d.images.map((v) => {
        const img = new Image();
        img.src = 'data:image/jpeg;base64,' + v;
        return img.decode().then(() => img);
      }),
    );
    if (socket !== ws || !connected || d.episode !== episode || latest !== d.seq) return;
    // Workers provide calibrated views at the projection's native resolution.
    if (d.camera && imgs.some((i) => i.naturalWidth !== 640 || i.naturalHeight !== 480))
      throw Error('画面不完整');
    const first = !current;
    if (
      first ||
      views.length !== current.images.length ||
      views.some((v, i) => v !== (current.views || defaultViews)[i])
    ) {
      setViews(views);
      clearMeasure();
    }
    const canvases = all('.screens canvas');
    viewRects = imgs.map((im, i) => drawView(canvases[i], im));
    if ($('zoom').open) zoomImage.getContext('2d').drawImage(canvases[zoom], 0, 0);
    if (
      !first &&
      activePlatform() === 'liberopro' &&
      d.instruction &&
      d.instruction !== current.instruction
    )
      logEvent(d.instruction, '', d.step);
    current = d;
    showGrid();
    applyState(d, first, views);
    if (d.running && rtcConnected() && !rtcRaf) rtcRaf = requestAnimationFrame(renderRtcLoop);
  } catch (e) {
    if (socket !== ws || !connected || d.episode !== episode || latest !== d.seq) return;
    wrist.abort();
    stopElapsed();
    waiting = d.step;
    warnOperator('画面滞后 · 当前步未完整解码，请重连');
    lock();
  } finally {
    if (socket === ws && connected && socket.readyState === 1)
      socket.send(JSON.stringify({ op: 'ack', seq: d.seq }));
  }
}

function applyTelemetry(d) {
  if (
    d.episode !== episode ||
    d.seq <= latest ||
    (d.platform || 'dojo') !== activePlatform() ||
    d.task !== config?.task
  )
    return;
  latest = d.seq;
  const views = d.views ?? current?.views ?? (isExternal() ? null : defaultViews);
  if (!views || !activeSides().every((s) => d.arms?.[s]?.pose?.length === 6)) return;
  d.images = current?.images || views.map(() => '');
  current = d;
  applyState(d, false, views);
  if (d.running && rtcConnected() && !rtcRaf) rtcRaf = requestAnimationFrame(renderRtcLoop);
  if (!d.running || d.end) stopRtc(false);
}

function applyState(d, first, views) {
    if (d.end && !first && !busy) logEvent('回合结束 · ' + d.end);
    if (Number.isInteger(d.seed) && config.seed !== d.seed) {
      const reason = isTwin()
        ? labelFor('Unstable scene, switched seed', '初始场景不稳定，已切换布局')
        : labelFor('Layout changed', '布局已切换');
      logEvent(reason + ' ' + config.seed + ' → ' + d.seed, isTwin() ? 'warn' : '', d.step);
      config = { ...config, seed: d.seed };
      if (!$('picker').open) {
        $('seed').max = Math.max(d.seed, layoutCount(activePlatform(), d.task) - 1);
        $('seed').value = d.seed;
        refreshSlider($('seed'));
      }
    }
    if (first) {
      loadHome(d);
      if (isExternal() && d.instruction) logEvent(d.instruction, '', d.step);
      for (const side of activeSides()) $('grip' + side).value = Math.round(d.arms[side].grip);
      if (!$('loading').hidden) {
        stopLoading();
        logEvent(
          '画面已就绪 · ' + ((performance.now() - loadStart) / 1000).toFixed(2) + ' s',
          'ok',
          d.step,
        );
      }
      text('opening', '');
      updateWorkspace();
      $('clock').value = d.running ? 'auto' : 'step';
      syncSliders();
    }
    if (waiting !== null && d.step >= waiting) waiting = null;
    finishElapsed();
    text(
      'stamp',
      previewMode
        ? 'STEP ' + String(d.step).padStart(4, '0') + '  ·  默认预览图'
        : 'STEP ' + String(d.step).padStart(4, '0') + '  ·  布局 ' + d.seed,
    );
    text(
      'result',
      previewMode
        ? '仅界面预览'
        : { success: '已成功', failed: '任务失败', unstable: '场景异常', limit: '已达步数上限' }[
            d.end
          ] || '进行中',
    );
    $('result').className = d.end ? (d.end === 'success' ? 'ok' : 'warn') : '';
    const scoring =
      d.score == null ? (d.judged === false ? '自由练习 · 无判定' : '仅判定成败') : '官方评分';
    $('score').classList.toggle('unjudged', d.score == null && d.judged === false);
    text('score', d.score == null ? scoring : d.score + ' 分');
    $('score').setAttribute('data-locale-title', scoring);
    $('score').title = translated(scoring);
    const limited = d.standard && Number.isFinite(d.limit);
    text('count', d.commands);
    text('used', d.step + (limited ? '/' + d.limit : d.limit == null ? '' : '/∞'));
    $('used').title = limited ? translated('剩余 ' + (d.limit - d.step) + ' 步') : '';
    // Authored instructions for an unjudged scene belong in Details, not progress.
    const stages = d.judged === false ? [] : d.phases || [];
    $('stageMetric').hidden = !stages.length;
    text('stageCount', stages.map((p) => (typeof p === 'string' ? p : p.count)).join(' / '));
    const phases = stages.map((p) => {
      if (typeof p === 'string') return p;
      const kind =
        { paired: '得分项', transition: '顺序阶段', by_count: '计数项' }[p.mode] || '阶段';
      return (
        (p.final ? '终局' : '过程') +
        kind +
        '已触发 ' +
        p.count +
        ' 项' +
        (p.values?.length ? '　档位 ' + p.values.join('、') : '')
      );
    });
    $('stageMetric').title = translated(phases.join('　'));
    for (const s of activeSides()) {
      const a = d.arms[s];
      text('opening' + s, Math.round(a.opening) + '%');
      const line = $('poseLine').querySelector('[data-side="' + s + '"]');
      line.title = (a.joints || []).map((q, i) => 'J' + (i + 1) + ' ' + fmt(q) + '°').join('  ');
      a.pose.forEach((v, i) => text(s + i, fmt(v)));
    }
    lock();
    wrist.checkFrame();
    if (first && initialSim) {
      const key = initialSim;
      initialSim = null;
      if (isExternal(key) && key !== activePlatform() && !$('pick').disabled) showPicker(key);
    }
}

// A deep link chooses a picker once. Reconnecting always follows the live episode.
let initialSim = new URLSearchParams(location.search).get('sim');

function connect() {
  const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  const socket = (ws = new WebSocket(proto + location.host + '/ws'));
  socket.onmessage = ({ data }) => {
    if (ws !== socket) return;
    const d = JSON.parse(data);
    if (d.type === 'replaced') {
      replaced = true;
      occupied = true;
      status('已切换至新页面');
      text('opening', '控制权已被新打开的页面接管，如需恢复请刷新本页。');
      return;
    }
    if (d.type === 'replaced') {
      replaced = true;
      occupied = true;
      status('已切换至新页面');
      text('opening', '控制权已被新打开的页面接管，如需恢复请刷新本页。');
      return;
    }
    if (d.type === 'occupied') {
      occupied = true;
      status('其他页面正在操作');
      text('opening', '另一个页面正在控制，请先关闭该页面。系统会自动重连。');
      return;
    }
    if (d.type === 'preload') {
      const cfg = requested();
      if (
        platformKey === 'dojo' &&
        (d.config.platform || 'dojo') === 'dojo' &&
        $('picker').open &&
        Object.keys(cfg).every((k) => cfg[k] === d.config[k])
      ) {
        $('opening').classList.toggle('prepared', d.ready);
        text('opening', d.ready ? '初始画面已就绪' : '正在后台预加载，可直接启动');
      }
      return;
    }
    if (d.type === 'sync') {
      preloading = !!d.preload;
      // Older RoboDojo servers omit the dojo flag.
      dojoAvailable = d.dojo !== false;
      twinAvailable = !!d.twin;
      rtcAvailable = !!d.rtc;
      benchmarks = d.benchmarks || {};
      connected = true;
      everConnected = true;
      updatePlatforms();
      occupied = false;
      status('服务已连接', true);
      latest = 0;
      waiting = null;
      config = d.config;
      episode = d.episode;
      busy = !!d.active;
      fatal = !!d.last?.fatal;
      pending = d.active?.id;
      if (config) {
        clearEpisode();
        $('picker').close();
        waiting = d.last?.step ?? 0;
        work = d.active ? describe(d.active) : '';
        if (d.active?.op === 'open' || d.active?.type === 'loading') loading(d.active.stage);
        logEvent('已恢复 ' + nameOf(config.task) + ' · 布局 ' + config.seed, '', d.last?.step);
        receipt(d.last);
      } else {
        clearEpisode();
        showPicker(
          isExternal(initialSim) || initialSim === 'twin'
            ? initialSim
            : dojoAvailable
              ? 'dojo'
              : 'libero',
        );
        initialSim = null;
      }
      lock();
      return;
    }
    if (d.type === 'reject') {
      wrist.abort();
      clearMotionLog();
      stopElapsed();
      busy = false;
      pending = null;
      logEvent(d.message, 'warn');
      text('opening', d.message);
      lock();
      return;
    }
    if (d.type === 'accepted') {
      if (d.op === 'open') {
        stopRtc(false);
        fatal = false;
        episode = d.episode;
        config = d.config;
        clearEpisode();
        $('picker').close();
        initialSim = null;
        const url = new URL(location.href);
        if (url.searchParams.has('sim') && url.searchParams.get('sim') !== activePlatform()) {
          url.searchParams.set('sim', activePlatform());
          history.replaceState(history.state, '', url);
        }
        work = describe(d);
        logEvent(work, 'working');
        loading();
      }
      busy = true;
      pending = d.id;
      lock();
      return;
    }
    if (d.type === 'rtc_answer') {
      if (rtcPc && rtcPc._offerId === d.id && rtcPc._onAnswer) rtcPc._onAnswer(d);
      return;
    }
    if (d.type === 'frame') {
      paint(d, socket);
      return;
    }
    if (d.episode !== episode) return;
    if (d.type === 'loading') {
      loading(d.stage);
      return;
    }
    if (d.type === 'target') {
      work = describe(d);
      indicator();
      return;
    }
    if (d.type === 'error' || d.type === 'done') {
      if (pending && d.id !== pending && !d.fatal && d.op === 'pause') return;
      last = d;
      pending = null;
      busy = false;
      fatal = !!d.fatal;
      if (!fatal && (!current || current.step < d.step)) waiting = d.step;
      if (d.type === 'error') stopElapsed();
      else finishElapsed();
      wrist.onReply(d);
      receipt(d);
      lock();
      wrist.checkFrame();
      if (d.fatal) stopLoading();
    }
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    stopRtc(false);
    if (connected) initialSim = null;
    wrist.abort();
    stopElapsed();
    clearMotionLog();
    stopLoading();
    connected = false;
    logEvent('连接中断，仿真将暂停', 'warn');
    lock();
    updatePlatforms();
    if ($('picker').open) catalog();
    if (!occupied && !replaced) {
      status('断线 · 正在恢复');
    }
    if (!everConnected && !previewMode) {
      fetch('health', { mode: 'same-origin' })
        .then((r) => (r.ok ? r.json() : Promise.reject()))
        .then((h) => {
          if (h?.name === 'RUAWeb') setTimeout(connect, 1200);
          else enterPreviewMode();
        })
        .catch(() => enterPreviewMode());
      return;
    }
    if (!replaced) setTimeout(connect, occupied ? 2500 : 1200);
  };
}

// Catalogs are fetched on demand. Only the service can advertise runnable tasks.
let folder = '',
  platformKey = 'dojo';
const catalogs = new Map(),
  requestsInFlight = new Map();
const categories = {
  robocoliseum: [
    'S1 · Instruction Following & Robustness',
    'S1 · Spatial Reasoning',
    'S1 · General Manipulation',
    'S2 · Dexterous Manipulation',
    'S2 · Precision Manipulation',
    'S2 · Whole-Body Coordination',
    'S2 · Cross-Embodiment Transfer',
  ],
  ebench: ['Mobile Long-Horizon', 'Mobile Pick-and-Place', 'Dexterous & Precise'],
  dojo: ['泛化', '精度', '记忆', '长程', '开放'],
  liberopro: ['LIBERO-Spatial', 'LIBERO-Object', 'LIBERO-Goal', 'LIBERO-10'],
  libero: ['LIBERO-Spatial', 'LIBERO-Object', 'LIBERO-Goal', 'LIBERO-100'],
  casa: [
    'Atomic Tasks',
    'Beverage Preparation',
    'Cleaning and Sanitizing',
    'Cooking',
    'Food Preparation',
    'Organizing and Storage',
    'Serving',
  ],
  twin: ['Bimanual Tasks'],
  lab: ['Visual', 'Relational', 'Procedural'],
};
const categoryChinese = {
  'S1 · Instruction Following & Robustness': '第一季 · 指令跟随与鲁棒性',
  'S1 · Spatial Reasoning': '第一季 · 空间推理',
  'S1 · General Manipulation': '第一季 · 通用操作',
  'S2 · Dexterous Manipulation': '第二季 · 灵巧操作',
  'S2 · Precision Manipulation': '第二季 · 精密操作',
  'S2 · Whole-Body Coordination': '第二季 · 全身协调',
  'S2 · Cross-Embodiment Transfer': '第二季 · 跨机型迁移',
  'Mobile Long-Horizon': '移动长程任务',
  'Mobile Pick-and-Place': '移动抓取放置',
  'Dexterous & Precise': '灵巧精细操作',
  'Atomic Tasks': '原子任务',
  'Beverage Preparation': '饮品制作',
  'Cleaning and Sanitizing': '清洁消毒',
  'Cooking': '烹饪',
  'Food Preparation': '食材准备',
  'Organizing and Storage': '整理收纳',
  'Serving': '摆盘上菜',
  'Bimanual Tasks': '双臂任务',
  'Pick and Place': '抓取与放置',
  'Sorting and Stacking': '排序与堆叠',
  'Bimanual Cooperation': '双臂协作',
  'Tool Use and Interaction': '工具使用与交互操作',
  'Visual': '视觉',
  'Relational': '关系',
  'Procedural': '过程推理',
  'Other': '其他',
  'Untagged': '无属性标注',
  'Vague': '模糊指令',
};
const imageCaptions = { scene: '场景参考图', initial: '评测起始画面 · BASE' };

function taskRows() {
  return platformKey === 'dojo' ? tasks : catalogs.get(platformKey) || [];
}

function categoryLabel(group) {
  return locale === 'zh' ? categoryChinese[group] || group : translated(group);
}

function taskLabel(task) {
  if (platformKey === 'dojo') return translated(task.name);
  return locale === 'zh' && task.nameZh ? task.nameZh : task.name;
}

// RoboSim media types share the existing player. Model selection only affects the preview.
let previewTask = null,
  mediaKind = '',
  preferredWorldModel = '';
const modelKey = (view) => view.code || view.model;

function showMedia(task, kind = '') {
  const video = $('previewVideo'),
    frame = $('previewFrame'),
    menu = $('worldModel');
  const twin = platformKey === 'twin' && !!task,
    native = platformKey === 'dojo';
  const views = twin ? task.worldViews || [] : [];
  const world = views.find((v) => modelKey(v) === preferredWorldModel) || views[0];
  const demo = task?.videoSuccess === true && task.video;
  if (previewTask !== task) {
    menu.replaceChildren(...views.map((v) => new Option(v.model, modelKey(v))));
    previewTask = task;
    mediaKind = '';
  }
  mediaKind = twin ? kind || mediaKind || (world ? 'world' : demo ? 'success' : 'frame') : '';
  const useWorld = mediaKind === 'world';
  $('twinMedia').hidden = !twin;
  $('previewInfo').classList.toggle('twinPreview', twin);
  $('previewCaption').hidden = twin;
  $('cameraLabel').hidden = $('previewCamera').hidden = !useWorld;
  if (twin) {
    menu.parentElement.hidden = !useWorld;
    if (useWorld) {
      menu.value = modelKey(world);
      text('previewCamera', world.camera || 'world');
    }
    for (const button of all('#twinMedia [data-media]')) {
      const type = button.dataset.media;
      button.hidden = (type === 'world' && !world) || (type === 'success' && !demo);
      button.setAttribute('aria-pressed', String(type === mediaKind));
    }
  }
  const reference = platformKey === 'ebench' ? task?.overlookVideo : task?.referenceVideo;
  const clip = useWorld ? world.video : mediaKind === 'frame' ? null : reference || demo;
  if (task) {
    const still = native ? task.thumbnail : task.image;
    frame.src = twin ? still : task.mainPoster || still;
    frame.alt = taskLabel(task);
    text('previewRobot', native ? 'ARX X5 × 2' : useWorld ? world.model : task.robot);
    if (!twin) {
      const stillCaption = native
        ? '参考首帧 · 布局 0'
        : task.kind === 'initial'
          ? imageCaptions.initial
          : task.kind === 'scene'
            ? imageCaptions.scene
            : '演示画面';
      const caption = task.referenceVideo
        ? task.referenceCaption || '任务演示'
        : platformKey === 'ebench'
          ? '高位主视角'
          : '成功演示';
      text('previewCaption', clip ? caption : stillCaption);
    }
  }
  frame.hidden = !!clip;
  video.hidden = !clip;
  if (clip && video.getAttribute('src') !== clip) {
    video.poster = useWorld ? world.poster : task.mainPoster || frame.src;
    video.setAttribute('aria-label', taskLabel(task) + (useWorld ? ' · ' + world.model : ''));
    video.muted = true;
    video.src = clip;
    video.play().catch(() => {});
  } else if (!clip && video.hasAttribute('src')) {
    video.pause();
    video.removeAttribute('src');
    video.removeAttribute('poster');
    video.load();
  }
}
$('twinMedia').onclick = (e) => {
  const kind = e.target.closest('[data-media]')?.dataset.media;
  if (kind && previewTask) showMedia(previewTask, kind);
};
$('worldModel').onchange = (e) => {
  preferredWorldModel = e.target.value;
  showMedia(previewTask, 'world');
};

// Only offer perturbations present in this task's installed evaluation manifest.
function setProCases(id) {
  const menu = $('proCase');
  const cases = platformKey === 'liberopro' && connected && benchmarks.liberopro?.cases?.[id];
  menu.hidden = !cases?.length;
  if (menu.hidden) {
    menu.replaceChildren();
    delete menu.dataset.task;
    return;
  }
  const prev =
    menu.dataset.task === id
      ? menu.value
      : config?.platform === 'liberopro' && config.task === id
        ? config.proCase
        : null;
  menu.dataset.task = id;
  menu.setAttribute('aria-label', labelFor('Perturbation', '扰动配置'));
  menu.replaceChildren(new Option(labelFor('BASE · Original', 'BASE · 原始场景'), 'BASE'));
  const names = {
    S: [
      ['Pose', '位姿'],
      ['Pose', '位姿'],
      ['Asset & pose', '物体与位姿'],
      ['Pose', '位姿'],
      ['Asset', '物体'],
      ['Replacement', '物体替换'],
      ['Geometry', '几何'],
      ['Geometry', '几何'],
      ['Geometry', '几何'],
      ['Asset', '物体'],
      ['Asset', '物体'],
      ['Occlusion', '遮挡'],
      ['Appearance', '外观'],
      ['Lighting', '光照'],
      ['Camera', '相机'],
      ['Lens', '镜头'],
      ['Robot state', '机械臂状态'],
      ['Calibration', '标定'],
      ['Observation', '观测'],
      ['Delay', '延迟'],
      ['Language', '指令'],
      ['Appearance', '外观'],
    ],
    D: [
      ...Array(6).fill(['Motion', '物体运动']),
      ['Camera', '相机'],
      ['Observation', '观测'],
      ['Lighting', '光照'],
      ['Frame freeze', '画面冻结'],
      ['State freeze', '模态冻结'],
      ['Observation lag', '观测延迟'],
      ['Action timing', '动作时序'],
      ['Action timing', '动作时序'],
      ['Action timing', '动作时序'],
      ['Takeover', '动作接管'],
      ['State event', '状态变化'],
      ['State event', '状态变化'],
      ['State event', '状态变化'],
      ['Robot state', '机械臂状态'],
      ['Language', '指令'],
    ],
  };
  for (const prefix of ['S', 'D']) {
    const group = document.createElement('optgroup');
    group.label = prefix === 'S' ? labelFor('Static', '静态扰动') : labelFor('Dynamic', '动态扰动');
    for (const key of cases.filter((k) => k.startsWith(prefix))) {
      const label = names[prefix][Number(key.slice(1)) - 1];
      group.append(new Option(label ? key + ' · ' + labelFor(...label) : key, key));
    }
    if (group.children.length) menu.append(group);
  }
  menu.value = cases.includes(prev) ? prev : 'BASE';
}

function selectTask(id, scroll = false) {
  setProCases(id);
  selected = id;
  const task = taskRows().find((t) => t.id === id),
    native = platformKey === 'dojo';
  for (const b of all('#catalog [data-task]')) {
    const active = b.dataset.task === id;
    b.classList.toggle('selected', active);
    b.setAttribute('aria-pressed', String(active));
  }
  const count = task ? layoutCount(platformKey, id) : 0;
  const available = connected && !!task && count > 0;
  document.querySelector('#picker .footer').hidden = !connected;
  $('picker').classList.toggle('browseOnly', !available && !native);
  if (!native) $('opening').classList.remove('prepared');
  $('seed').disabled = !available;
  if (available) {
    $('seed').max = count - 1;
    refreshSlider($('seed'));
  }
  const standard = hasStandard(platformKey);
  $('standard').disabled = !standard;
  $('standard').options[1].disabled = $('standard').options[1].hidden = !standard;
  if (!standard) $('standard').value = 'no';
  $('standard').options[0].textContent = isExternal(platformKey) ? '自由练习' : '自由练习 · 无上限';
  $('standard').options[1].textContent = platformKey === 'twin' ? '官方步数上限' : '标准评测';
  text('previewHeading', task && (!available || previewMode) ? '仅预览' : '任务预览');
  for (const el of all('#picker .layoutCount'))
    el.hidden = !(native || (available && isExternal(platformKey)));
  if (native || available) text('previewCount', native ? (task?.layouts ?? '—') : count);
  text('selection', task ? taskLabel(task) : '无匹配');
  showMedia(task);
  $('previewInfo').hidden = !task;
  $('emptyPreview').hidden = !!task;
  if (task) {
    text('previewName', taskLabel(task));
    text('previewId', task.id);
    const groups = native ? task.category : task.categories.map(categoryLabel).join(' / ');
    const split =
      task.split === 'Training'
        ? '训练集'
        : task.split === 'Held-out evaluation'
          ? '留出评测'
          : task.split;
    text('previewCategory', split ? groups + ' · ' + translated(split) : groups || '—');
    if (native) {
      text('previewVariant', id.endsWith('_random') ? '随机变体' : '标准任务');
    }
    if (scroll) document.querySelector('#catalog .selected')?.scrollIntoView({ block: 'nearest' });
  }
  lock();
}

function catalog() {
  clearTimeout(preloadTimer);
  text('opening', '');
  const native = platformKey === 'dojo';
  const q = $('search').value.trim().toLowerCase(),
    v = native ? $('variant').value : '';
  $('proSplit').hidden = platformKey !== 'liberopro';
  const splitFilter = platformKey === 'liberopro' ? $('proSplit').value : '';
  const entries = taskRows();
  const matches = entries.filter(
    (t) =>
      (!splitFilter || t.split === splitFilter) &&
      (!v || (t.id.endsWith('_random') ? 'random' : 'base') === v) &&
      [t.id, t.name, t.nameZh, t.split, t.id.replaceAll('_', ' ')]
        .join(' ')
        .toLowerCase()
        .includes(q),
  );
  const inGroup = (task, group) =>
    native ? task.category === group : task.categories.includes(group);
  const groups = [
    ...new Set([
      ...categories[platformKey],
      ...entries.flatMap((t) => (native ? [] : t.categories)),
    ]),
  ];
  const list = folder ? matches.filter((t) => inGroup(t, folder)) : matches;
  // Keep the original order within each group and never mutate the catalog.
  if (connected && isExternal(platformKey)) {
    list.sort(
      (a, b) => Number(availableTask(platformKey, b.id)) - Number(availableTask(platformKey, a.id)),
    );
  }
  $('variant').hidden = !native;
  for (const el of all('#picker .nativeOnly')) el.hidden = !native;
  for (const btn of all('[data-platform]'))
    btn.setAttribute('aria-pressed', String(btn.dataset.platform === platformKey));
  const folders = document.createDocumentFragment();
  for (const group of ['', ...groups]) {
    const b = document.createElement('button'),
      title = document.createElement('span'),
      count = document.createElement('small');
    b.dataset.folder = group;
    b.setAttribute('aria-pressed', String(folder === group));
    title.textContent = categoryLabel(group || '全部任务');
    count.textContent = group ? matches.filter((t) => inGroup(t, group)).length : matches.length;
    b.append(title, count);
    folders.append(b);
  }
  $('folders').replaceChildren(folders);
  text('taskCount', list.length);
  const rows = document.createDocumentFragment();
  for (const task of list) {
    const button = document.createElement('button'),
      img = document.createElement('img'),
      span = document.createElement('span'),
      name = document.createElement('b');
    button.dataset.task = task.id;
    img.width = 44;
    img.height = 32;
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src =
      task.worldViews?.[0]?.poster || task.mainPoster || (native ? task.thumbnail : task.image);
    name.textContent = taskLabel(task);
    span.append(name);
    const runnable = availableTask(platformKey, task.id);
    if (runnable) button.classList.add('runnable');
    name.title = translated(runnable ? '可仿真' : '仅预览');
    button.append(img, span);
    if (
      task.worldViews?.length ||
      (task.videoSuccess === true && task.video) ||
      task.referenceVideo ||
      (platformKey === 'ebench' && task.overlookVideo)
    ) {
      const icon = document.createElement('span');
      icon.className = 'taskVideoIcon';
      icon.setAttribute('role', 'img');
      const label = task.worldViews?.length
        ? locale === 'zh'
          ? '外部全景视频'
          : 'External camera videos'
        : task.referenceVideo || task.overlookVideo
          ? translated(
              task.referenceCaption || (platformKey === 'ebench' ? '高位主视角' : '任务演示'),
            )
          : locale === 'zh'
            ? '有成功演示视频'
            : 'Successful video available';
      icon.setAttribute('aria-label', label);
      icon.title = label;
      button.append(icon);
    }
    rows.append(button);
  }
  $('catalog').replaceChildren(rows);
  if (!list.length) {
    const p = document.createElement('p');
    p.textContent = !native && !catalogs.has(platformKey) ? '正在读取目录' : '没有匹配的任务';
    $('catalog').append(p);
  }
  selectTask(list.some((t) => t.id === selected) ? selected : list[0]?.id, true);
}

// The standalone RoboSim preview is optional. Keep the original catalog usable offline.
let roboSimRoot = 'catalog/robosim/';
const fallbackRoboSim = () => {
  const remoteBase = 'https://peaceful-world-x.github.io/RoboSim/';
  return fetch('/RoboSim/catalog.json', { method: 'HEAD', mode: 'same-origin' })
    .then((r) => (r.ok ? '/RoboSim/' : Promise.reject()))
    .catch(() =>
      fetch(remoteBase + 'catalog.json', { method: 'HEAD' }).then((r) =>
        r.ok ? remoteBase : Promise.reject(),
      ),
    )
    .then((base) => {
      roboSimRoot = base;
      return fetch('preview/robotwin_groups.json', { mode: 'same-origin' }).then((g) =>
        g.ok ? g.json() : null,
      );
    })
    .catch(() => null);
};
const roboSimGroups = fetch(roboSimRoot + 'robotwin_groups.json', { mode: 'same-origin' })
  .then((r) => (r.ok ? r.json() : Promise.reject()))
  .catch(fallbackRoboSim);
roboSimGroups.then((groups) => {
  if (groups) {
    $('roboSimLink').href = roboSimRoot + 'index.html?lang=' + locale;
    $('roboSimLink').hidden = false;
  }
});

async function readCatalog(key) {
  const response = await fetch('catalog/' + key + '.json', { mode: 'same-origin' });
  if (!response.ok) throw Error(String(response.status));
  const rows = await response.json();
  if (key === 'twin') {
    const groups = await roboSimGroups;
    if (groups) {
      const byId = new Map(
        Object.entries(groups).flatMap(([group, ids]) => ids.map((id) => [id, group])),
      );
      if (rows.every((task) => byId.has(task.id))) {
        categories.twin = Object.keys(groups);
        // Join by task ID so an independent RoboSim update cannot change runnable tasks.
        const catalog = await fetch(roboSimRoot + 'catalog.json')
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
        const previews = new Map(
          (catalog?.find?.((p) => p.key === 'twin')?.tasks || []).map((t) => [t.id, t]),
        );
        return rows.map((task) => {
          const t = previews.get(task.id);
          const row = { ...task, categories: [byId.get(task.id)] };
          if (!t?.worldViews?.length) return row;
          const success = t.clips?.find(([kind]) => kind === 'success');
          return {
            ...row,
            image: roboSimRoot + t.image,
            mainPoster: roboSimRoot + (t.poster || t.image),
            video: success ? roboSimRoot + success[1] : row.video,
            videoSuccess: !!success || row.videoSuccess,
            worldViews: t.worldViews.map((v) => ({
              ...v,
              video: roboSimRoot + v.video,
              poster: roboSimRoot + v.poster,
            })),
          };
        });
      }
    }
  }
  return rows;
}

function ensureCatalog(key) {
  if (catalogs.has(key)) return Promise.resolve();
  if (!requestsInFlight.has(key)) {
    const request = readCatalog(key)
      .then((rows) => catalogs.set(key, rows))
      .finally(() => requestsInFlight.delete(key));
    requestsInFlight.set(key, request);
  }
  return requestsInFlight.get(key);
}

async function switchPlatform(key) {
  platformKey = key;
  folder = '';
  $('proSplit').value = '';
  $('search').value = '';
  $('variant').value = '';
  const restore = key === activePlatform() ? config : null;
  delete $('proCase').dataset.task;
  selected = restore?.task || (key === 'dojo' ? 'stack_blocks' : undefined);
  $('seed').max = Math.max(1, restore?.seed ?? 0);
  $('seed').value = restore?.seed ?? 0;
  $('standard').value = restore?.standard ? 'yes' : 'no';
  catalog();
  if (key === 'dojo' || catalogs.has(key)) return;
  try {
    await ensureCatalog(key);
    if (platformKey === key && $('picker').open) {
      selected = restore?.task;
      updatePlatforms();
      catalog();
    }
  } catch {
    if (platformKey === key) text('catalog', '目录暂时无法读取，点击平台重试');
  }
}

function showPicker(initialPlatform = activePlatform()) {
  switchPlatform(Object.hasOwn(categories, initialPlatform) ? initialPlatform : 'dojo');
  if (!$('picker').open) $('picker').showModal();
  document.querySelector('#catalog .selected')?.scrollIntoView({ block: 'nearest' });
}
const platformMenu = document.querySelector('.suites');
const platformButtons = all('.suites [data-platform]');
platformButtons.sort((a, b) =>
  b.querySelector('time').dateTime.localeCompare(a.querySelector('time').dateTime),
);
platformMenu.append(...platformButtons);

function updatePlatforms() {
  for (const button of platformButtons) {
    const key = button.dataset.platform;
    const caps = connected && isExternal(key) ? benchmarks[key] : null;
    const count = caps
      ? Object.keys(caps.tasks || {}).filter((id) => availableTask(key, id)).length
      : 0;
    const total = caps?.catalog ?? catalogs.get(key)?.length;
    const ready =
      connected &&
      !previewMode &&
      ((key === 'dojo' && dojoAvailable) || (key === 'twin' && twinAvailable) || count > 0);
    button.classList.toggle('available', ready);
    button.querySelector('.availableCount')?.remove();
    if (count > 0 && count < total) {
      const badge = document.createElement('small');
      badge.className = 'availableCount';
      badge.textContent = labelFor(
        count + ' / ' + total + ' available',
        count + ' / ' + total + ' 可仿真',
      );
      button.append(badge);
    }
  }
}
platformMenu.onclick = (e) => {
  const btn = e.target.closest('[data-platform]');
  if (btn) switchPlatform(btn.dataset.platform);
};
$('folders').onclick = (e) => {
  const btn = e.target.closest('[data-folder]');
  if (!btn) return;
  folder = btn.dataset.folder;
  catalog();
  document.querySelector('#folders [aria-pressed=true]').focus({ preventScroll: true });
};
$('catalog').onclick = (e) => {
  const btn = e.target.closest('[data-task]');
  if (!btn) return;
  selectTask(btn.dataset.task);
  if (platformKey === 'dojo') schedulePreload();
};
$('search').oninput = () => {
  folder = '';
  catalog();
};
$('variant').oninput = catalog;
$('proSplit').onchange = () => {
  folder = '';
  catalog();
};
$('finder').onkeydown = (e) => {
  const b = e.target.closest('button');
  if (!b || b.closest('#twinMedia')) return;
  let next;
  if (e.key === 'ArrowRight')
    next = b.hasAttribute('data-platform')
      ? document.querySelector('#folders [aria-pressed=true]')
      : document.querySelector('#catalog .selected');
  if (e.key === 'ArrowLeft')
    next = b.hasAttribute('data-task')
      ? document.querySelector('#folders [aria-pressed=true]')
      : document.querySelector('[data-platform][aria-pressed=true]');
  if (e.key === 'ArrowDown') next = b.nextElementSibling;
  if (e.key === 'ArrowUp') next = b.previousElementSibling;
  if (!next?.matches('button:enabled')) return;
  e.preventDefault();
  next.focus();
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') next.click();
};
$('seed').addEventListener('input', schedulePreload);
$('standard').addEventListener('change', schedulePreload);
$('previewVideo').addEventListener('error', () => {
  const video = $('previewVideo');
  if (!video.getAttribute('src') || !video.error) return;
  if (platformKey === 'twin' && previewTask) {
    showMedia(previewTask, 'frame');
    $('previewCaption').hidden = false;
    text('previewCaption', '视频暂不可用，已显示数据集画面');
    return;
  }
  video.hidden = true;
  $('previewFrame').hidden = false;
  text('previewCaption', '任务预览');
});
$('picker').addEventListener('close', () => {
  showMedia(null);
  clearTimeout(preloadTimer);
  if (platformKey === 'dojo' && preloading && connected && !busy && ws.readyState === 1)
    ws.send(JSON.stringify({ op: 'cancel_preload', id: makeId(), episode }));
});
$('open').onclick = () => {
  if (!canLaunch()) return;
  if (!$('seed').checkValidity() || !$('seed').value) {
    text('opening', '请填写 0–' + $('seed').max + ' 的布局编号');
    return;
  }
  send('open', requested());
};
$('pick').onclick = () => showPicker();
$('reset').onclick = () => {
  if (canReset()) send('open', config);
};
$('advance').onclick = () => send('advance', { steps: 1 });
$('pause').onclick = () => {
  if (wrist.active()) return wrist.cancel();
  if (current?.running || busy) {
    if (rtcConnected()) rtcDc.send(JSON.stringify({ id: makeId(), op: 'pause', episode }));
    else send('pause');
  } else {
    startContinuous();
  }
};
$('clock').onchange = () => {
  if ($('clock').value === 'auto') startContinuous();
  else {
    if (current?.running) {
      if (rtcConnected())
        rtcDc.send(JSON.stringify({ id: makeId(), op: 'pause', episode }));
      else send('pause');
    }
    stopRtc();
  }
  lock();
};
for (const b of all('.close')) b.onclick = () => b.closest('dialog').close();

function info(title, content) {
  text('infoTitle', title);
  $('info').querySelector('pre').textContent = content;
  $('info').showModal();
}
$('detail').onclick = () => {
  if (!current) return info('任务详情', '请先选择任务。');
  const d = current;
  const summary = [d.task, translated('布局') + ' ' + d.seed];
  if (Number.isFinite(d.limit))
    summary.push(translated('评测上限') + ' ' + d.limit + ' ' + translated('步'));
  const description = isExternal()
    ? modelName()
    : [translated('机型') + (isTwin() ? ' · ALOHA AgileX' : ' · ARX X5 × 2'), d.detail].join(
        '\n\n',
      );
  const instructions =
    d.judged === false ? (d.phases || []).map((v, i) => i + 1 + '. ' + v).join('\n') : '';
  info(
    nameOf(d.task),
    [d.instruction, instructions, description, summary.join(' · ')].filter(Boolean).join('\n\n'),
  );
};

// Pinned RoboDojo head camera, env_cfg/camera/{camera_config.yml,template.py}.
// World coordinates use millimetres. Integer pixel coordinates refer to pixel
// centres. The half-pixel offset belongs only at the image/SVG boundary.
const headCamera = (() => {
  const f = (640 * 10) / 22.212,
    c = Math.sqrt(3) / 2,
    cx = 319.5,
    cy = 239.5;

  function project(x, y, z) {
    const matrix = current?.camera?.matrix;
    if (matrix) {
      const [u, v, w] = matrix.map(([a, b, c, d]) => a * x + b * y + c * z + d);
      return w > 0 ? [u / w - 0.5, v / w - 0.5] : null;
    }
    const dy = y + 410,
      h = 1308 - z,
      depth = dy * 0.5 + h * c;
    if (!(depth > 0)) return null;
    return [cx + (f * x) / depth, cy - (f * (c * dy - 0.5 * h)) / depth];
  }

  function onPlane(u, v, z) {
    const matrix = current?.camera?.matrix;
    if (matrix) {
      // Solve the two calibrated projection equations with fixed world Z.
      const [[a, b, c, d], [e, f, g, h]] = [u + 0.5, v + 0.5].map((p, i) =>
        matrix[i].map((x, k) => x - p * matrix[2][k]),
      );
      const det = a * f - b * e,
        rx = -c * z - d,
        ry = -g * z - h;
      return Math.abs(det) > 1e-9 ? [(rx * f - b * ry) / det, (a * ry - rx * e) / det] : null;
    }
    const q = (cy - v) / f,
      depth = (1308 - z) / (c - 0.5 * q);
    if (!(depth > 0)) return null;
    return [((u - cx) * depth) / f, depth * (0.5 + c * q) - 410];
  }
  return { project, onPlane };
})();

const gridPreference = 'ruaweb-grid-100mm',
  planePreference = 'ruaweb-grid-plane';
const mainImage = document.querySelector('.screens canvas'),
  zoomView = $('zoomView');
const zoomLayer = $('zoomLayer'),
  zoomImage = zoomLayer.querySelector('canvas');
const planeSelect = $('gridPlane'),
  gridCheck = $('gridToggle');
gridCheck.checked = localStorage.getItem(gridPreference) === 'on';
planeSelect.value = localStorage.getItem(planePreference) || 'auto';
if (!planeSelect.value) {
  planeSelect.value = 'auto';
  localStorage.setItem(planePreference, 'auto');
}
let followArm = 'left',
  magnification = 1,
  offsetX = 0,
  offsetY = 0;
let anchor = null,
  endpoint = null,
  cursor = null,
  drag = null,
  hoverPixel = null;

function overlay(parent, name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 640 480');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add(name);
  parent.appendChild(svg);
  return svg;
}
const tableGrid = overlay($('gridArea'), 'tableGrid'),
  largeGrid = overlay(zoomLayer, 'tableGrid');
const ruler = overlay(zoomLayer, 'ruler');

// Only legacy RoboDojo frames have a known projection without camera metadata.
function calibrated() {
  if (!current) return false;
  const native = viewRects[0];
  return (
    !!current.camera?.matrix ||
    (activePlatform() === 'dojo' &&
      current.camera === undefined &&
      native?.scale === 1 &&
      native.x === 0 &&
      native.y === 0)
  );
}

function referencePlane() {
  if (!gridCheck.checked || !calibrated()) return { pixels: true };
  const side = planeSelect.value === 'auto' ? followArm : planeSelect.value;
  const z =
    side === 'table'
      ? (current.camera?.table ?? (isExternal() ? null : 765))
      : current.arms[side]?.pose[2];
  return {
    side,
    z,
    invalid:
      !Number.isFinite(z) || z >= (current.camera?.height ?? (isExternal() ? Infinity : 1308)),
  };
}
const svgPoint = ([u, v]) => (u + 0.5).toFixed(3) + ',' + (v + 0.5).toFixed(3);
const segment = (a, b) => (a && b ? 'M' + svgPoint(a) + 'L' + svgPoint(b) : '');

// Place the direction key on a visible grid intersection near the upper left.
// Both tips are the next intersections in world space, one 100 mm cell away.
function gridAxes(at, near, far, scale, id) {
  let best = Infinity,
    points;
  for (let y = Math.ceil(near / 100) * 100; y + 100 <= far; y += 100) {
    for (let x = -700; x <= 0; x += 100) {
      const origin = at(x, y);
      if (!origin) continue;
      const score = (origin[0] - 90) ** 2 + (origin[1] - 115) ** 2;
      if (score >= best || origin[0] < 18 || origin[1] > 460) continue;
      const right = at(x + 100, y),
        forward = at(x, y + 100);
      if (!right || !forward || right[0] > 610 || forward[1] < 52) continue;
      best = score;
      points = [origin, right, forward];
    }
  }
  if (!points) return '';
  const [origin, right, forward] = points;

  function arrow(tip, color, axis) {
    const angle = (Math.atan2(tip[1] - origin[1], tip[0] - origin[0]) * 180) / Math.PI;
    const label = axis === 'X' ? 'x="6" y="5"' : 'y="-8" text-anchor="middle"';
    return (
      '<path stroke="' +
      color +
      '" d="' +
      segment(origin, tip) +
      '"/>' +
      '<g transform="translate(' +
      svgPoint(tip) +
      ') scale(' +
      1 / scale +
      ')">' +
      '<path stroke="' +
      color +
      '" transform="rotate(' +
      angle +
      ')" d="M-6 -4L0 0L-6 4"/>' +
      '<text ' +
      label +
      '>+' +
      axis +
      '</text></g>'
    );
  }
  return (
    '<g class="gridAxes" id="' +
    id +
    '">' +
    arrow(right, '#ffb098', 'X') +
    arrow(forward, '#86e2c4', 'Y') +
    '</g>'
  );
}

function metricGrid(z, scale, id) {
  // Clip the 1.4 x 1.1 m work area to forward rays before projecting.
  const near = Math.max(-600, headCamera.onPlane(0, 479.5, z)?.[1] ?? -600);
  const far = Math.min(500, headCamera.onPlane(0, -0.5, z)?.[1] ?? 500);
  const at = (x, y) => headCamera.project(x, y, z);
  let lines = '';
  for (let x = -700; x <= 700; x += 100) lines += segment(at(x, near), at(x, far));
  for (let y = Math.ceil(near / 100) * 100; y <= far; y += 100)
    lines += segment(at(-700, y), at(700, y));
  const origin = at(0, 0);
  const labels = !origin
    ? ''
    : '<path transform="translate(' +
      svgPoint(origin) +
      ')" stroke="#fff" d="M-4 0h8M0 -4v8" vector-effect="non-scaling-stroke"/>';
  return { lines, labels: labels + gridAxes(at, near, far, scale, id) };
}

function drawGrid(svg, ref, scale) {
  const key = [scale, ref.z.toFixed(3), current?.camera?.matrix].join('/');
  if (svg.dataset.geometry !== key) {
    const { lines, labels } = metricGrid(ref.z, scale, svg === tableGrid ? 'gridAxes' : 'zoomAxes');
    svg.innerHTML =
      '<path class="gridShade" d="' +
      lines +
      '"/><path class="gridLines" d="' +
      lines +
      '"/>' +
      '<g class="gridLabels" font-size="' +
      12 / scale +
      '" style="--grid-outline:' +
      2.5 / scale +
      '">' +
      labels +
      '</g><g class="wristMark"></g>';
    svg.dataset.geometry = key;
  }
  const mark = svg.lastElementChild;
  const side = ref.side;
  const point = sides.includes(side) ? headCamera.project(...current.arms[side].pose) : null;
  if (!point || point[0] < -0.5 || point[0] > 639.5 || point[1] < -0.5 || point[1] > 479.5) {
    mark.style.display = 'none';
    return;
  }
  mark.style.display = '';
  mark.setAttribute('transform', 'translate(' + svgPoint(point) + ') scale(' + 1 / scale + ')');
  if (mark.dataset.side !== side) {
    mark.dataset.side = side;
    mark.innerHTML =
      '<circle r="6" stroke="white" stroke-width="1.6" fill="none"/><circle r="2.2" fill="white"/>' +
      '<text x="9" y="-7" font-size="13" font-weight="bold" fill="white">' +
      side[0].toUpperCase() +
      '</text>';
  }
}

function showGrid() {
  const enabled = calibrated(),
    visible = gridCheck.checked && enabled,
    ref = referencePlane();
  $('gridTools').hidden = !enabled;
  gridCheck.disabled = !enabled;
  const enlarged = $('zoom').open && zoom === 0;
  planeSelect.hidden = !visible;
  $('gridInfo').hidden = !visible;
  let info = '';
  if (visible) {
    const cell = locale === 'zh' ? '/格' : '/cell';
    if (ref.invalid) info = locale === 'zh' ? '高度超出视野，请切换平面' : 'Plane outside view';
    else {
      const side = planeSelect.value === 'auto' ? ref.side[0].toUpperCase() + ' · ' : '';
      info = side + 'Z ' + fmt(ref.z) + ' mm · 100 mm' + cell;
    }
  }
  if ($('gridInfo').textContent !== info) text('gridInfo', info);
  for (const svg of [tableGrid, largeGrid]) {
    const active = visible && !ref.invalid && (svg === tableGrid || enlarged);
    svg.style.display = active ? '' : 'none';
    if (active) drawGrid(svg, ref, svg === tableGrid ? 1 : magnification);
  }
  if (!visible || ref.invalid) $('gridXY').hidden = true;
  else if (hoverPixel) text('gridXY', pointLabel(hoverPixel, ref));
  if ($('zoom').open) {
    if (
      zoom === 0 &&
      anchor &&
      (ref.invalid || (ref.z == null) !== (anchor.z == null) || Math.abs(ref.z - anchor.z) > 0.1)
    )
      clearMeasure();
    showMeasure();
  }
}

function clearMeasure() {
  anchor = endpoint = cursor = null;
  ruler.replaceChildren();
  delete ruler.dataset.line;
}
gridCheck.onchange = () => {
  localStorage.setItem(gridPreference, gridCheck.checked ? 'on' : 'off');
  clearMeasure();
  showGrid();
};
planeSelect.onchange = () => {
  localStorage.setItem(planePreference, planeSelect.value);
  clearMeasure();
  showGrid();
  planeSelect.blur();
};

// The zoom layer contains both the native canvas and its overlays. Its
// actual bounding rect includes pan, CSS scaling, browser zoom and resizing.
function sourcePixel(image, e) {
  const r = image.getBoundingClientRect();
  return [
    ((e.clientX - r.left) * 640) / r.width - 0.5,
    ((e.clientY - r.top) * 480) / r.height - 0.5,
  ];
}

function coordinates(p, ref) {
  if (!ref.pixels) return headCamera.onPlane(...p, ref.z);
  const rect = viewRects[zoom];
  if (!rect) return p;
  const x = p[0] + 0.5 - rect.x,
    y = p[1] + 0.5 - rect.y;
  return x < 0 || x >= rect.w || y < 0 || y >= rect.h
    ? null
    : [x / rect.scale - 0.5, y / rect.scale - 0.5];
}

function pointLabel(p, ref) {
  const point = coordinates(p, ref);
  if (!point) return '—';
  const [x, y] = point;
  return ref.pixels
    ? 'u ' + Math.round(x) + '  v ' + Math.round(y) + ' px'
    : 'X ' + fmt(x) + '  Y ' + fmt(y) + ' mm';
}
mainImage.onpointermove = (e) => {
  const ref = referencePlane();
  if (ref.pixels || ref.invalid) return;
  hoverPixel = sourcePixel($('gridArea'), e);
  if (
    hoverPixel[0] < -0.5 ||
    hoverPixel[0] >= 639.5 ||
    hoverPixel[1] < -0.5 ||
    hoverPixel[1] >= 479.5
  ) {
    hoverPixel = null;
    $('gridXY').hidden = true;
    return;
  }
  text('gridXY', pointLabel(hoverPixel, ref));
  $('gridXY').hidden = false;
};
mainImage.onpointerleave = () => {
  hoverPixel = null;
  $('gridXY').hidden = true;
};

function showMeasure() {
  const ref = zoom === 0 ? referencePlane() : { pixels: true };
  const point = endpoint || cursor;
  const output = $('measureValue');
  $('clearMeasure').hidden = !anchor;
  $('zoomHint').hidden = !!anchor || ref.invalid;
  if (ref.invalid) {
    output.textContent = '—';
    return;
  }
  if (!anchor) {
    output.textContent = point ? pointLabel(point, ref) : '';
    return;
  }
  const a = anchor.pixel,
    b = point || a;
  const xy = coordinates(a, ref),
    end = coordinates(b, ref);
  if (!xy || !end) {
    output.textContent = '—';
    return;
  }
  const dx = end[0] - xy[0],
    dy = end[1] - xy[1],
    unit = ref.pixels ? ' px' : ' mm';
  const dot = (p) =>
    '<circle transform="translate(' + svgPoint(p) + ')" r="' + 4 / magnification + '"/>';
  const line = '<path d="' + segment(a, b) + '"/>' + dot(a) + dot(b);
  if (ruler.dataset.line !== line) {
    ruler.innerHTML = line;
    ruler.dataset.line = line;
  }
  output.textContent =
    (ref.pixels ? 'Δu ' : 'ΔX ') +
    fmt(dx) +
    (ref.pixels ? '   Δv ' : '   ΔY ') +
    fmt(dy) +
    '    |    ' +
    fmt(Math.hypot(dx, dy)) +
    unit;
}
$('clearMeasure').onclick = () => {
  clearMeasure();
  showMeasure();
};

function setCrop(scale, x = 0, y = 0) {
  magnification = scale;
  offsetX = Math.max(0, Math.min(640 - 640 / scale, x));
  offsetY = Math.max(0, Math.min(480 - 480 / scale, y));
  const style = zoomLayer.style;
  style.width = scale * 100 + '%';
  style.left = (-offsetX / 640) * scale * 100 + '%';
  style.top = (-offsetY / 480) * scale * 100 + '%';
  text('zoomFit', scale + '×');
  $('zoomOut').disabled = scale === 1;
  $('zoomIn').disabled = scale === 8;
  showGrid();
}

function zoomAt(factor, e) {
  const scale = Math.min(8, Math.max(1, magnification * factor));
  const r = zoomView.getBoundingClientRect();
  const x = e ? (e.clientX - r.left) / r.width : 0.5,
    y = e ? (e.clientY - r.top) / r.height : 0.5;
  const diff = 1 / magnification - 1 / scale;
  cursor = null;
  setCrop(scale, offsetX + 640 * x * diff, offsetY + 480 * y * diff);
}
$('zoomIn').onclick = () => zoomAt(2);
$('zoomOut').onclick = () => zoomAt(0.5);
$('zoomFit').onclick = () => {
  cursor = null;
  setCrop(1);
};
zoomView.addEventListener(
  'wheel',
  (e) => {
    if (e.ctrlKey || !e.deltaY || drag) return;
    e.preventDefault();
    zoomAt(e.deltaY < 0 ? 2 : 0.5, e);
  },
  { passive: false },
);
zoomView.onpointerdown = (e) => {
  if (!e.isPrimary || e.button !== 0) return;
  zoomView.setPointerCapture(e.pointerId);
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, u: offsetX, v: offsetY };
};
zoomView.onpointermove = (e) => {
  if (!e.isPrimary) return;
  if (drag) {
    const dx = e.clientX - drag.x,
      dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    const r = zoomImage.getBoundingClientRect();
    cursor = null;
    setCrop(magnification, drag.u - (dx * 640) / r.width, drag.v - (dy * 480) / r.height);
  } else {
    cursor = sourcePixel(zoomImage, e);
    showMeasure();
  }
};
zoomView.onpointerup = (e) => {
  if (!drag || drag.id !== e.pointerId) return;
  const moved = drag.moved;
  drag = null;
  if (moved) return;
  const ref = zoom === 0 ? referencePlane() : { pixels: true };
  if (ref.invalid) return;
  cursor = sourcePixel(zoomImage, e);
  if (!coordinates(cursor, ref)) return;
  if (!anchor || endpoint) {
    anchor = { pixel: cursor, z: ref.z };
    endpoint = null;
  } else endpoint = cursor;
  showMeasure();
};
zoomView.onlostpointercapture = () => {
  drag = null;
};
zoomView.onpointerleave = () => {
  cursor = null;
  showMeasure();
};
$('zoom').onclose = () => {
  $('gridSlot').append($('gridTools'));
  clearMeasure();
  drag = null;
  showGrid();
};
all('.screens canvas').forEach(
  (cv, i) =>
    (cv.onclick = () => {
      if (!current || i >= current.images.length) return;
      zoom = i;
      clearMeasure();
      if (i === 0) $('zoomTools').append($('gridTools'));
      $('zoomName').hidden = i === 0 && !current.views && calibrated();
      text('zoomName', (current.views || defaultViews)[i]);
      zoomImage.getContext('2d').drawImage(cv, 0, 0);
      $('zoom').showModal();
      setCrop(1);
    }),
);

const jogPresets = [2, 5, 10, 20, 50];

// Space the presets evenly while keeping native range values in mm or degrees
// for keyboard navigation and screen readers.
function jogScale(range) {
  const values = [+range.min, ...jogPresets, +range.max],
    segments = values.length - 1;
  const at = (t) => {
    const i = Math.min(segments - 1, Math.floor(t * segments));
    return values[i] + (t * segments - i) * (values[i + 1] - values[i]);
  };
  const percent = (v) => {
    const i = values.findIndex((x) => x >= v);
    return i <= 0
      ? 0
      : (100 / segments) * (i - 1 + (v - values[i - 1]) / (values[i] - values[i - 1]));
  };
  return { at, percent };
}
const jogScales = new Map();
for (const group of all('.presets')) {
  const range = $(group.dataset.range),
    scale = jogScale(range);
  jogScales.set(range, scale);
  const unitLabel = range.id === 'angleRange' ? '°' : ' mm';

  function set(v) {
    range.value = v;
    range.dispatchEvent(new Event('input', { bubbles: true }));
  }
  for (const v of jogPresets) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.preset = v;
    btn.textContent = v;
    btn.style.left = scale.percent(v) + '%';
    btn.setAttribute('aria-label', v + unitLabel);
    btn.onclick = (e) => {
      if (!dragged || e.detail === 0) set(v);
    };
    group.append(btn);
  }
  const drag = (e) => {
    const box = range.getBoundingClientRect();
    set(scale.at(Math.max(0, Math.min(1, (e.clientX - box.left) / box.width))));
  };
  let dragged = false,
    startX;
  const rail = range.parentElement;
  rail.addEventListener('pointerdown', (e) => {
    if (
      !e.isPrimary ||
      e.button !== 0 ||
      range.matches(':disabled') ||
      !e.target.matches('input,button')
    )
      return;
    e.preventDefault();
    dragged = false;
    startX = e.clientX;
    range.focus({ preventScroll: true });
    e.target.setPointerCapture(e.pointerId);
    if (e.target === range) drag(e);
  });
  rail.addEventListener('pointermove', (e) => {
    if (!e.target.hasPointerCapture(e.pointerId) || range.matches(':disabled')) return;
    if (e.target === range || Math.abs(e.clientX - startX) > 3) {
      dragged = true;
      drag(e);
    }
  });
}

function refreshSlider(r) {
  const scale = jogScales.get(r);
  const pct = scale
    ? scale.percent(+r.value)
    : (100 * (r.value - r.min)) / Math.max(1, r.max - r.min);
  r.style.setProperty('--fill', pct + '%');
  const label = r.parentElement.querySelector('output[for="' + r.id + '"]');
  if (label) {
    label.value = Number(r.value).toString();
    if (label.dataset.unit) {
      label.style.setProperty('--position', pct + '%');
      label.style.setProperty('--shift', -pct + '%');
      r.setAttribute('aria-valuetext', label.value + label.dataset.unit);
    }
  }
  if (scale) {
    const rail = r.parentElement;
    rail.style.setProperty('--position', pct + '%');
    for (const btn of rail.querySelectorAll('[data-preset]'))
      btn.setAttribute('aria-pressed', String(+btn.dataset.preset === +r.value));
  }
}

function syncSliders() {
  for (const r of all('input[type=range]')) refreshSlider(r);
}
document.addEventListener('input', (e) => {
  if (e.target.type === 'range') {
    refreshSlider(e.target);
  }
});
document.addEventListener('keydown', (e) => {
  const r = e.target;
  if (r.type !== 'range') return;
  if (e.key === 'Home' || e.key === 'End') return;
  if (e.shiftKey && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
    e.preventDefault();
    r.stepUp(e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -10 : 10);
    r.dispatchEvent(new Event('input', { bubbles: true }));
  }
});

// Restoring an older episode may skip frame zero. These are the fixed X5
// link6 poses (mm, degrees) from the 54 archived step-zero observations.
const x5Home = {
  left: [-299.5291, -352.2999, 921.5, 0, 0, 90.0173],
  right: [300.4709, -352.2999, 921.5, 0, 0, 90.0173],
};
let home = x5Home;

function loadHome(d) {
  if (d.home) {
    home = d.home;
    return;
  }
  home = activePlatform() === 'dojo' ? x5Home : {};
  if (d.step === 0) {
    home = Object.fromEntries(activeSides().map((s) => [s, d.arms[s].pose.slice()]));
    try {
      sessionStorage.setItem(
        'ruaweb-home',
        JSON.stringify({
          episode: d.episode,
          platform: activePlatform(),
          task: d.task,
          poses: home,
        }),
      );
    } catch {}
  } else {
    try {
      const saved = JSON.parse(sessionStorage.getItem('ruaweb-home'));
      if (
        saved?.episode === d.episode &&
        saved.platform === activePlatform() &&
        saved.task === d.task &&
        activeSides().every(
          (s) => saved.poses[s]?.length === 6 && saved.poses[s].every(Number.isFinite),
        )
      )
        home = saved.poses;
    } catch {}
  }
}

function armPanel(s) {
  const box = document.createElement('section');
  box.className = 'panel ' + s;
  box.innerHTML = '<div class="line"><h3>' + cn[s] + '臂' + '</h3></div><div class="jogs"></div>';
  const labels = [
    ['左', '右'],
    ['后', '前'],
    ['下', '上'],
  ];
  for (const i of [0, 3, 1, 4, 2, 5]) {
    for (const sign of [-1, 1]) {
      const b = document.createElement('button'),
        axis = axes[i],
        dir = sign < 0 ? '−' : '+';
      const name = i < 3 ? labels[i][sign < 0 ? 0 : 1] : ['滚转', '俯仰', '偏航'][i - 3];
      b.innerHTML = '<b class="axis' + (i % 3) + '">' + dir + axis + '</b>' + (i < 3 ? name : '');
      b.title = cn[s] + '臂' + ' ' + name + ' ' + dir + axis;
      b.setAttribute('aria-label', b.title);
      b.dataset.jog = axis + (sign < 0 ? '-' : '+');
      b.dataset.side = s;
      b.onclick = (e) => jog(s, i, sign, e.shiftKey);
      box.querySelector('.jogs').appendChild(b);
    }
  }
  box.insertAdjacentHTML(
    'beforeend',
    '<div class="grip" data-side="' +
      s +
      '">' +
      '<div class="armTools"><button data-grip="100">张开</button><button data-grip="0">闭合</button>' +
      '<button id="home' +
      s +
      '" title="仅将该臂移回初始位姿，保持夹爪开度">复位</button></div>' +
      '<div class="line openingRow"><label for="grip' +
      s +
      '">夹爪</label><span class="valueRail">' +
      '<input id="grip' +
      s +
      '" aria-label="' +
      cn[s] +
      '爪开度" type="range" min="0" max="100" step="1" value="100">' +
      '<output for="grip' +
      s +
      '" data-unit="%">100</output></span><button data-grip="custom">执行</button></div></div>',
  );
  box.querySelector('#home' + s).onclick = () =>
    send('move', { poses: { [s]: home[s] }, absolute: true, home: true, frame: 'world' });
  const field = box.querySelector('#grip' + s);
  for (const b of box.querySelectorAll('[data-grip]'))
    b.onclick = () => {
      const g = b.dataset.grip;
      if (g !== 'custom') {
        field.value = g;
        refreshSlider(field);
      }
      if (!field.value || !field.checkValidity()) return warnOperator('开度应在 0–100% 之间');
      send('move', { grips: { [s]: +field.value } });
    };
  return box;
}

function gripButtons(side) {
  return all('.grip[data-side="' + side + '"] [data-grip]');
}

function jog(s, i, sign, includeGrip) {
  const v = [0, 0, 0, 0, 0, 0],
    step = +$(i > 2 ? 'angleRange' : 'distanceRange').value;
  if (!(step > 0) || (i > 2 && step > 180)) return warnOperator('请输入正步长，角度不超过 180°');
  v[i] = sign * step;
  const grips = includeGrip ? { [s]: +$('grip' + s).value } : {};
  send('move', { poses: { [s]: v }, grips, frame: 'world' });
}
for (const s of sides) {
  const metric = (name, i) => '<span><em>' + name + '</em><b id="' + s + i + '">—</b></span>';
  const prefix = '<strong>' + cn[s] + '臂</strong>';
  $('poseLine').insertAdjacentHTML(
    'beforeend',
    '<span class="armLine" data-side="' +
      s +
      '">' +
      prefix +
      axes.map(metric).join('') +
      '<span title="夹爪实测开度"><em>夹爪</em><b id="opening' +
      s +
      '">—</b></span></span>',
  );
}
$('both').replaceChildren(...sides.map(armPanel));

// The native task prompt and pose values are independent of the interface locale.
let locale = localStorage.getItem('ruaweb-language') === 'zh' ? 'zh' : 'en';
const phrases = {
  '全局视角': 'World view',
  '数据集画面': 'Dataset frame',
  '预览机型': 'Robot',
  '相机': 'Camera',
  '仅切换预览机型，不改变仿真机型': 'Preview only. The simulation robot stays the same.',
  '视频暂不可用，已显示数据集画面': 'Video unavailable. Showing the dataset frame.',
  '在新标签页浏览 RoboSim 数据集': 'Browse RoboSim datasets in a new tab',
  '外观': 'Appearance',
  '亮色模式': 'Light mode',
  '暗色模式': 'Dark mode',
  '高位主视角': 'Overlook camera view',
  '高位全局视角 · head_camera': 'High global view · head_camera',
  '成功演示': 'Successful demo',
  '任务演示': 'Task video',
  '模型回放': 'Model replay',
  '训练演示': 'Training demonstration',
  '评测回放 · Cosmos Policy · BASE': 'Evaluation replay · Cosmos Policy · BASE',
  '自由练习 · 无判定': 'Practice · No success check',
  '此平台仅支持自由练习': 'Only practice is available on this platform',
  '单臂任务只支持一个机械臂': 'Only the single arm is available',
  '同步相机': 'Syncing cameras',
  '画面已就绪': 'Cameras ready',
  '任务模式': 'Task mode',
  '单机械臂仿真控制台': 'Single-arm workspace',
  '机械臂': 'Arm',
  '全部': 'All',
  '可仿真': 'Simulation available',
  '仅预览': 'Preview only',
  '官方步数上限': 'Official step limit',
  '训练集': 'Training',
  '留出评测': 'Held-out evaluation',
  '全部划分': 'All splits',
  '数据划分': 'Dataset split',
  '训练示范 · BASE': 'Training demonstration · BASE',
  '评测起始画面 · BASE': 'Evaluation initial frame · BASE',
  '任务预览': 'Task preview',
  '机型': 'Robot model',
  '演示首帧': 'Demonstration first frame',
  '演示画面': 'Demonstration frame',
  '场景参考图': 'Scene reference',
  '正在读取目录': 'Loading catalog',
  '目录暂时无法读取，点击平台重试': 'Could not load catalog. Select the platform to retry.',
  '调整画面和控制区宽度': 'Resize views and controls',
  '调整控制区和日志高度': 'Resize controls and activity',
  '调整主视角和腕部画面宽度': 'Resize head and wrist views',
  '调整左右腕画面高度': 'Resize wrist view heights',
  '拖动调整比例，双击恢复默认': 'Drag to resize. Double-click to restore the default.',
  '夹爪': 'Grip',
  '指令': 'Cmds',
  '阶段': 'Stage',
  '夹爪实测开度': 'Measured opening',
  '复位': 'Home',
  '仅将该臂移回初始位姿，保持夹爪开度':
    'Return this arm to its starting pose and keep the gripper setting',
  '仿真平台': 'Benchmarks',
  '待接入': 'Coming soon',
  '任务类别': 'Category',
  '全部任务': 'All tasks',
  '具体任务': 'Tasks',
  '初始画面': 'Initial view',
  '参考首帧 · 布局 0': 'Reference frame · Layout 0',
  '布局数量': 'Layouts',
  '精度': 'Precision',
  '长程': 'Long horizon',
  '开放': 'Open tasks',
  '未到位，已停止追踪，请检查接触或姿态': 'Tracking stopped short. Check contact or pose.',
  '夹爪尚未到位或已接触物体': 'Gripper still moving or in contact.',
  '目标已下发，尚未到位，可继续推进': 'Target sent. Use Advance to continue moving.',
  '目标已下发，仍在运动或接触中': 'Target sent. Moving or in contact.',
  '目标无可行逆解，请调整位置或姿态':
    ' has no valid IK solution. Adjust the position or orientation.',
  '网格': 'Grid',
  '主视图测量参考平面': 'Head camera measurement plane',
  '测量平面': 'Measurement plane',
  '跟随控制': 'Auto wrist',
  '桌面': 'Table',
  '缩小': 'Zoom out',
  '恢复全图': 'Fit to frame',
  '放大': 'Zoom in',
  '滚轮缩放 · 拖动平移 · 点击两点测距':
    'Scroll to zoom · Drag to pan · Click two points to measure',
  '清除测量': 'Clear',
  '准备仿真环境': 'Preparing simulation',
  '加载场景和物体': 'Loading scene and objects',
  '检查场景稳定性': 'Checking stability',
  '同步三路相机': 'Syncing cameras',
  '正在加载场景': 'Loading scene',
  '三路画面已就绪': 'All cameras ready',
  '初始画面已就绪': 'Initial view ready',
  '正在后台预加载，可直接启动': 'Preloading in the background. You can start now.',
  '世界坐标系': 'World frame',
  '+X 右　+Y 前　+Z 上': '+X Right   +Y Fwd   +Z Up',
  '快捷键设置': 'Key bindings',
  '启用快捷键': 'Enable keys',
  '恢复默认': 'Reset keys',
  '快捷键': 'Shortcuts',
  '仅支持世界坐标系': 'Only the world frame is supported',
  '双臂仿真控制台': 'Dual-arm workspace',
  '正在连接': 'Connecting',
  '操作说明': 'Guide',
  '选择任务': 'Select task',
  '等待选择': 'Choose a task',
  '自由练习': 'Practice',
  '标准评测': 'Benchmark',
  '重置': 'Reset',
  '运行模式': 'Run mode',
  '单步模式': 'Single step',
  '连续模式': 'Continuous',
  '推进仿真': 'Stepping',
  '推进': 'Advance',
  '暂停': 'Pause',
  '继续': 'Resume',
  '本次耗时': 'Elapsed',
  '实时观测': 'Live views',
  '等待画面': 'Waiting for cameras',
  '任务详情': 'Task details',
  '头部主视角': 'Head camera',
  '左腕': 'Left wrist',
  '右腕': 'Right wrist',
  '选择任务后加载仿真场景': 'Select a task to load the simulation.',
  '任务状态': 'Status',
  '等待反馈': 'Pending',
  '官方评分': 'Official score',
  '已执行指令': 'Commands',
  '控制步数': 'Steps',
  '运行日志': 'Activity',
  '清空': 'Clear',
  '末端控制': 'Wrist controls',
  '单步暂停': 'Paused',

  '平移快捷步长': 'Translation presets',
  '旋转快捷步长': 'Rotation presets',
  '快捷步长': 'Jog increments',
  '拖动调节，点击方向键执行': 'Slide to set, click to move',
  '平移滑动条': 'Translation increment',
  '旋转滑动条': 'Rotation increment',
  '平移': 'Move',
  '旋转': 'Rotate',
  '夹爪开度': 'Grippers',
  '等待初始观测': 'Waiting for initial observation',
  '选择仿真任务': 'Choose a task',
  '关闭': 'Close',
  '搜索中文名称或任务 ID': 'Search by name or task ID',
  '搜索任务': 'Search tasks',
  '任务类型': 'Task group',
  '全部类型': 'All groups',
  '配置类型': 'Variant',
  '全部配置': 'All variants',
  '标准任务': 'Standard',
  '随机变体': 'Randomized',
  '启动任务': 'Start task',
  '布局': 'Layout',
  '无上限': 'Unlimited',
  '泛化': 'Generalization',
  '记忆': 'Memory',
  '精细操作': 'Dexterity',
  '长程任务': 'Long horizon',
  '开放任务': 'Open tasks',
  '正在加载场景和三路相机，首次启动需要预热…':
    'Loading the scene and cameras. First launch may take a few minutes…',
  '正在加载': 'Loading',
  '个控制步': 'steps',
  '正在暂停': 'Pausing',
  '启动连续运行': 'Starting continuous mode',
  '左臂移动中': 'Moving left arm',
  '右臂移动中': 'Moving right arm',
  '双臂移动中': 'Moving both arms',
  '同步夹爪': 'with gripper',
  '左夹爪调整中': 'Moving left gripper',
  '右夹爪调整中': 'Moving right gripper',
  '双夹爪调整中': 'Moving both grippers',
  '执行中': 'Executing',
  '连接中断，仿真将暂停': 'Connection lost. Simulation pausing.',
  '已切换至新页面': 'Taken over',
  '控制权已被新打开的页面接管，如需恢复请刷新本页。': 'Control moved to a newer browser tab. Refresh to reconnect.',
  '连接中断': 'Offline',
  '仿真异常，请重新启动任务': 'Simulation error. Restart the task.',
  '仿真异常': 'Simulation error',
  '同步画面中': 'Syncing views',
  '等待选择任务': 'Choose a task',
  '连续运行中': 'Running',
  '指令未执行': 'Not executed',
  '等待指令': 'Ready',
  '等待启动': 'Standby',
  '已结束': 'Finished',
  '连续运行': 'Running',
  '已暂停': 'Paused',
  '发送中': 'Sending',
  '任务成功 · 原生判定已结束动作': 'Task succeeded. Motion stopped by the simulator.',
  '任务成功': 'Success',
  '左腕目标': 'Left target',
  '右腕目标': 'Right target',
  '左腕偏差': 'Left error',
  '右腕偏差': 'Right error',
  '左夹爪目标': 'Left gripper target',
  '右夹爪目标': 'Right gripper target',
  '画面不完整': 'Incomplete frame',
  '回合结束': 'Episode ended',
  '已成功': 'Success',
  '任务失败': 'Failed',
  '场景异常': 'Unstable',
  '已达步数上限': 'Step limit',
  '进行中': 'In progress',
  '仅判定成败': 'Pass / fail',
  '剩余': 'Left',
  ' 分': ' pts',
  '终局': 'Final ',
  '过程': 'Process ',
  '得分项': 'score tiers',
  '顺序阶段': 'stages',
  '计数项': 'checks',
  '已触发': ' reached',
  ' 项': ' items',
  '档位': 'Tier',
  '画面滞后 · 当前步未完整解码，请重连': 'Frame incomplete. Reconnect to refresh.',
  '其他页面正在操作': 'In use',
  '另一个页面正在控制，请先关闭该页面。系统会自动重连。':
    'Another tab is in control. Close it to reconnect automatically.',
  '服务已连接': 'Connected',
  '已恢复': 'Restored',
  '正在恢复当前指令状态': 'Restoring command',
  '正在初始化仿真': 'Starting simulation',
  '达到评测步数上限': 'Benchmark step limit reached',
  '断线 · 正在恢复': 'Reconnecting',
  '已断开，保留最后同步画面。重连后不会补发动作。':
    'Offline. Last frame retained. Commands will not be resent.',
  '没有匹配的任务': 'No matching tasks',
  '无匹配': 'No match',
  '评测上限': 'Step limit',
  '请先选择任务。': 'Choose a task first.',
  '布置': 'Layout',
  '左臂': 'Left arm',
  '右臂': 'Right arm',
  '双臂': 'Both arms',
  '双腕': 'Both wrists',
  '滚转': 'Roll',
  '俯仰': 'Pitch',
  '偏航': 'Yaw',
  '实测': 'Actual',
  '目标': 'Target',
  '左爪开度': 'Left opening',
  '右爪开度': 'Right opening',
  '左爪': 'Left',
  '右爪': 'Right',
  '张开': 'Open',
  '闭合': 'Close',
  '执行': 'Set',
  '任务目录加载失败，请刷新页面': 'Could not load tasks. Refresh the page.',
  '夹爪开度应在 0–100% 之间': 'Set the gripper between 0 and 100%.',
  '开度应在 0–100% 之间': 'Set the opening between 0 and 100%.',
  '已加载初始画面': 'Initial frame ready',
  '执行完成': 'Command complete',
  '动作已中止': 'Motion stopped',
  '未到位，请检查接触或姿态': 'Target not reached. Check contact or pose.',
  '轨迹无连续逆解，请减小步长或调整姿态':
    ' has no continuous IK solution. Reduce the step or adjust orientation.',
  '轨迹接近奇异点，关节变化过大': 'Near a singularity. Reduce the step.',
  '超出机械臂工作空间': 'Outside the workspace',
  '仿真进程已退出，请重新启动任务': 'Simulator exited. Restart the task.',
  '重复指令已忽略': 'Duplicate ignored',
  '回合已切换，请刷新': 'Episode changed. Refresh the page.',
  '请等待当前操作结束并暂停': 'Wait for completion and pause first.',
  '配置或布局编号无效': 'Invalid task or layout',
  '无效扰动配置': 'Invalid perturbation for this task',
  '当前回合不接受动作': 'This episode cannot accept commands.',
  '请先暂停连续运行': 'Pause continuous mode first.',
  '三路画面不完整，已停止，请重启场景': 'Incomplete views. Restart the scene.',
  '左': 'Left',
  '右': 'Right',
  '后': 'Back',
  '前': 'Fwd',
  '下': 'Down',
  '上': 'Up',
  '步': 'steps',
  '练习（无官方判分）': 'Practice (no official score)',
  '目标超出 DROID 工作范围': 'Target outside the DROID workspace',
  'G2 目标超出关节范围或无可行逆解': 'G2 target outside joint limits or unreachable',
  'RoboLab 原生夹爪只支持全闭 0% 或全开 100%':
    'RoboLab benchmark supports only 0% and 100% opening',
  '静态预览': 'Static Preview',
  '静态预览 · 需本地部署': 'Preview · Local deploy required',
  '当前网页未连接后台仿真模型服务，以下展示默认三视角预览图，支持切换界面、缩放测距、任务浏览与控制面板试操作；如需驱动真实仿真，请本地部署后启动：':
    'No live simulation backend is connected. Default 3-camera preview frames are shown so you can explore views, zoom/ruler, task picker, and control panels. Deploy locally for live physics:',
  '本地部署指南 ↗': 'Local Setup Guide ↗',
  '默认预览图': 'Default preview',
  '仅界面预览': 'UI preview',
  '已进入静态前端预览模式（无后台模型服务），可点击切换视角、缩放测距、试用 1D/2D/6D 面板或浏览任务；如需真实仿真，请本地部署后端。':
    'Entered static UI preview mode (no simulation backend). You can inspect the 3 camera views, measure/zoom, test 1D/2D/6D controls, and browse tasks; deploy locally for live simulation.',
  '当前无后台模型服务，画面保持默认预览图；如需驱动真实机械臂仿真，请本地运行 bash console.sh start':
    'No live model/simulation backend connected—camera frames stay on default preview. Run bash console.sh start locally for live robot control.',
  '当前为静态前端预览，无法开启后台连续仿真；请本地部署后运行 bash console.sh start':
    'Continuous simulation requires a local backend; run bash console.sh start locally.',
  '当前为静态前端预览（无后台仿真步进服务），请在本地运行 bash console.sh start':
    'Physics stepping requires a local backend; run bash console.sh start locally.',
  '已切换预览任务：': 'Switched preview task: ',
  '（静态预览仅展示前端交互，真实仿真请本地部署后端）':
    ' (UI preview only; deploy backend locally for live physics)',
  '页面访问次数': 'Page views',
  '在 GitHub 打开 RUAWeb 并收藏 Star': 'Open RUAWeb on GitHub to star it',
};

const englishTask = (id) =>
  id
    .replace(/_random$/, ' (random)')
    .replaceAll('_', ' ')
    .replace(/^./, (s) => s.toUpperCase());
let dictionary;

function rebuildDictionary() {
  dictionary = new RegExp(
    Object.keys(phrases)
      .sort((a, b) => b.length - a.length)
      .map((k) => k.replace(/[.*+?^$()|[\]\\]/g, '\\$&'))
      .join('|'),
    'g',
  );
}

function translated(s) {
  if (locale === 'zh' || !/[一-龥]/.test(s)) return s;
  if (phrases[s]) return phrases[s];
  return s
    .replace(
      /(过程|终局)(顺序阶段|计数项|得分项)已触发 (\d+) 项/g,
      (_, a, b, n) => phrases[a] + phrases[b] + ' reached · ' + n,
    )
    .replace(dictionary, (m) => phrases[m])
    .replaceAll('　', '  ')
    .replaceAll('，', ', ');
}
const originals = new WeakMap();

function localize(node) {
  if (node.nodeType === 3) {
    const old = originals.get(node);
    const source = old && node.nodeValue === old.last ? old.source : node.nodeValue;
    if (!/[一-龥]/.test(source)) return;
    const last = translated(source);
    originals.set(node, { source, last });
    if (node.nodeValue !== last) node.nodeValue = last;
  } else if (node.nodeType === 1 && !['SCRIPT', 'STYLE', 'OUTPUT'].includes(node.tagName)) {
    for (const key of ['placeholder', 'title', 'aria-label']) {
      if (!node.hasAttribute(key)) continue;
      const value = node.getAttribute(key),
        source = node.getAttribute('data-locale-' + key) || value;
      if (/[一-龥]/.test(source)) {
        node.setAttribute('data-locale-' + key, source);
        node.setAttribute(key, translated(source));
      }
    }
    for (const n of node.childNodes) localize(n);
  }
}

function setLanguage(code) {
  locale = code;
  $('roboSimLink').href = roboSimRoot + 'index.html?lang=' + code;
  document.documentElement.lang = code === 'zh' ? 'zh-CN' : 'en';
  localStorage.setItem('ruaweb-language', code);
  for (const el of all('[data-lang]')) {
    el.classList.toggle('chosen', el.dataset.lang === code);
    el.setAttribute('aria-pressed', el.dataset.lang === code);
  }
  wrist.localizeView();
  updateWorkspace();
  localize(document.body);
  updatePlatforms();
  if ($('picker').open) catalog();
  showGrid();
}

function initAppearance() {
  const buttons = all('.appearance [data-scheme]');

  function apply(value) {
    const theme = value === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    for (const button of buttons)
      button.setAttribute('aria-pressed', String(button.dataset.scheme === theme));
  }
  for (const button of buttons)
    button.onclick = () => {
      apply(button.dataset.scheme);
      try {
        localStorage.setItem('ruaweb-theme', button.dataset.scheme);
      } catch {}
    };
  window.addEventListener('storage', (e) => {
    if (e.key === 'ruaweb-theme' || e.key === null) apply(e.newValue);
  });
  apply(document.documentElement.dataset.theme);
}

function initLanguage() {
  rebuildDictionary();
  all('[data-lang]').forEach((b) => (b.onclick = () => setLanguage(b.dataset.lang)));
  setLanguage(locale);
  new MutationObserver((records) => {
    for (const r of records) for (const node of r.addedNodes) localize(node);
  }).observe(document.body, { childList: true, subtree: true });
}

// Keyboard events go through the same enabled buttons as pointer events.
const rotationDefaults = {
  'left:R-': 'Digit1',
  'left:R+': 'Digit2',
  'left:P-': 'Digit3',
  'left:P+': 'Digit4',
  'left:W-': 'Digit5',
  'left:W+': 'Digit6',
  'right:R-': 'Digit7',
  'right:R+': 'Digit8',
  'right:P-': 'Digit9',
  'right:P+': 'Digit0',
  'right:W-': 'Minus',
  'right:W+': 'Equal',
};
const armToolDefaults = {
  'left:grip100': 'KeyZ',
  'left:grip0': 'KeyX',
  'left:home': 'KeyC',
  'right:grip100': 'KeyB',
  'right:grip0': 'KeyN',
  'right:home': 'KeyM',
};
const keyDefaults = {
  ...rotationDefaults,
  ...armToolDefaults,
  'left:Y+': 'KeyW',
  'left:X-': 'KeyA',
  'left:Y-': 'KeyS',
  'left:X+': 'KeyD',
  'left:Z-': 'KeyQ',
  'left:Z+': 'KeyE',
  'right:Y+': 'KeyI',
  'right:X-': 'KeyJ',
  'right:Y-': 'KeyK',
  'right:X+': 'KeyL',
  'right:Z-': 'KeyU',
  'right:Z+': 'KeyO',
};
const shortcutsKey = 'ruaweb-keymap-v1';
let bindings = { ...keyDefaults },
  keyEnabled = true,
  recording = null;
try {
  const saved = JSON.parse(localStorage.getItem(shortcutsKey));
  if (saved && saved.map && typeof saved.map === 'object') {
    bindings = Object.fromEntries(
      Object.entries(saved.map).filter(([k]) => !/:(flip[345]|apply)$/.test(k)),
    );
    keyEnabled = !!saved.enabled;
    // Migrate old maps once, preserving custom actions and key ownership.
    for (const [installed, defaults] of [
      [saved.rotationDefaults, rotationDefaults],
      [saved.armToolDefaults, armToolDefaults],
    ]) {
      if (installed) continue;
      for (const [action, code] of Object.entries(defaults)) {
        if (!(action in bindings) && !Object.values(bindings).includes(code))
          bindings[action] = code;
      }
    }
  }
} catch {}
const keyNames = {
  Comma: ',',
  Period: '.',
  Slash: '/',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Minus: '-',
  Equal: '=',
  Backquote: '\u0060',
};
const prettyKey = (code) =>
  !code ? '—' : keyNames[code] || code.replace(/^Key|^Digit/, '').replace(/^Numpad/, 'N');
const labelFor = (en, zh) => (locale === 'zh' ? zh : en);
const actions = [
  ['Y+', 'Forward +Y', '前进 +Y'],
  ['Y-', 'Back −Y', '后退 −Y'],
  ['X-', 'Left −X', '左移 −X'],
  ['X+', 'Right +X', '右移 +X'],
  ['Z+', 'Up +Z', '上移 +Z'],
  ['Z-', 'Down −Z', '下移 −Z'],
  ['R-', 'Roll −R', '滚转 −R'],
  ['R+', 'Roll +R', '滚转 +R'],
  ['P-', 'Pitch −P', '俯仰 −P'],
  ['P+', 'Pitch +P', '俯仰 +P'],
  ['W-', 'Yaw −W', '偏航 −W'],
  ['W+', 'Yaw +W', '偏航 +W'],
  ['grip100', 'Open gripper', '张开夹爪'],
  ['grip0', 'Close gripper', '闭合夹爪'],
  ['gripcustom', 'Set opening', '设定开度'],
  ['home', 'Return arm home', '手臂复位'],
];

function shortcutButtons() {
  const buttons = new Map();
  for (const s of activeSides()) {
    for (const el of all('[data-jog][data-side="' + s + '"]'))
      buttons.set(s + ':' + el.dataset.jog, el);
    for (const g of gripButtons(s)) buttons.set(s + ':grip' + g.dataset.grip, g);
    buttons.set(s + ':home', $('home' + s));
  }
  if (!$('advance').hidden) buttons.set('sim:step', $('advance'));
  if (!$('pause').hidden) buttons.set('sim:pause', $('pause'));
  return buttons;
}
let keysPauseHidden, keysStepHidden;

function paintKeyHints(simOnly = false) {
  keysPauseHidden = $('pause').hidden;
  keysStepHidden = $('advance').hidden;
  for (const el of simOnly ? [$('advance'), $('pause')] : all('[data-shortcut]')) {
    el.removeAttribute('data-shortcut');
    el.removeAttribute('aria-keyshortcuts');
  }
  if (!keyEnabled) return;
  for (const [k, el] of shortcutButtons()) {
    if (simOnly && !k.startsWith('sim:')) continue;
    const code = bindings[k];
    if (!el || !code) continue;
    const key = prettyKey(code);
    el.dataset.shortcut = key;
    el.setAttribute('aria-keyshortcuts', key);
  }
}

function saveKeys() {
  localStorage.setItem(
    shortcutsKey,
    JSON.stringify({
      map: bindings,
      enabled: keyEnabled,
      rotationDefaults: true,
      armToolDefaults: true,
    }),
  );
  paintKeyHints();
}

function keyGrid(message = '') {
  const table = $('keyGrid');
  const title = (en, zh) => {
    const t = document.createElement('b');
    t.textContent = labelFor(en, zh);
    table.appendChild(t);
  };
  table.replaceChildren();
  title('Command', '操作');
  if (singleArm()) title('Arm', '机械臂');
  else {
    title('Left arm', '左臂');
    title('Right arm', '右臂');
  }
  for (const header of table.children) header.classList.add('keyHeader');

  function cell(key) {
    const button = document.createElement('button');
    button.dataset.bind = key;
    button.textContent =
      recording === key ? labelFor('Press a key', '按下按键') : prettyKey(bindings[key]);
    button.classList.toggle('recording', recording === key);
    button.onclick = () => {
      recording = key === recording ? null : key;
      keyGrid();
    };
    table.appendChild(button);
  }
  for (const [name, en, zh] of actions) {
    title(en, zh);
    for (const s of activeSides()) cell(s + ':' + name);
  }
  for (const [name, en, zh] of [
    ['sim:step', 'Advance one step', '推进一步'],
    ['sim:pause', 'Pause / resume', '暂停或继续'],
  ]) {
    title(en, zh);
    cell(name);
    table.lastElementChild.classList.add('wide');
  }
  text(
    'keyNote',
    message ||
      labelFor(
        'Select a cell, then press a letter, digit or punctuation key. Backspace clears it. Esc cancels.',
        '点击要改的格子，再按字母、数字或标点键。退格键解除绑定，Esc 取消。',
      ),
  );
}
$('keyConfig').onclick = () => {
  recording = null;
  $('keysActive').checked = keyEnabled;
  keyGrid();
  $('keys').showModal();
  $('keyGrid').scrollTop = 0;
};
$('keys').onclose = () => {
  recording = null;
};
$('defaults').onclick = () => {
  bindings = { ...keyDefaults };
  recording = null;
  keyEnabled = true;
  $('keysActive').checked = true;
  saveKeys();
  keyGrid();
};
$('keysActive').onchange = (e) => {
  keyEnabled = e.target.checked;
  saveKeys();
};
const heldKeys = new Set();
window.addEventListener('blur', () => heldKeys.clear());
window.addEventListener('keyup', (e) => heldKeys.delete(e.code), true);
window.addEventListener(
  'keydown',
  (e) => {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const code = e.code;
    if ($('keys').open && recording) {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (code === 'Escape') {
        recording = null;
        keyGrid();
        return;
      }
      if (['Backspace', 'Delete'].includes(code)) delete bindings[recording];
      else {
        if (!/^(Key[A-Z]|Digit[0-9]|Numpad[0-9])$/.test(code) && !Object.hasOwn(keyNames, code)) {
          keyGrid(labelFor('Use a letter, digit or punctuation key.', '请按字母、数字或标点键。'));
          return;
        }
        if (Object.keys(bindings).some((k) => bindings[k] === code && k !== recording)) {
          keyGrid(
            labelFor(
              'Already assigned. Clear the existing binding first.',
              '该按键已有绑定，请先解除原绑定。',
            ),
          );
          return;
        }
        bindings[recording] = code;
      }
      recording = null;
      saveKeys();
      keyGrid();
      return;
    }
    if (
      !keyEnabled ||
      !document.hasFocus() ||
      document.querySelector('dialog[open]') ||
      e.target.isContentEditable ||
      e.target.matches('textarea, select, input:not([type=range]):not([type=checkbox])')
    )
      return;
    const name = Object.keys(bindings).find((k) => bindings[k] === code);
    if (!name || ($('inputModes').dataset.mode !== 'keys' && !name.startsWith('sim:'))) return;
    const el = shortcutButtons().get(name);
    if (!el || el.matches(':disabled') || el.hidden) return;
    e.preventDefault();
    if (e.repeat || heldKeys.has(code)) return;
    heldKeys.add(code);
    el.classList.add('pressed');
    setTimeout(() => el.classList.remove('pressed'), 170);
    el.click();
  },
  true,
);
paintKeyHints();

// Track the size after the divider as a fraction of its own grid.
function splitPane(container, pane, name, vertical, label) {
  const bar = document.createElement('div'),
    prop = '--' + name,
    key = 'ruaweb-layout-' + name;
  const size = vertical ? 'width' : 'height',
    pos = vertical ? 'clientX' : 'clientY';
  bar.className = 'divider ' + (vertical ? 'vertical' : 'horizontal');
  bar.tabIndex = 0;
  bar.setAttribute('role', 'separator');
  bar.setAttribute('aria-orientation', vertical ? 'vertical' : 'horizontal');
  bar.setAttribute('aria-label', label);
  bar.title = '拖动调整比例，双击恢复默认';
  container.append(bar);
  const ratio = () => pane.getBoundingClientRect()[size] / container.getBoundingClientRect()[size];

  function update(value) {
    container.style.setProperty(prop, Math.max(0, Math.min(100, 100 * value)) + '%');
  }

  function save() {
    const value = ratio();
    update(value);
    try {
      localStorage.setItem(key, String(value));
    } catch {}
  }

  function reset() {
    container.style.removeProperty(prop);
    try {
      localStorage.removeItem(key);
    } catch {}
  }
  try {
    const saved = Number(localStorage.getItem(key));
    if (saved > 0 && saved < 1) update(saved);
  } catch {}
  let start = null;
  bar.onpointerdown = (e) => {
    if (!e.isPrimary || e.button !== 0 || start) return;
    e.preventDefault();
    start = {
      id: e.pointerId,
      at: e[pos],
      pixels: pane.getBoundingClientRect()[size],
      before: container.style.getPropertyValue(prop),
    };
    bar.setPointerCapture(e.pointerId);
    bar.classList.add('dragging');
  };
  bar.onpointermove = (e) => {
    if (start?.id !== e.pointerId) return;
    update((start.pixels + start.at - e[pos]) / container.getBoundingClientRect()[size]);
  };
  bar.onpointerup = (e) => {
    if (start?.id !== e.pointerId) return;
    if (e[pos] !== start.at) save();
    start = null;
    bar.classList.remove('dragging');
  };
  bar.onlostpointercapture = (e) => {
    if (start?.id !== e.pointerId) return;
    container.style.setProperty(prop, start.before);
    start = null;
    bar.classList.remove('dragging');
  };
  bar.ondblclick = reset;
  bar.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === 'Home') {
      e.preventDefault();
      reset();
      return;
    }
    const delta = (vertical ? { ArrowLeft: 1, ArrowRight: -1 } : { ArrowUp: 1, ArrowDown: -1 })[
      e.key
    ];
    if (!delta) return;
    e.preventDefault();
    update(ratio() + delta * (e.shiftKey ? 0.1 : 0.02));
    save();
  };
  new ResizeObserver(() => {
    if (bar.offsetWidth) bar.setAttribute('aria-valuenow', String(Math.round((1 - ratio()) * 100)));
  }).observe(pane);
}
const workspace = $('workspace'),
  screens = document.querySelector('.screens');
splitPane(
  workspace,
  workspace.querySelector('aside'),
  'controlWidth',
  true,
  '调整画面和控制区宽度',
);
splitPane(
  workspace,
  workspace.querySelector('.journal'),
  'logHeight',
  false,
  '调整控制区和日志高度',
);
splitPane(screens, screens.children[1], 'wristWidth', true, '调整主视角和腕部画面宽度');
splitPane(screens, screens.children[2], 'wristHeight', false, '调整左右腕画面高度');

// A catalog URL stays read-only and never acquires the controller socket.
const wrist = setupWristModes();
initAppearance();
initLanguage();
syncSliders();
lock();
const isStaticHost =
  new URLSearchParams(location.search).has('preview') ||
  location.hostname.endsWith('.github.io') ||
  location.protocol === 'file:';
let usedFallbackCatalog = false;
fetch('tasks.json', { mode: 'same-origin' })
  .then((r) => (r.ok ? r.json() : Promise.reject()))
  .catch(() => {
    usedFallbackCatalog = true;
    return fetch('preview/tasks.json', { mode: 'same-origin' }).then((r) =>
      r.ok ? r.json() : Promise.reject(),
    );
  })
  .then((data) => {
    tasks = data;
    for (const t of tasks) phrases[t.name] = englishTask(t.id);
    rebuildDictionary();

    const catalogKey = new URLSearchParams(location.search).get('catalog');
    if (catalogKey !== null) {
      status('仅预览');
      showPicker(catalogKey);
    } else if (isStaticHost || usedFallbackCatalog) {
      enterPreviewMode();
    } else {
      connect();
    }
  })
  .catch(() => warnOperator('任务目录加载失败，请刷新页面'));

$('visitBadge').addEventListener('error', () => {
  $('visits').hidden = true;
});
(async function loadStars() {
  const count = $('starCount');
  try {
    const response = await fetch('https://api.github.com/repos/Peaceful-World-X/RUAWeb');
    if (!response.ok) return;
    const { stargazers_count: stars } = await response.json();
    if (Number.isInteger(stars) && stars >= 0) {
      count.textContent = String(stars);
      count.hidden = false;
    }
  } catch {}
})();
